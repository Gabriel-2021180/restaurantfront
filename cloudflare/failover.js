/**
 * Proxy de failover para la API del restaurante (usado por worker.js de la web).
 *
 * - Reenvía cada petición al primer host sano de ORIGINS.
 * - Si un host no conecta, da error de plataforma (502/503/504, 402 de límite
 *   agotado en Vercel, 404 de despliegue inexistente) o tarda demasiado, prueba
 *   el siguiente y lo descarta por un rato.
 * - Las peticiones que cambian datos (POST, PATCH...) solo se reintentan cuando
 *   el host claramente no las procesó (no conecta o error de plataforma), nunca
 *   después de un timeout, para no duplicar pedidos o cobros.
 * - Websockets (socket.io) se conectan al primer host sano.
 */

const DOWN_MS = 60_000; // tiempo que un host queda descartado tras fallar
const SAFE_TIMEOUT_MS = 20_000; // GET/HEAD/OPTIONS (Render gratis tarda en despertar)
const WRITE_TIMEOUT_MS = 30_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PLATFORM_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);

// Estado por instancia del Worker (best effort, se reinicia solo).
const downUntil = new Map();

function origins(env) {
  return String(env.ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function ordered(list) {
  const now = Date.now();
  const isDown = (o) => (downUntil.get(o) || 0) > now;
  // Los caídos van al final, por si todos fallan.
  return [...list.filter((o) => !isDown(o)), ...list.filter(isDown)];
}

/** La respuesta la dio la plataforma (host caído o sin cuota), no la API. */
function isPlatformFailure(res) {
  if (PLATFORM_STATUS.has(res.status)) return true;
  if (res.status === 402) return true; // Vercel: límite del plan agotado
  if (res.status === 404 || res.status === 410) {
    // La API siempre responde JSON; una página de error de la plataforma no.
    if (res.headers.get('x-vercel-error')) return true;
    if (!(res.headers.get('content-type') || '').includes('application/json')) return true;
  }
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

function json(status, message, detail) {
  return new Response(
    JSON.stringify({ statusCode: status, message, error: 'UPSTREAM_UNAVAILABLE', detail }),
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
        downUntil.delete(origin);
        return res;
      }
      lastError = `${origin} respondió ${res.status}`;
    } catch (err) {
      lastError = `${origin}: ${String(err)}`;
    }
    downUntil.set(origin, Date.now() + DOWN_MS);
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

export async function proxyApi(request, env) {
  {
    const list = origins(env);
    if (!list.length) return json(500, 'ORIGINS no está configurado en el proxy.');

    const url = new URL(request.url);
    if (url.pathname === '/__failover/status') return status(list);
    if ((request.headers.get('upgrade') || '').toLowerCase() === 'websocket') {
      return proxyWebsocket(request, env, list);
    }

    const method = request.method.toUpperCase();
    const safe = SAFE_METHODS.has(method);
    // Se guarda el cuerpo para poder reenviarlo a otro host.
    const body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
    const headers = forwardHeaders(request, env);

    let lastError = 'sin respuesta';
    const tries = ordered(list);
    for (let i = 0; i < tries.length; i++) {
      const origin = tries[i];
      const isLast = i === tries.length - 1;
      try {
        const res = await fetch(origin + url.pathname + url.search, {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(safe ? SAFE_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        });
        if (isPlatformFailure(res)) {
          lastError = `${origin} respondió ${res.status}`;
          downUntil.set(origin, Date.now() + DOWN_MS);
          continue; // si era el último, abajo se responde 503 claro (no la página de la plataforma)
        }
        downUntil.delete(origin);
        const out = new Response(res.body, res);
        out.headers.set('x-served-by', new URL(origin).host);
        return out;
      } catch (err) {
        downUntil.set(origin, Date.now() + DOWN_MS);
        const timedOut = err && err.name === 'TimeoutError';
        lastError = `${origin}: ${timedOut ? 'timeout' : String(err)}`;
        // Una escritura que expiró pudo haberse guardado: no se repite en otro host.
        if (!safe && timedOut) {
          return json(504, 'El servidor tardó demasiado. Revisa si la operación se guardó antes de repetirla.', lastError);
        }
      }
    }
    return json(503, 'El servicio no está disponible en este momento. Intenta de nuevo en unos segundos.', lastError);
  }
}
