import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import type { ApiErrorBody } from '@/types/api'
import { markUncertain, takeKey } from '@/lib/api/idempotency'
import { isChunkError } from '@/lib/chunk-error'
import { serverStatus } from '@/lib/server-status'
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
 * El despliegue antiguo de Vercel se descarta siempre: puede usar otra base y partiría los datos.
 */
const API_BASES: string[] = [
  API_URL,
  ...String(import.meta.env.VITE_API_FALLBACK_URLS || '')
    .split(',')
    .map((u: string) => u.trim().replace(/\/+$/, ''))
    .filter((u) => u && !/\.vercel\.app(\/|:|$)/i.test(u)),
]
/** Respuestas que da la plataforma cuando el servidor está caído o sin cuota (no la API). */
const PLATFORM_STATUS = new Set([402, 502, 503, 504, 520, 521, 522, 523, 524, 530])
const BACK_TO_PRIMARY_MS = 60_000
let activeBase = 0
let switchedAt = 0

/** Cubre la espera del proxy (comprobar, despertar el respaldo y escribir); sin límite, un corte dejaría el botón girando. */
const TIMEOUT_MS = 70_000

export const api = axios.create({ baseURL: API_URL, withCredentials: true, timeout: TIMEOUT_MS })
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

const isRead = (method?: string) => ['get', 'head', 'options'].includes((method ?? 'get').toLowerCase())

/**
 * Escrituras: solo se reintentan si el servidor claramente no las recibió (sin cuota, despliegue
 * inexistente). Un corte de red o un 502/504 no lo aseguran: repetirlas podría cobrar dos veces.
 */
function canRetry(config: InternalAxiosRequestConfig, error: AxiosError): boolean {
  if (isRead(config.method)) return true
  return error.response?.status === 402 || error.response?.status === 404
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

const IDEMPOTENCY_HEADER = 'Idempotency-Key'

api.interceptors.request.use((config) => {
  // Tras un rato en un servidor de respaldo se vuelve a probar el principal.
  if (activeBase !== 0 && Date.now() - switchedAt > BACK_TO_PRIMARY_MS) switchBase(0)
  if ((config as FailoverConfig)._baseIndex === undefined) config.baseURL = API_BASES[activeBase]
  const token = session.getToken()
  if (token) config.headers.Authorization = `Bearer ${token}`
  const body = config.data instanceof FormData ? Object.fromEntries(config.data.entries()) : config.data
  if (hasUnsafeText(body) || hasUnsafeText(config.params)) throw new UnsafeInputError()
  if (!isRead(config.method) && !(config.data instanceof FormData) && !config.headers.has(IDEMPOTENCY_HEADER)) {
    const signature = `${config.method} ${config.url} ${JSON.stringify(config.data ?? null)}`
    ;(config as RetriableConfig)._signature = signature
    config.headers.set(IDEMPOTENCY_HEADER, takeKey(signature))
  }
  return config
})

export const AUTH_NOTICE_KEY = 'auth-notice'

/** Rutas cuyo 401 lo maneja la propia pantalla (no expulsan la sesión). */
const AUTH_FLOW_PATHS = ['/invites/validate', '/auth/login', '/auth/refresh', '/auth/logout', '/register', '/forgot-password']

type RetriableConfig = InternalAxiosRequestConfig & { _retried?: boolean; _signature?: string }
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
  (response) => {
    serverStatus.set(true)
    return response
  },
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
    if (config?._signature && (!error.response || error.response.status >= 500)) {
      markUncertain(config._signature, String(config.headers.get(IDEMPOTENCY_HEADER)))
    }
    if (error.code !== 'ERR_CANCELED' && config) serverStatus.set(Boolean(error.response) && !isServerDown(error))
    const url = config?.url ?? ''
    if (error.response?.status === 401 && config && !AUTH_FLOW_PATHS.some((p) => url.includes(p))) {
      // Token de acceso vencido: se renueva con la cookie y se reintenta una sola vez.
      if (!config._retried) {
        config._retried = true
        let renewed
        try {
          renewed = await session.refresh(String(config.headers.Authorization ?? '').replace('Bearer ', ''))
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
  if (isChunkError(error)) return 'Hay una versión nueva del sistema o falló la descarga. Recarga la página e intenta de nuevo.'
  if (axios.isAxiosError<ApiErrorBody>(error)) {
    const status = error.response?.status
    const code = error.response?.data?.error
    const msg = error.response?.data?.message
    if (!error.response) {
      return isRead(error.config?.method)
        ? 'No se pudo conectar con el servidor. Revisa tu conexión.'
        : 'Se perdió la conexión con el servidor. Revisa si la operación se guardó antes de repetirla.'
    }
    if ((status === 502 || status === 503) && (!msg || code === 'INTERNAL_ERROR'))
      return 'El servicio no está disponible en este momento. Intenta de nuevo en unos segundos.'
    if (status === 504 && (!msg || code === 'INTERNAL_ERROR'))
      return isRead(error.config?.method)
        ? 'El servidor tardó demasiado. Intenta de nuevo.'
        : 'El servidor no confirmó la operación. Revisa si se guardó antes de repetirla.'
    // Un 403 con código propio (SELF_ADMIN_FORBIDDEN, TARGET_SUPER_ADMIN...) ya trae su mensaje.
    if (code === 'MISSING_PERMISSION' || code === 'MISSING_ROLE' || (status === 403 && (!msg || !code)))
      return 'Tu usuario no tiene permiso para hacer esto. Pídeselo al administrador.'
    if (Array.isArray(msg)) return msg.join(' ')
    return msg || fallback
  }
  if (error instanceof Error && error.message) return error.message
  return fallback
}

/** La API revisó el dato y lo rechazó (no es un corte, una caída ni el límite de intentos). */
export function isRejectedInput(error: unknown): boolean {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined
  return status !== undefined && status >= 400 && status < 500 && status !== 402 && status !== 429
}

/** Código de máquina del error (ACCOUNT_LOCKED, CASH_REGISTER_CLOSED, ...), si la API lo envía. */
export function getErrorCode(error: unknown): string | undefined {
  return axios.isAxiosError<ApiErrorBody>(error) ? error.response?.data?.error : undefined
}

export default api
