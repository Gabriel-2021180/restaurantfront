/** Un archivo de la web que ya no existe (se publicó otra versión) o no se pudo descargar. */
export const isChunkError = (error: unknown) =>
  error instanceof Error &&
  /dynamically imported module|importing a module script failed|unable to preload|valid javascript mime type/i.test(error.message)
