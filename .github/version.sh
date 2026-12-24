#!/usr/bin/env bash
# Versiones con aprobación. El mismo archivo está en restaurantapi, restaurantfront,
# Restoadmin_App y restaurant-db: si se cambia en uno, copiarlo a los demás.
#   proponer         : numera lo probado en develop y abre la solicitud "Aprobar vX" hacia main.
#                      Merge = aprobado, Close = rechazado.
#   esperar          : tras el Merge espera a que producción responda con esa versión.
#   revisar          : prueba las direcciones de RUTAS.
#   marcar           : guarda la versión como publicada (se podrá elegir para volver).
#   deshacer         : si algo falló, deja main como estaba antes (ANTES).
#   volver vX        : deja main igual a una versión ya publicada, sin borrar historial.
# SALUD: dirección que devuelve {version} (y db:true si SALUD_BASE=si).
# REQUIERE: dirección de la que se lee dbVersion/version de lo que debe estar publicado antes.
set -euo pipefail

RAMA=aprobar
[ -n "${ESPERA:-}" ] || ESPERA=900
error() { echo "::error::$*"; exit 1; }
resumen() { echo "$*"; echo "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

leer() { # versión del proyecto en una referencia
  if git cat-file -e "$1:pubspec.yaml" 2>/dev/null; then git show "$1:pubspec.yaml" | sed -nE 's/^version: *([0-9.]+).*/\1/p'
  else git show "$1:package.json" | jq -r .version; fi
}
escribir() {
  if [ -f pubspec.yaml ]; then sed -i -E "s/^(version: *)[0-9.]+/\1$1/" pubspec.yaml
  else npm version "$1" --no-git-tag-version --allow-same-version > /dev/null; fi
}
mayor() { sort -V | tail -1; }
identidad() {
  git config user.name "$GITHUB_ACTOR"
  git config user.email "$GITHUB_ACTOR@users.noreply.github.com"
}

# Una solicitud pendiente se calculó sobre el main anterior: se rehace encima del actual
# para que aprobarla publique exactamente lo que se probó, y no una mezcla.
rehacer_solicitud() {
  git fetch -q origin "+refs/heads/$RAMA:refs/remotes/origin/$RAMA" 2>/dev/null || return 0
  git merge-base --is-ancestor "origin/$RAMA" "$1" && return 0
  git checkout -q --detach "origin/$RAMA"
  git merge -q -s ours --no-edit -m "Actualizar solicitud" "$1"
  git push -q origin "HEAD:refs/heads/$RAMA"
}

restaurar() { # $1 = referencia, $2 = mensaje
  git read-tree -u --reset "$1"
  git checkout -q HEAD -- .github   # los pipelines no retroceden
  git diff --cached --quiet HEAD && return 1
  git commit -qm "$2"
  git push -q origin HEAD:main
  rehacer_solicitud "$(git rev-parse HEAD)"
}

responde() { # $1 = versión
  local limite=$((SECONDS + ESPERA)) r
  while :; do
    r="$(curl -fsS -m 15 "$SALUD" 2>/dev/null || true)"
    if [ "$(jq -r '.version // empty' <<<"$r" 2>/dev/null)" = "$1" ] &&
       { [ "${SALUD_BASE:-}" != si ] || [ "$(jq -r .db <<<"$r")" = true ]; }; then return 0; fi
    [ $SECONDS -lt $limite ] || return 1
    sleep "${PAUSA:-15}"
  done
}

requisitos() { # la base va antes que la API, y la API antes que la web
  local clave quiere hay r
  [ -n "${REQUIERE:-}" ] && [ -f package.json ] || return 0
  for clave in dbVersion apiVersion; do
    quiere="$(jq -r ".$clave // empty" package.json)"
    [ -n "$quiere" ] || continue
    r="$(curl -fsS -m 60 "$REQUIERE")" || error "Producción no responde: no se puede saber si ya está $clave $quiere."
    [ "$clave" = dbVersion ] && hay="$(jq -r '.dbVersion // "0.0.0"' <<<"$r")" || hay="$(jq -r '.version // "0.0.0"' <<<"$r")"
    [ "$(printf '%s\n' "$quiere" "$hay" | mayor)" = "$hay" ] ||
      error "Necesita $clave $quiere y en producción está $hay. Publica primero esa parte y vuelve a ejecutar este pipeline."
  done
}

proponer() {
  local extra actual base propia v lista cuerpo
  identidad
  requisitos
  git fetch -q origin main --tags
  lista="$(git log --no-merges --format='- %s' origin/main..HEAD | head -50)"
  # main solo puede tener de más lo que escribe este script (o un Merge aplastado).
  extra="$(git log --no-merges --cherry-pick --right-only --format=%s HEAD...origin/main | grep -vE '^(Volver a |Version v?[0-9]|Aprobar v)' || true)"
  [ -z "$extra" ] || error "main tiene cambios que no están en develop: $extra"
  actual="$(leer origin/main)"; propia="$(leer HEAD)"
  base="$( (git tag -l 'v[0-9]*' | sed -E 's/^v([0-9.]+).*/\1/'; echo "$actual") | mayor)"
  # Si develop ya trae un número mayor se respeta; si no, se sube el último.
  if [ "$propia" != "$base" ] && [ "$(printf '%s\n' "$propia" "$base" | mayor)" = "$propia" ]; then v="$propia"
  else v="${base%.*}.$((${base##*.} + 1))"; fi

  git merge -q -s ours --no-edit origin/main
  escribir "$actual"
  if git diff --quiet origin/main; then resumen "develop y producción son iguales: no hay nada que aprobar."; exit 0; fi
  escribir "$v"
  git diff --quiet || git commit -qam "Version $v"
  git push -q --force origin "HEAD:refs/heads/$RAMA"

  cuerpo="$(printf '%s\n\n' "**Todas las pruebas pasaron.** Producción tiene la $actual." "**Merge** = aprobar y publicar la $v. **Close** = rechazar; producción no cambia." "Cambios:" "$lista")"
  if [ -n "$(gh pr list --head "$RAMA" --base main --state open --json number --jq '.[].number')" ]; then
    gh pr edit "$RAMA" --title "Aprobar v$v" --body "$cuerpo"
  else
    gh pr create --base main --head "$RAMA" --title "Aprobar v$v" --body "$cuerpo" --assignee "$GITHUB_REPOSITORY_OWNER" ||
      error "GitHub no dejó crear la solicitud. Activa Settings > Actions > General > Allow GitHub Actions to create and approve pull requests."
  fi
  resumen "Solicitud lista: Aprobar v$v"
}

esperar() {
  local v; v="$(leer HEAD)"
  responde "$v" || error "La v$v no respondió en producción."
  resumen "Producción ya responde con la v$v"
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

marcar() {
  local v; v="$(leer HEAD)"
  identidad
  git rev-parse -q --verify "refs/tags/v$v" > /dev/null || { git tag "v$v"; git push -q origin "v$v"; }
  resumen "Publicada: v$v. Ya se puede elegir en Actions > volver."
}

deshacer() {
  local v previa; v="$(leer HEAD)"
  identidad
  git fetch -q origin main
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || error "La v$v falló, pero main ya cambió: no se toca."
  git cat-file -e "${ANTES:-x}^{commit}" 2>/dev/null || error "La v$v falló y no se conoce la versión anterior."
  previa="$(leer "$ANTES")"
  restaurar "$ANTES" "Volver a v$previa: la v$v falló" || error "La v$v falló y es igual a la anterior."
  resumen "La v$v falló en producción. Se volvió sola a la v$previa."
}

volver() {
  local v="$1"
  [[ "$v" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(\+[0-9]+)?$ ]] || error "Elige una versión en la lista (pestaña Tags) o escríbela, por ejemplo v1.2.0."
  identidad
  git fetch -q origin main --tags
  git rev-parse -q --verify "refs/tags/$v" > /dev/null || error "No existe $v. Hay: $(git tag | tr '\n' ' ')"
  git checkout -q -B main origin/main
  restaurar "refs/tags/$v" "Volver a $v" || resumen "main ya estaba en $v."
  [ -z "${SALUD:-}" ] || responde "$(leer "refs/tags/$v")" || error "Se pidió volver a $v, pero producción no responde con esa versión."
  resumen "Producción volvió a $v"
}

case "${1:-}" in
  proponer | esperar | revisar | marcar | deshacer) "$1" ;;
  volver) volver "${2:-}" ;;
  *) error "Uso: version.sh proponer | esperar | revisar | marcar | deshacer | volver vX" ;;
esac
