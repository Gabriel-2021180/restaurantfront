/**
 * Web + API en un solo dominio (Cloudflare Workers).
 * - /api/*, /socket.io/* y /__failover/status van a la API con failover entre hosts (ORIGINS).
 * - Todo lo demás son los archivos de la web (dist/), con fallback a index.html para las rutas del SPA.
 * Mismo origen para web y API: la cookie de sesión (httpOnly, SameSite=Strict) sigue funcionando.
 */
import { proxyApi } from './failover.js'

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/api/') || pathname.startsWith('/socket.io/') || pathname === '/__failover/status') {
      return proxyApi(request, env)
    }
    return env.ASSETS.fetch(request)
  },
}
