#!/usr/bin/env bash
# Builds y despliegues. El mismo archivo está en restaurantapi, restaurantfront,
# Restoadmin_App y restaurant-db: si se cambia en uno, copiarlo a los demás.
# build (al subir a develop):
#   numero        : decide el número del build y lo escribe en el proyecto (no sube nada).
#   guardar       : marca el build con su etiqueta vX; con PAQUETE guarda también ese archivo.
# deploy (lo inicia el panel "despliegues", después de aprobar). VERSION = etiqueta, SHA = commit:
#   comprobar     : el build existe, es el aprobado, y lo que necesita ya está en producción.
#   registrar     : deja main igual al build. main = lo que está en producción.
#   esperar       : espera a que producción responda con esa versión.
#   revisar       : prueba las direcciones de RUTAS.
#   deshacer      : devuelve main a ANTES (solo si main sigue en DESPUES).
set -euo pipefail

error() { echo "::error::$*"; exit 1; }
resumen() { echo "$*"; echo "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
salida() { echo "$1=$2" >> "${GITHUB_OUTPUT:-/dev/null}"; }
mayor() { sort -V | tail -1; }
sin_build() { sed -E 's/^v?([0-9]+\.[0-9]+\.[0-9]+).*/\1/'; }

leer() { # versión del proyecto en una referencia
  if git cat-file -e "$1:pubspec.yaml" 2>/dev/null; then git show "$1:pubspec.yaml" | sed -nE 's/^version: *([0-9.]+).*/\1/p'
  else git show "$1:package.json" | jq -r .version; fi
}
escribir() {
  if [ -f pubspec.yaml ]; then sed -i -E "s/^(version: *)[0-9.]+/\1$1/" pubspec.yaml
  else npm version "$1" --no-git-tag-version --allow-same-version > /dev/null; fi
}
identidad() {
  git config user.name "$GITHUB_ACTOR"
  git config user.email "$GITHUB_ACTOR@users.noreply.github.com"
}

numero() {
  local ultimo base propia v
  ultimo="$(git tag -l 'v[0-9]*' | mayor)"
  propia="$(leer HEAD)"; v="$propia"
  if [ -n "$ultimo" ]; then
    base="$(sin_build <<<"$ultimo")"
    # Un cambio que solo toca los pipelines no es una versión nueva del sistema.
    escribir "$(leer "$ultimo")"
    if git diff --quiet "$ultimo" -- . ':!.github'; then
      git checkout -q -- .; salida nuevo no
      resumen "Igual al build $ultimo: no hace falta otro."; return 0
    fi
    # Si develop ya trae un número mayor se respeta; si no, se sube el último.
    [ "$propia" != "$base" ] && [ "$(printf '%s\n' "$propia" "$base" | mayor)" = "$propia" ] ||
      v="${base%.*}.$((${base##*.} + 1))"
  fi
  escribir "$v"
  salida nuevo si; salida version "$v"
  # La app lleva además un número interno que siempre sube: Android no instala uno menor.
  if [ -f pubspec.yaml ]; then
    local n; n=$(( $( (echo 200; git tag -l 'v*+*' | sed 's/.*+//') | sort -n | tail -1) + 1 ))
    salida interno "$n"; v="$v+$n"
  fi
  salida etiqueta "v$v"
  echo "Build v$v"
}

guardar() {
  local lista ultimo
  identidad
  ultimo="$(git tag -l 'v[0-9]*' | mayor)"
  lista="$(git log --no-merges --format='- %s' ${ultimo:+"$ultimo.."}HEAD | head -30)"
  git diff --quiet || git commit -qam "Version $VERSION"
  git tag "$VERSION"; git push -q origin "refs/tags/$VERSION"
  if [ -n "${PAQUETE:-}" ]; then
    # prerelease: guardado, pero todavía no publicado.
    gh release create "$VERSION" "$PAQUETE" --verify-tag --prerelease --title "Build $VERSION" --notes "$lista" ||
      { git push -q origin ":refs/tags/$VERSION"; error "No se pudo guardar el paquete del build."; }
  fi
  resumen "Build guardado: **$VERSION**. Se instala desde el panel de despliegues."
}

requisitos() { # la base va antes que la API, y la API antes que la web
  local clave quiere hay r
  [ -n "${REQUIERE:-}" ] || return 0
  for clave in dbVersion apiVersion; do
    quiere="$(git show "$VERSION:package.json" | jq -r ".$clave // empty")"
    [ -n "$quiere" ] || continue
    r="$(curl -fsS -m 60 "$REQUIERE")" || error "Producción no responde: no se puede saber si ya está $clave $quiere."
    [ "$clave" = dbVersion ] && hay="$(jq -r '.dbVersion // "0.0.0"' <<<"$r")" || hay="$(jq -r '.version // "0.0.0"' <<<"$r")"
    [ "$(printf '%s\n' "$quiere" "$hay" | mayor)" = "$hay" ] ||
      error "Necesita $clave $quiere y en producción está $hay. Despliega primero esa parte."
  done
}

comprobar() {
  [[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(\+[0-9]+)?$ ]] || error "Versión no válida."
  git rev-parse -q --verify "refs/tags/$VERSION^{commit}" > /dev/null || error "No existe el build $VERSION."
  [ "$(git rev-parse "$VERSION^{commit}")" = "$SHA" ] || error "El build $VERSION no es el mismo que se aprobó."
  requisitos
}

registrar() {
  local arbol nuevo antes
  identidad
  git fetch -q origin main
  antes="$(git rev-parse origin/main)"
  # Contenido del build, con los pipelines actuales: esos no retroceden.
  git read-tree "$VERSION"
  git rm -rfq --cached --ignore-unmatch .github
  git read-tree --prefix=.github/ "HEAD:.github"
  arbol="$(git write-tree)"
  git read-tree HEAD
  if [ "$arbol" = "$(git rev-parse "$antes^{tree}")" ]; then nuevo="$antes"
  else
    nuevo="$(git commit-tree "$arbol" -p "$antes" -p "$VERSION" -m "${MENSAJE:-Desplegar $VERSION}")"
    git push -q origin "$nuevo:refs/heads/main"
  fi
  salida antes "$antes"; salida despues "$nuevo"
}

esperar() {
  local v limite r; v="$(sin_build <<<"$VERSION")"; limite=$((SECONDS + ${ESPERA:-900}))
  while :; do
    r="$(curl -fsS -m 15 "$SALUD" 2>/dev/null || true)"
    if [ "$(jq -r '.version // empty' <<<"$r" 2>/dev/null)" = "$v" ] &&
       { [ "${SALUD_BASE:-}" != si ] || [ "$(jq -r .db <<<"$r")" = true ]; }; then break; fi
    [ $SECONDS -lt $limite ] || error "$VERSION no respondió en producción."
    sleep "${PAUSA:-15}"
  done
  resumen "Producción ya responde con $VERSION"
}

revisar() { # RUTAS: una por línea, "código dirección"
  local codigo url hay mal=0
  while read -r codigo url; do
    [ -n "$codigo" ] || continue
    hay="$(curl -s -o /dev/null -m 30 --retry 3 -w '%{http_code}' "$url" || true)"
    if [ "$hay" = "$codigo" ]; then echo "bien  $hay $url"; else echo "::error::$url respondió $hay y se esperaba $codigo"; mal=1; fi
  done <<<"$RUTAS"
  return $mal
}

deshacer() {
  local nuevo
  [ -n "${ANTES:-}" ] || { echo "No se llegó a cambiar nada."; return 0; }
  [ "$ANTES" != "$DESPUES" ] || error "$VERSION falló, pero ya era la que estaba publicada."
  identidad
  git fetch -q origin main
  [ "$(git rev-parse origin/main)" = "$DESPUES" ] || error "$VERSION falló, pero main ya cambió: no se toca."
  nuevo="$(git commit-tree "$ANTES^{tree}" -p "$DESPUES" -m "Volver a la version anterior: $VERSION fallo")"
  git push -q origin "$nuevo:refs/heads/main"
  resumen "$VERSION falló en producción. Se volvió sola a la anterior."
}

case "${1:-}" in
  numero | guardar | comprobar | registrar | esperar | revisar | deshacer) "$1" ;;
  *) error "Uso: version.sh numero | guardar | comprobar | registrar | esperar | revisar | deshacer" ;;
esac
