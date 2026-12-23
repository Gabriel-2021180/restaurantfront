/** ¿El servidor responde? Lo actualiza el cliente HTTP; lo muestra el aviso superior. */
let reachable = true
const listeners = new Set<() => void>()

export const serverStatus = {
  get: () => reachable,
  set(next: boolean) {
    if (next === reachable) return
    reachable = next
    for (const l of listeners) l()
  },
  subscribe(l: () => void) {
    listeners.add(l)
    return () => void listeners.delete(l)
  },
}
