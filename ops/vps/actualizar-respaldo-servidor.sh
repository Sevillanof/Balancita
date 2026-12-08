#!/usr/bin/env bash
# Actualiza SOLO el respaldo del VPS (copias comprimidas). No reinicia balancita, no reconstruye la web, no borra nada.
# Se corre DESDE el Mac, sin cambiar de rama:  cd <repo> && git fetch origin main && git show origin/main:ops/vps/actualizar-respaldo-servidor.sh | ssh root@13.140.202.221 'bash -s'
# Primero trae main, instala los 2 scripts de respaldo y hace un ENSAYO (simulacro) que solo lista lo que haría esta noche.
set -euo pipefail
DIR=/home/balancita/Balancita
g() { sudo -u balancita git -C "$DIR" "$@"; }
echo "== Disco antes"; df -h / | tail -1
[ "$(g rev-parse --abbrev-ref HEAD)" = "main" ] || { echo "ERROR: el servidor no está en main; no hago nada."; exit 1; }
g fetch origin main -q
echo "== Lo que llega de main:"; g log --oneline HEAD..origin/main
fuera=$(g diff --name-only HEAD..origin/main | grep -v '^ops/vps/' || true)
if [ -n "$fuera" ]; then echo "ALTO: llegan archivos fuera de ops/vps (no es solo el respaldo):"; echo "$fuera"; exit 2; fi
g pull --ff-only -q
cd "$DIR/ops/vps"
bash -n balancita-respaldo.sh && bash -n balancita-respaldo-compactar.sh
install -m 755 balancita-respaldo.sh balancita-respaldo-compactar.sh /usr/local/bin/
echo "== Instalados:"; ls -l /usr/local/bin/balancita-respaldo*.sh
echo "== ENSAYO (no toca nada): qué haría esta noche"
/usr/local/bin/balancita-respaldo-compactar.sh /home/balancita/backups 4 simulacro
echo "LISTO. Esta noche a las 04:30 (Madrid) comprime solo las copias de días anteriores a hoy. Mañana mirá: df -h / y tail /home/balancita/respaldo.log"
