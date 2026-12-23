/**
 * Web + API en un solo dominio (Cloudflare Workers).
 * - /api/*, /socket.io/* y /__failover/status van a la API con failover entre hosts (ORIGINS).
 * - Todo lo demás son los archivos de la web (dist/), con fallback a index.html para las rutas del SPA.
 * Mismo origen para web y API: la cookie de sesión (httpOnly, SameSite=Strict) sigue funcionando.
 */
import { appRelease } from './app-release.js'
import { proxyApi } from './failover.js'

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/api/') || pathname.startsWith('/socket.io/') || pathname === '/__failover/status') {
      return proxyApi(request, env)
    }
    if (pathname === '/app/version.json' || pathname === '/app/descargar') return appRelease(request, env)
    const res = await env.ASSETS.fetch(request)
    // Un archivo de /assets que ya no existe (versión anterior) no debe devolver la página principal:
    // con 404 la web detecta el cambio de versión y se recarga.
    if (pathname.startsWith('/assets/') && (res.headers.get('content-type') || '').includes('text/html')) {
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
    return res
  },
}
