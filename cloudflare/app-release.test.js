import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appRelease, parseTag } from './app-release.js';

const env = { GITHUB_APP_TOKEN: 'x', MIN_APP_BUILD: '101' };
const get = (path) => appRelease(new Request(`https://web.test${path}`), env);

test('versión y descarga de la app', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) =>
    String(url).endsWith('/latest')
      ? Response.json({ tag_name: 'v1.2.0+105', assets: [{ id: 7, name: 'resto-admin.apk' }] })
      : new Response(null, { status: 302, headers: { location: 'https://archivo.test/apk' } }),
  );
  assert.deepEqual(await (await get('/app/version.json')).json(), {
    version: '1.2.0', build: 105, minBuild: 101, url: 'https://web.test/app/descargar',
  });
  const dl = await get('/app/descargar');
  assert.equal(dl.status, 302);
  assert.equal(dl.headers.get('location'), 'https://archivo.test/apk');
});

test('sin token o con etiqueta rara no se rompe', async () => {
  assert.equal((await appRelease(new Request('https://web.test/app/version.json'), {})).status, 503);
  assert.equal(parseTag('prueba'), null);
});
