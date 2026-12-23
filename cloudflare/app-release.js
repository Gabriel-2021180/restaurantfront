/**
 * Última versión de la app Android, publicada por el pipeline como release en GitHub.
 *   /app/version.json -> { version, build, minBuild, url }  (lo consulta la app)
 *   /app/descargar    -> redirige a la APK
 * El repositorio es privado: GITHUB_APP_TOKEN (solo lectura de ese repo) va como secreto.
 * MIN_APP_BUILD obliga a actualizar a las versiones más viejas que ya no sean compatibles.
 */
const REPO = 'Gabriel-2021180/Restoadmin_App';

const gh = (path, token, accept) =>
  fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    redirect: 'manual',
    headers: { authorization: `Bearer ${token}`, accept, 'user-agent': 'resto-admin' },
  });

const json = (status, body, maxAge = 0) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store' },
  });

export function parseTag(tag) {
  const m = /^v(\d+\.\d+\.\d+)\+(\d+)$/.exec(tag || '');
  return m && { version: m[1], build: Number(m[2]) };
}

export async function appRelease(request, env) {
  const unavailable = () => json(503, { error: 'APP_UNAVAILABLE', message: 'La descarga no está disponible en este momento.' });
  if (!env.GITHUB_APP_TOKEN) return unavailable();
  const { pathname, origin } = new URL(request.url);
  const res = await gh('releases/latest', env.GITHUB_APP_TOKEN, 'application/vnd.github+json');
  if (!res.ok) return unavailable();
  const release = await res.json();
  const parsed = parseTag(release.tag_name);
  const apk = release.assets?.find((a) => a.name === 'resto-admin.apk');
  if (!parsed || !apk) return unavailable();

  if (pathname === '/app/version.json') {
    return json(200, { ...parsed, minBuild: Number(env.MIN_APP_BUILD) || 0, url: `${origin}/app/descargar` }, 60);
  }
  const file = await gh(`releases/assets/${apk.id}`, env.GITHUB_APP_TOKEN, 'application/octet-stream');
  const location = file.headers.get('location');
  return location ? new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } }) : unavailable();
}
