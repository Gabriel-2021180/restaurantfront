import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import type { ApiErrorBody } from '@/types/api'
import { session } from '@/lib/session'

/**
 * Misma origen que la app: en desarrollo Vite reenvía /api a la API y en producción lo hace Vercel.
 * Así la cookie de sesión (httpOnly, SameSite=Strict) viaja sin exponerse a otros sitios.
 */
export const API_URL: string = import.meta.env.VITE_API_URL || '/api/v1'

/**
 * Failover: si el servidor principal no responde (caído, sin cuota), se pasa al siguiente de
 * VITE_API_FALLBACK_URLS (URLs completas terminadas en /api/v1, separadas por coma).
 * Fuera del mismo origen la cookie de sesión no viaja: se sigue trabajando con el token en memoria
 * y se vuelve al principal en cuanto responde.
 */
const API_BASES: string[] = [
  API_URL,
  ...String(import.meta.env.VITE_API_FALLBACK_URLS || '')
    .split(',')
    .map((u: string) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean),
]
/** Respuestas que da la plataforma cuando el servidor está caído o sin cuota (no la API). */
const PLATFORM_STATUS = new Set([402, 502, 503, 504, 520, 521, 522, 523, 524, 530])
const BACK_TO_PRIMARY_MS = 60_000
let activeBase = 0
let switchedAt = 0

export const api = axios.create({ baseURL: API_URL, withCredentials: true })
session.configure(API_URL)

/** Servidor que se está usando ahora (para el socket). */
export const currentApiBase = () => API_BASES[activeBase]

function switchBase(index: number) {
  activeBase = index
  switchedAt = Date.now()
  api.defaults.baseURL = API_BASES[index]
  session.setBase(API_BASES[index])
}

function isServerDown(error: AxiosError): boolean {
  if (error.response) {
    if (PLATFORM_STATUS.has(error.response.status)) return true
    // 404 que no es JSON: página de la plataforma (despliegue borrado o pausado), no la API.
    const type = String(error.response.headers?.['content-type'] ?? '')
    return error.response.status === 404 && !type.includes('application/json')
  }
  return error.code !== 'ERR_CANCELED' && error.code !== AxiosError.ECONNABORTED
}

/** Escrituras solo se reintentan si el servidor claramente no las recibió. */
function canRetry(config: InternalAxiosRequestConfig, error: AxiosError): boolean {
  const method = (config.method ?? 'get').toLowerCase()
  if (['get', 'head', 'options'].includes(method)) return true
  return !error.response || PLATFORM_STATUS.has(error.response.status)
}

/**
 * Defensa en el navegador (la API valida igual): ningún texto que mandamos puede llevar
 * etiquetas HTML ni enlaces javascript:. Contraseñas y códigos quedan fuera: aceptan cualquier símbolo.
 */
const UNSAFE_TEXT = /<\s*\/?\s*[a-z!?][^>]*>|javascript\s*:|data\s*:\s*text\/html/i
const FREE_KEYS = /pass|token|code|secret/i

export class UnsafeInputError extends Error {
  constructor() {
    super('El texto no puede contener etiquetas HTML ni código. Revisa lo que escribiste.')
    this.name = 'UnsafeInputError'
  }
}

function hasUnsafeText(value: unknown, key = ''): boolean {
  if (typeof value === 'string') return !FREE_KEYS.test(key) && UNSAFE_TEXT.test(value)
  if (Array.isArray(value)) return value.some((v) => hasUnsafeText(v, key))
  if (value && typeof value === 'object' && !(value instanceof Blob)) return Object.entries(value).some(([k, v]) => hasUnsafeText(v, k))
  return false
}

api.interceptors.request.use((config) => {
  // Tras un rato en un servidor de respaldo se vuelve a probar el principal.
  if (activeBase !== 0 && Date.now() - switchedAt > BACK_TO_PRIMARY_MS) switchBase(0)
  if ((config as FailoverConfig)._baseIndex === undefined) config.baseURL = API_BASES[activeBase]
  const token = session.getToken()
  if (token) config.headers.Authorization = `Bearer ${token}`
  const body = config.data instanceof FormData ? Object.fromEntries(config.data.entries()) : config.data
  if (hasUnsafeText(body) || hasUnsafeText(config.params)) throw new UnsafeInputError()
  return config
})

export const AUTH_NOTICE_KEY = 'auth-notice'

/** Rutas cuyo 401 lo maneja la propia pantalla (no expulsan la sesión). */
const AUTH_FLOW_PATHS = ['/invites/validate', '/auth/login', '/auth/refresh', '/auth/logout', '/register', '/forgot-password']

type RetriableConfig = InternalAxiosRequestConfig & { _retried?: boolean }
type FailoverConfig = InternalAxiosRequestConfig & { _baseIndex?: number }

function sendToLogin(notice?: string) {
  session.clear()
  try {
    if (notice) sessionStorage.setItem(AUTH_NOTICE_KEY, notice)
  } catch {
    /* sin aviso */
  }
  if (!window.location.pathname.startsWith('/login')) window.location.assign('/login')
}

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError<ApiErrorBody>) => {
    const config = error.config as (RetriableConfig & FailoverConfig) | undefined
    // Servidor caído: se reintenta en el siguiente de la lista.
    if (config && API_BASES.length > 1 && isServerDown(error) && canRetry(config, error)) {
      const tried = config._baseIndex ?? API_BASES.indexOf(String(config.baseURL))
      const next = (tried < 0 ? activeBase : tried) + 1
      if (next < API_BASES.length) {
        switchBase(next)
        config._baseIndex = next
        config.baseURL = API_BASES[next]
        return api(config)
      }
    }
    const url = config?.url ?? ''
    if (error.response?.status === 401 && config && !AUTH_FLOW_PATHS.some((p) => url.includes(p))) {
      // Token de acceso vencido: se renueva con la cookie y se reintenta una sola vez.
      if (!config._retried) {
        config._retried = true
        let renewed
        try {
          renewed = await session.refresh()
        } catch {
          // Servidor caído o reiniciándose: no se cierra la sesión; la pantalla muestra el error y reintenta.
          return Promise.reject(error)
        }
        if (renewed) {
          config.headers.Authorization = `Bearer ${renewed.access_token}`
          return api(config)
        }
      }
      sendToLogin('Tu sesión venció. Vuelve a ingresar.')
    }
    return Promise.reject(error)
  },
)

/** Mensaje legible de cualquier error de la API (string o lista de ValidationPipe). */
export function getErrorMessage(error: unknown, fallback = 'Ocurrió un error inesperado.'): string {
  if (axios.isAxiosError<ApiErrorBody>(error)) {
    const msg = error.response?.data?.message
    // Un 403 con código propio (SELF_ADMIN_FORBIDDEN, TARGET_SUPER_ADMIN...) ya trae su mensaje.
    if (error.response?.data?.error === 'MISSING_PERMISSION' || (error.response?.status === 403 && (!msg || !error.response?.data?.error)))
      return 'Tu usuario no tiene permiso para hacer esto. Pídeselo al administrador.'
    if (Array.isArray(msg)) return msg.join(' ')
    if (msg) return msg
    if (!error.response) return 'No se pudo conectar con el servidor. Revisa tu conexión.'
  }
  if (error instanceof Error && error.message) return error.message
  return fallback
}

/** Código de máquina del error (ACCOUNT_LOCKED, CASH_REGISTER_CLOSED, ...), si la API lo envía. */
export function getErrorCode(error: unknown): string | undefined {
  return axios.isAxiosError<ApiErrorBody>(error) ? error.response?.data?.error : undefined
}

export default api
