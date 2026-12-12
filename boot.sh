#!/data/data/com.termux/files/usr/bin/sh
# Arranque del control dentro de la TV (Termux:Boot). Antes de cada inicio toma la versión nueva
# si hay una en /sdcard/Download/tv-remote, y si el servidor se cae lo vuelve a levantar.
termux-wake-lock
SRC=/sdcard/Download/tv-remote
mkdir -p ~/tv-remote
cd ~/tv-remote
while true; do
  [ -f "$SRC/server.js" ] && cp "$SRC/server.js" ~/tv-remote/ 2>/dev/null
  [ -d "$SRC/public" ] && cp -r "$SRC/public" ~/tv-remote/ 2>/dev/null
  node server.js >> ~/tv-remote/log.txt 2>&1
  sleep 3
done
