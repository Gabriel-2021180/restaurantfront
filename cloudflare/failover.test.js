import assert from 'node:assert/strict';
import { test } from 'node:test';

const A = 'https://a.test', B = 'https://b.test', V = 'https://viejo.vercel.app';
const env = { ORIGINS: `${A},${V},${B}` };
const ok = () => Response.json({ ok: true });
const html = (status) => new Response('<html>', { status, headers: { 'content-type': 'text/html' } });

/** Cada caso usa un módulo nuevo: el estado de los hosts vive en memoria. */
let n = 0;
async function run(t, method, handler) {
  const { proxyApi } = await import(`./failover.js?caso=${n++}`);
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = new URL(url);
    const health = u.pathname === '/api/v1/health';
    if (!health) sent.push(u.origin);
    return handler(u.origin, health, init);
  });
  const res = await proxyApi(new Request('https://web.test/api/v1/orders', { method, body: method === 'GET' ? undefined : '{}' }), env);
  return { res, sent, body: await res.json() };
}

test('una escritura va una sola vez al host principal', async (t) => {
  const r = await run(t, 'POST', ok);
  assert.deepEqual(r.sent, [A]);
  assert.equal(r.res.status, 200);
});

test('principal caído antes de escribir: se envía solo al respaldo', async (t) => {
  const r = await run(t, 'POST', (o) => (o === A ? html(503) : ok()));
  assert.deepEqual(r.sent, [B]);
});

test('corte o 502 durante la escritura: no se repite', async (t) => {
  const cut = await run(t, 'POST', (_o, health) => { if (health) return ok(); throw new TypeError('connection reset'); });
  assert.deepEqual(cut.sent, [A]);
  assert.equal(cut.res.status, 504);
  assert.equal(cut.body.error, 'UPSTREAM_UNCERTAIN');
  const bad = await run(t, 'PATCH', (_o, health) => (health ? ok() : html(502)));
  assert.deepEqual(bad.sent, [A]);
  assert.equal(bad.res.status, 504);
});

test('sin cuota (402): la escritura sí pasa al respaldo', async (t) => {
  const r = await run(t, 'POST', (o, health) => (!health && o === A ? html(402) : ok()));
  assert.deepEqual(r.sent, [A, B]);
  assert.equal(r.res.status, 200);
});

test('un 503 en JSON de la API llega tal cual', async (t) => {
  const r = await run(t, 'POST', (_o, health) => (health ? ok() : Response.json({ error: 'X' }, { status: 503 })));
  assert.deepEqual([r.sent, r.res.status, r.body.error], [[A], 503, 'X']);
});

test('las lecturas prueban el respaldo y nunca Vercel', async (t) => {
  const r = await run(t, 'GET', (o) => { if (o === B) return ok(); throw new TypeError('sin red'); });
  assert.deepEqual(r.sent, [A, B]);
  const down = await run(t, 'GET', () => html(502));
  assert.deepEqual([down.sent, down.res.status], [[A, B], 503]);
});
