/**
 * Proxy de failover para la API del restaurante (usado por worker.js de la web).
 *
 * - Lecturas (GET): van al primer host sano de ORIGINS; si falla o tarda, se prueba el siguiente.
 * - Escrituras (POST, PATCH...): primero se comprueba qué host está vivo y se envían UNA sola vez.
 *   Solo pasan a otro host si es seguro que el primero no las recibió (sin cuota, despliegue
 *   inexistente, conexión rechazada). Ante la duda se avisa: repetirlas podría duplicar un cobro.
 * - Websockets (socket.io) se conectan al primer host sano.
 * - Todos los hosts deben usar la misma base de datos: el despliegue viejo de Vercel queda excluido.
 */

const DOWN_MS = 60_000; // tiempo que un host queda descartado tras fallar
const FRESH_MS = 15_000; // si respondió hace menos de esto, no se vuelve a comprobar antes de escribir
const PROBE_TIMEOUT_MS = 5_000;
const WAKE_TIMEOUT_MS = 25_000; // los de respaldo pueden estar dormidos (Render gratis)
const SAFE_TIMEOUT_MS = 20_000; // GET/HEAD/OPTIONS
const WRITE_TIMEOUT_MS = 30_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PLATFORM_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);
/** Cloudflare no llegó a conectar con el host: la petición no se entregó. */
const NOT_DELIVERED = new Set([521, 523, 530]);

// Estado por instancia del Worker (best effort, se reinicia solo).
const downUntil = new Map();
const okAt = new Map();

function markDown(origin) {
  okAt.delete(origin);
  downUntil.set(origin, Date.now() + DOWN_MS);
}

function markUp(origin) {
  downUntil.delete(origin);
  okAt.set(origin, Date.now());
}

/** Despliegue antiguo en Vercel: puede usar otra base y partiría los datos. */
function isExcluded(origin) {
  try {
    return new URL(origin).hostname.endsWith('.vercel.app');
  } catch {
    return true; // URL mal escrita
  }
}

function origins(env) {
  return String(env.ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => o && !isExcluded(o));
}

function ordered(list) {
  const now = Date.now();
  const isDown = (o) => (downUntil.get(o) || 0) > now;
  // Los caídos van al final, por si todos fallan.
  return [...list.filter((o) => !isDown(o)), ...list.filter(isDown)];
}

/** La respuesta la dio la plataforma (host caído o sin cuota), no la API. */
function isPlatformFailure(res) {
  return PLATFORM_STATUS.has(res.status) || neverProcessed(res);
}

const isJson = (res) => (res.headers.get('content-type') || '').includes('application/json');

/** Seguro que la API no recibió la petición: se puede mandar a otro host sin duplicar nada. */
function neverProcessed(res) {
  if (res.status === 402 || NOT_DELIVERED.has(res.status)) return true; // 402: plan agotado
  if (res.status === 404 || res.status === 410) {
    // La API siempre responde JSON; una página de error de la plataforma no.
    if (res.headers.get('x-vercel-error')) return true;
    if (!isJson(res)) return true;
  }
  return false;
}

/** ¿El host responde? Consulta liviana, no toca la base. */
async function probe(origin, timeout) {
  try {
    const res = await fetch(origin + '/api/v1/health', { signal: AbortSignal.timeout(timeout) });
    if (res.ok && isJson(res)) {
      markUp(origin);
      return true;
    }
  } catch {
    /* no responde */
  }
  markDown(origin);
  return false;
}

function forwardHeaders(request, env) {
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('x-client-ip');
  headers.delete('x-proxy-secret');
  const ip = request.headers.get('cf-connecting-ip');
  if (ip && env.PROXY_SECRET) {
    headers.set('x-client-ip', ip);
    headers.set('x-proxy-secret', env.PROXY_SECRET);
  }
  return headers;
}

function json(status, message, detail, error = 'UPSTREAM_UNAVAILABLE') {
  return new Response(
    JSON.stringify({ statusCode: status, message, error, detail }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

async function proxyWebsocket(request, env, list) {
  const url = new URL(request.url);
  let lastError = 'sin respuesta';
  for (const origin of ordered(list)) {
    try {
      const res = await fetch(origin + url.pathname + url.search, { headers: forwardHeaders(request, env) });
      if (res.status === 101) {
        markUp(origin);
        return res;
      }
      // Rechazo de la propia API (petición inválida, origen no permitido): el host está bien.
      if (!isPlatformFailure(res)) return res;
      lastError = `${origin} respondió ${res.status}`;
    } catch (err) {
      lastError = `${origin}: ${String(err)}`;
    }
    markDown(origin);
  }
  return json(502, 'No se pudo abrir el canal en tiempo real.', lastError);
}

async function status(list) {
  const checks = await Promise.all(
    list.map(async (origin) => {
      const started = Date.now();
      try {
        const res = await fetch(origin + '/api/v1/health', { signal: AbortSignal.timeout(10_000) });
        return { origin, ok: res.ok, status: res.status, ms: Date.now() - started };
      } catch (err) {
        return { origin, ok: false, error: String(err), ms: Date.now() - started };
      }
    }),
  );
  return new Response(JSON.stringify(checks, null, 2), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function served(res, origin) {
  const out = new Response(res.body, res);
  out.headers.set('x-served-by', new URL(origin).host);
  return out;
}

const UNAVAILABLE = 'El servicio no está disponible en este momento. Intenta de nuevo en unos segundos.';
const uncertain = (detail) =>
  json(504, 'El servidor no confirmó la operación. Revisa si se guardó antes de repetirla.', detail, 'UPSTREAM_UNCERTAIN');

async function proxyRead(tries, path, init) {
  let lastError = 'sin respuesta';
  for (const origin of tries) {
    try {
      const res = await fetch(origin + path, { ...init, signal: AbortSignal.timeout(SAFE_TIMEOUT_MS) });
      if (!isPlatformFailure(res)) {
        markUp(origin);
        return served(res, origin);
      }
      lastError = `${origin} respondió ${res.status}`;
      markDown(origin);
    } catch (err) {
      lastError = `${origin}: ${String(err)}`;
      // Un informe pesado puede tardar: el host solo se descarta si tampoco responde a la comprobación.
      if (err && err.name === 'TimeoutError') await probe(origin, PROBE_TIMEOUT_MS);
      else markDown(origin);
    }
  }
  return json(503, UNAVAILABLE, lastError);
}

async function proxyWrite(tries, path, init) {
  let lastError = 'ningún host responde';
  for (let i = 0; i < tries.length; i++) {
    const origin = tries[i];
    const fresh = Date.now() - (okAt.get(origin) || 0) < FRESH_MS;
    if (!fresh && !(await probe(origin, i === 0 ? PROBE_TIMEOUT_MS : WAKE_TIMEOUT_MS))) continue;
    let res;
    try {
      res = await fetch(origin + path, { ...init, signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
    } catch (err) {
      // Pudo haberse guardado antes del corte o del tiempo límite: no se repite.
      okAt.delete(origin);
      return uncertain(`${origin}: ${String(err)}`);
    }
    if (neverProcessed(res)) {
      lastError = `${origin} respondió ${res.status}`;
      markDown(origin);
      continue;
    }
    // Un 5xx en JSON lo dio la API (ya trae su mensaje); si no, es la plataforma y no se sabe.
    if (PLATFORM_STATUS.has(res.status) && !isJson(res)) {
      okAt.delete(origin);
      return uncertain(`${origin} respondió ${res.status}`);
    }
    if (res.status < 500) markUp(origin);
    return served(res, origin);
  }
  return json(503, UNAVAILABLE, lastError);
}

export async function proxyApi(request, env) {
  const list = origins(env);
  if (!list.length) return json(500, 'ORIGINS no está configurado en el proxy.');

  const url = new URL(request.url);
  if (url.pathname === '/__failover/status') return status(list);
  if ((request.headers.get('upgrade') || '').toLowerCase() === 'websocket') {
    return proxyWebsocket(request, env, list);
  }

  const method = request.method.toUpperCase();
  // Se guarda el cuerpo para poder reenviarlo a otro host.
  const body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
  const init = { method, headers: forwardHeaders(request, env), body, redirect: 'manual' };
  const path = url.pathname + url.search;
  return SAFE_METHODS.has(method) ? proxyRead(ordered(list), path, init) : proxyWrite(ordered(list), path, init);
}
