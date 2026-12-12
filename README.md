# Control TV — control remoto web para Chromecast con Google TV

Control remoto que se usa desde el navegador del celular (iPhone o Android) para manejar un **Chromecast con Google TV** por WiFi.

- **Control**: cruz, OK, Home, Atrás, volumen, silencio, canales, reproducción, números y botones de colores.
- **Teclado**: escribís en el celular y el texto va directo a la TV.
- **Apps**: lista las apps instaladas en la TV y las abre con un toque.
- **TizenTube**: botón para abrirlo directo.
- **Canales**: busca canales de YouTube dentro de TizenTube y abre canales de **Kick** en la app de Kick.

> Una página web sola no puede hablarle a la TV. El control trae un servidor chico (Node.js) que se comunica con la TV por **ADB**. Puede correr **dentro de la propia TV** (con Termux) o en una PC de la misma red.

## Abrirlo desde la página web

👉 **https://xcolen-maker.github.io/control-tv/**

La primera vez te pide la IP de tu TV y la guarda **solo en tu celular** (no se manda a ningún lado). Después, cada vez que abrís la página te lleva directo al control de tu TV. En Safari: **Compartir → Agregar a inicio** para tenerlo como app.

La página es solo la entrada: los navegadores no dejan que una página `https://` le mande órdenes a un aparato de tu casa, así que el control en sí corre en tu TV (o en tu PC) y la página te lleva hasta ahí. Tenés que estar en la misma WiFi que la TV.

## Requisitos

- Chromecast con Google TV con **Opciones para desarrolladores** activadas
  (Ajustes → Sistema → Información → tocar 7 veces "Compilación del SO de Android TV").
- **Depuración inalámbrica** activada (Ajustes → Sistema → Opciones para desarrolladores).
- Unos **500 MB libres** en la TV si querés que corra adentro de ella.

## Opción A: correr dentro de la TV (sin PC después)

Hace falta una PC con Windows **una sola vez** para la instalación.

1. Instalá ADB en la PC:
   ```powershell
   winget install --id Google.PlatformTools --exact
   ```
2. Vinculá la PC con la TV: en la TV abrí *Depuración inalámbrica → Vincular dispositivo con código* y corré:
   ```powershell
   adb pair IP_DE_LA_TV:PUERTO CODIGO
   ```
3. Corré el instalador. Baja Termux y Termux:Boot oficiales de GitHub, los instala en la TV y copia el control:
   ```powershell
   powershell -ExecutionPolicy Bypass -File PREPARAR-TV.ps1 -TvIp IP_DE_LA_TV
   ```
4. Esperá unos 3 minutos. Después, en el celular abrí `http://IP_DE_LA_TV:3000`, andá a **Ajustes → Vincular la TV** y poné el puerto y el código que muestra la TV en *Vincular dispositivo con código*.

El control arranca solo cada vez que se prende la TV.

## Opción B: correr en una PC

1. Instalá [Node.js](https://nodejs.org) y ADB (ver el paso 1 de arriba).
2. Hacé doble clic en `INICIAR.bat` (o corré `node server.js`).
3. En el celular abrí la dirección que muestra la consola (`http://IP_DE_LA_PC:3000`). En **Ajustes** poné la IP de la TV y vinculala.

## Personalizar canales

En **Ajustes → Canales** se editan las listas:

- YouTube: `Nombre | texto a buscar`
- Kick: `Nombre | usuario de kick`

Se guardan en `config.json`, que no se sube al repo.

## Cómo funciona Kick

La app de Kick para Android TV no acepta links a canales. El control abre la app, entra al buscador, escribe el usuario con el teclado en pantalla de la app y abre el primer canal de los resultados. Tarda unos 20 segundos.

## Aviso

Proyecto personal, sin relación con Google, YouTube, TizenTube ni Kick. ADB da control total de la TV: usalo solo en tu red de casa.
