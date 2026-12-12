#!/data/data/com.termux/files/usr/bin/bash
# Se ejecuta UNA vez dentro de Termux en la TV. Instala Node + adb, copia el control y lo deja arrancando solo.
set -e
echo ">> Preparando Termux..."
termux-wake-lock 2>/dev/null || true
export DEBIAN_FRONTEND=noninteractive
yes | pkg upgrade -y -o Dpkg::Options::="--force-confnew" || true
pkg install -y nodejs-lts android-tools

echo ">> Copiando el control remoto..."
SRC=/sdcard/Download/tv-remote
mkdir -p ~/tv-remote
cp -r "$SRC"/server.js "$SRC"/public ~/tv-remote/
echo ">> Configurando arranque automatico..."
mkdir -p ~/.termux/boot
cp "$SRC/boot.sh" ~/.termux/boot/tv-remote.sh
chmod +x ~/.termux/boot/tv-remote.sh

echo ""
echo ">> LISTO. Abri la web en el celular -> Ajustes -> 'Vincular la TV' y segui los pasos."
echo ""
sh ~/.termux/boot/tv-remote.sh &
sleep 6
tail -n 8 ~/tv-remote/log.txt
