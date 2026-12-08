#!/bin/bash
# Compacta las copias diarias viejas y aplica la retención. Lo llama balancita-respaldo.sh DESPUÉS del Parquet, nunca antes.
# Uso: balancita-respaldo-compactar.sh <raiz-de-copias> <dias-a-guardar> [simulacro]
#  - Comprime (zstd -3, o gzip -1 si no hay zstd) los *.sqlite de las carpetas de días ANTERIORES a hoy. La de hoy queda sin comprimir:
#    el Parquet nocturno (y su reintento horario) lee de ahí.
#  - Borra carpetas AAAA-MM-DD más viejas que los días a guardar, comparando por el NOMBRE de la carpeta (no por mtime, que cambia al comprimir).
#  - Con "simulacro" solo lista lo que haría.
# Restaurar una copia: zstd -d archivo.sqlite.zst   (o gunzip archivo.sqlite.gz)
set -u
ROOT=${1:?falta la raiz de copias}
KEEP=${2:?falta cuantos dias guardar}
DRY=${3:-}
[[ $ROOT == /*/* ]] || { echo "raiz sospechosa: $ROOT" >&2; exit 2; }
[[ $KEEP =~ ^[0-9]+$ ]] && (( KEEP >= 1 )) || { echo "dias invalidos: $KEEP" >&2; exit 2; }
TODAY=$(date +%F)
CUTOFF=$(date -d "$TODAY -$((KEEP - 1)) days" +%F)
if command -v zstd >/dev/null 2>&1; then
  comp=(zstd -q -3 -T1 --rm); ext=zst
else
  comp=(gzip -1); ext=gz
fi
run() { if command -v ionice >/dev/null 2>&1; then nice -n 19 ionice -c3 "$@"; else nice -n 19 "$@"; fi; }
rc=0
for d in "$ROOT"/20??-??-??; do
  [[ -d $d ]] || continue
  name=$(basename "$d")
  if [[ $name < $CUTOFF ]]; then
    if [[ -n $DRY ]]; then echo "borraria $d"; else echo "borro $d"; rm -rf -- "$d" || rc=1; fi
    continue
  fi
  [[ $name < $TODAY ]] || continue
  for f in "$d"/*.sqlite; do
    [[ -f $f ]] || continue
    if [[ -n $DRY ]]; then echo "comprimiria $f"; continue; fi
    before=$(stat -c %s "$f")
    if run "${comp[@]}" -- "$f" 2>/dev/null || { [[ ${comp[0]} == gzip ]] && run gzip -1 "$f"; }; then
      echo "comprimido $f $before -> $(stat -c %s "$f.$ext") bytes"
    else
      echo "FALLA comprimir $f" >&2; rc=1
    fi
  done
done
exit $rc
