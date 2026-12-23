/**
 * Repetir sin duplicar: cada escritura lleva una clave única (cabecera Idempotency-Key).
 * Si se corta la red no se sabe si el servidor la guardó; al repetir la misma acción se
 * manda la MISMA clave y la API devuelve el resultado ya guardado en vez de cobrar o pedir dos veces.
 * Con respuesta clara la clave se descarta: pedir dos veces lo mismo a propósito sigue valiendo dos.
 */
const REUSE_MS = 2 * 60_000

const uncertain = new Map<string, { key: string; at: number }>()

export function takeKey(signature: string, now = Date.now()): string {
  const previous = uncertain.get(signature)
  uncertain.delete(signature)
  return previous && now - previous.at < REUSE_MS ? previous.key : crypto.randomUUID()
}

/** El servidor no confirmó la operación: la próxima igual reutiliza la clave. */
export function markUncertain(signature: string, key: string, now = Date.now()) {
  uncertain.set(signature, { key, at: now })
}
