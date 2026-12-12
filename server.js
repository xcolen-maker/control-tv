// Puente entre la web del control remoto (celular) y el Chromecast con Google TV usando ADB por WiFi.
// Sin dependencias: solo Node.js + adb.exe.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');

// Si corre dentro de la TV (Termux), la TV se controla a sí misma por 127.0.0.1.
const ON_TV = /com\.termux/.test(process.env.PREFIX || '');

// Autoactualización en la TV: copia lo que haya nuevo en /sdcard/Download/tv-remote
// (módulos .js y el script de arranque). server.js y public/ ya los copia boot.sh.
if (ON_TV) {
  const SRC = '/sdcard/Download/tv-remote';
  try {
    for (const f of fs.readdirSync(SRC)) {
      if (f.endsWith('.js') && f !== 'server.js') fs.copyFileSync(path.join(SRC, f), path.join(ROOT, f));
    }
    const boot = path.join(process.env.HOME || '', '.termux', 'boot', 'tv-remote.sh');
    if (fs.existsSync(path.join(SRC, 'boot.sh')) && fs.existsSync(path.dirname(boot))) {
      fs.copyFileSync(path.join(SRC, 'boot.sh'), boot);
      fs.chmodSync(boot, 0o755);
    }
  } catch {}
}

// ---------- Config ----------
const DEFAULT_CONFIG = {
  tvIp: ON_TV ? '127.0.0.1' : '',
  tizentubePackage: '',          // vacío = se detecta solo en la TV
  searchMode: 'intent',          // 'intent' (deep link de búsqueda) o 'macro' (abre la app y escribe)
  youtubeChannels: [
    { name: 'Davoo Xeneize', query: 'Davoo Xeneize', channelId: 'UCiivq2F50ddJ7BkBGILuTKQ' },
    { name: 'La Cobra', query: 'La Cobra', channelId: 'UCCfPkh8osJPC2pPq283kKXg' },
    { name: 'BenitoSDR', query: 'BenitoSDR', channelId: 'UC2uQkM2SCtYCI-ZF3Qa73OQ' },
  ],
  kickChannels: [
    { name: 'Davoo Xeneize', slug: 'davooxeneize' },
    { name: 'La Cobra', slug: 'lacobraaa' },
  ],
};
function loadConfig() {
  try { return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; }
  catch { return { ...DEFAULT_CONFIG }; }
}
function saveConfig() { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); }
let config = loadConfig();
// Dentro de la TV siempre se controla a sí misma (ignora una IP mal puesta desde Ajustes).
if (ON_TV) config.tvIp = '127.0.0.1';

// ---------- ADB ----------
function findAdb() {
  const candidates = [
    path.join(ROOT, 'platform-tools', 'adb.exe'),
    path.join(ROOT, 'platform-tools', 'adb'),
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'adb.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages', 'Google.PlatformTools_Microsoft.Winget.Source_8wekyb3d8bbwe', 'platform-tools', 'adb.exe'),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return 'adb'; // en el PATH
}
const ADB = findAdb();
// Serial actual. Con "depuración inalámbrica" el puerto cambia en cada reinicio → se busca por mDNS.
let currentSerial = null;
const serial = () => currentSerial || (config.tvIp.includes(':') ? config.tvIp : `${config.tvIp}:5555`);

function adb(args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(ADB, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (stdout || '').toString(), err: (stderr || (err && err.message) || '').toString() });
    });
  });
}
const sh = (cmd, timeout) => adb(['-s', serial(), 'shell', cmd], timeout);

// Shell persistente: las teclas salen al instante sin abrir un proceso nuevo cada vez.
let shellProc = null;
function getShell() {
  if (shellProc && !shellProc.killed && shellProc.exitCode === null) return shellProc;
  shellProc = spawn(ADB, ['-s', serial(), 'shell'], { windowsHide: true });
  shellProc.on('exit', () => { shellProc = null; });
  shellProc.on('error', () => { shellProc = null; });
  shellProc.stdout.on('data', () => {});
  shellProc.stderr.on('data', () => {});
  return shellProc;
}
function fire(cmd) {
  try { getShell().stdin.write(cmd + '\n'); return true; } catch { shellProc = null; return false; }
}

async function isConnected() {
  if (!config.tvIp) return false;
  const r = await adb(['devices']);
  return r.out.split('\n').some((l) => l.startsWith(serial()) && /\tdevice/.test(l));
}

// Antes de cualquier acción que lea la TV: si no hay conexión, intenta reconectar y si no, avisa claro.
const NOT_LINKED = 'La TV no está conectada. Andá a Ajustes → "Vincular la TV" y poné el puerto y el código que muestra la TV.';
async function requireTv() {
  if (await isConnected()) return;
  const r = await connectTv();
  if (!r.connected) throw new Error(NOT_LINKED);
}

// Una sola búsqueda a la vez: si ya hay una en curso, todos esperan la misma.
let connecting = null;
function connectTv() {
  if (!connecting) connecting = doConnectTv().finally(() => { connecting = null; });
  return connecting;
}
// Puertos de la TV que se sabe que no son ADB (Cast, control remoto de Google, etc.)
const NOT_ADB_PORTS = new Set([3000, 5037, 6466, 6467, 8008, 8009, 8012, 8443, 9000, 10001, 10042]);

async function doConnectTv() {
  if (await isConnected()) return { connected: true, message: 'ya conectada' };
  if (shellProc) { shellProc.kill(); shellProc = null; }
  const ip = config.tvIp.split(':')[0];
  const tries = [];
  if (config.tvIp.includes(':')) tries.push(config.tvIp);
  tries.push(`${ip}:5555`);
  // Dentro de la TV, Android dice directamente en qué puerto escucha la depuración inalámbrica.
  if (ON_TV) {
    const port = await new Promise((res) => execFile('getprop', ['service.adb.tls.port'], (e, o) => res((o || '').trim())));
    if (/^\d+$/.test(port) && port !== '0') tries.unshift(`127.0.0.1:${port}`);
  }
  // Puerto de depuración inalámbrica anunciado por mDNS
  const m = await adb(['mdns', 'services'], 10000);
  for (const line of m.out.split('\n')) {
    const f = line.match(/_adb-tls-connect\._tcp\.?\s+(\d+\.\d+\.\d+\.\d+):(\d+)/);
    if (f && (ON_TV || f[1] === ip)) tries.push(`${ON_TV ? '127.0.0.1' : f[1]}:${f[2]}`);
  }
  if (ON_TV && config.lastPort) tries.unshift(`127.0.0.1:${config.lastPort}`);
  let msg = '';
  const attempt = async (s) => {
    currentSerial = s;
    const r = await adb(['connect', s], 15000);
    msg = (r.out + r.err).trim();
    // La TV tarda un momento en aceptar (TLS): se espera hasta ~4 s antes de darlo por fallado.
    for (let i = 0; i < 8; i++) {
      if (await isConnected()) {
        const port = s.split(':')[1];
        if (ON_TV && port !== config.lastPort) { config.lastPort = port; saveConfig(); }
        return true;
      }
      if (/refused|failed|cannot/i.test(msg)) break;
      await sleep(500);
    }
    await adb(['disconnect', s], 5000); // no dejar entradas "offline" que confundan
    return false;
  };
  for (const s of [...new Set(tries)]) if (await attempt(s)) return { connected: true, message: msg };
  // Dentro de la TV: el puerto de "depuración inalámbrica" cambia en cada reinicio y no se publica.
  // Se buscan los puertos abiertos en la propia TV y se prueba adb en cada uno.
  if (ON_TV) {
    for (const port of await scanLocalPorts(30000, 49999)) {
      if (String(port) === String(PORT) || NOT_ADB_PORTS.has(port)) continue;
      if (await attempt(`127.0.0.1:${port}`)) return { connected: true, message: msg };
    }
  }
  currentSerial = null;
  return { connected: false, message: msg };
}

function scanLocalPorts(from, to) {
  const net = require('net');
  const open = [];
  let next = from;
  const probe = (port) => new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { s.destroy(); if (ok) open.push(port); res(); };
    s.setTimeout(300, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  const worker = async () => { while (next <= to) await probe(next++); };
  return Promise.all(Array.from({ length: 400 }, worker)).then(() => open.sort((a, b) => a - b));
}

// ---------- Acciones ----------
const KEYS = {
  up: 19, down: 20, left: 21, right: 22, ok: 23,
  home: 3, back: 4, power: 26, volup: 24, voldown: 25, mute: 164,
  chup: 166, chdown: 167, guide: 172, list: 82, input: 178,
  rew: 89, play: 126, pause: 127, playpause: 85, ff: 90,
  red: 183, green: 184, yellow: 185, blue: 186,
  del: 67, enter: 66, search: 84,
  n0: 7, n1: 8, n2: 9, n3: 10, n4: 11, n5: 12, n6: 13, n7: 14, n8: 15, n9: 16,
};

// "input text" no soporta tildes ni ñ: se convierten a letras simples.
function shellText(text) {
  const plain = text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ñ/g, 'n').replace(/Ñ/g, 'N')
    .replace(/[^\x20-\x7E]/g, '');
  const escaped = plain.replace(/%/g, '').replace(/ /g, '%s').replace(/'/g, `'\\''`);
  return `input text '${escaped}'`;
}

async function listApps() {
  await requireTv();
  let pkgs = new Set();
  const r = await sh('cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER');
  for (const m of r.out.matchAll(/([a-zA-Z][\w.]+)\/[\w.$]+/g)) pkgs.add(m[1]);
  if (pkgs.size === 0) {
    const r2 = await sh('pm list packages -3');
    for (const m of r2.out.matchAll(/package:([\w.]+)/g)) pkgs.add(m[1]);
  }
  return [...pkgs].sort();
}

// ---------- ¿Está en vivo? (Kick y YouTube) ----------
const WEB_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Accept-Language': 'es-AR,es;q=0.9',
};
const KNOWN_YT_IDS = {
  'davoo xeneize': 'UCiivq2F50ddJ7BkBGILuTKQ', davooxeneize: 'UCiivq2F50ddJ7BkBGILuTKQ',
  'la cobra': 'UCCfPkh8osJPC2pPq283kKXg', lacobra: 'UCCfPkh8osJPC2pPq283kKXg',
  benitosdr: 'UC2uQkM2SCtYCI-ZF3Qa73OQ', 'benito sdr': 'UC2uQkM2SCtYCI-ZF3Qa73OQ',
};
const liveCache = new Map(); // clave → { at, value }
const LIVE_TTL = 60 * 1000;

async function fetchText(url, accept) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { headers: { ...WEB_HEADERS, ...(accept ? { Accept: accept } : {}) }, signal: ctrl.signal, redirect: 'follow' });
    return { status: r.status, text: await r.text() };
  } finally { clearTimeout(t); }
}

// API oficial de Kick (https://dev.kick.com): token de aplicación con Client ID + Client Secret.
let kickToken = null; // { value, exp }
async function kickAppToken() {
  if (kickToken && Date.now() < kickToken.exp) return kickToken.value;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: config.kickClientId, client_secret: config.kickClientSecret });
  const r = await fetch('https://id.kick.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!r.ok) throw new Error(`Kick no aceptó la clave (${r.status}). Revisá Client ID y Secret en Ajustes.`);
  const j = await r.json();
  kickToken = { value: j.access_token, exp: Date.now() + Math.max(60, (j.expires_in || 3600) - 120) * 1000 };
  return kickToken.value;
}
async function kickLiveOfficial(slug) {
  const token = await kickAppToken();
  const r = await fetch(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (r.status === 401) { kickToken = null; throw new Error('Clave de Kick vencida, reintentando'); }
  if (!r.ok) throw new Error(`Kick respondió ${r.status}`);
  const ch = ((await r.json()).data || [])[0];
  if (!ch) throw new Error('Canal de Kick no encontrado');
  const st = ch.stream || {};
  return st.is_live ? { live: true, title: ch.stream_title || null, viewers: st.viewer_count ?? null } : { live: false };
}

async function kickLive(slug) {
  if (config.kickClientId && config.kickClientSecret) return kickLiveOfficial(slug);
  const { status, text } = await fetchText(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, 'application/json');
  if (status === 403) throw new Error('Kick bloquea esta consulta. Poné tu clave de la API de Kick en Ajustes.');
  if (status !== 200) throw new Error(`Kick respondió ${status}`);
  const j = JSON.parse(text);
  const ls = j.livestream;
  return ls ? { live: true, title: ls.session_title || null, viewers: ls.viewer_count ?? null } : { live: false };
}

// En YouTube, /channel/ID/live apunta al video en vivo si hay uno. Un vivo solo programado cuenta como offline.
async function youtubeLive(channelId) {
  const { status, text } = await fetchText(`https://www.youtube.com/channel/${channelId}/live`);
  if (status !== 200) throw new Error(`YouTube respondió ${status}`);
  const onWatch = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=/.test(text);
  const live = onWatch && /"isLive":true|"isLiveNow":true/.test(text) && !/"isUpcoming":true/.test(text);
  const title = live ? ((text.match(/<meta name="title" content="([^"]*)"/) || [])[1] || null) : null;
  return { live, title: title && title.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'") };
}

// Canal agregado a mano sin ID: se busca por @nombre una vez y se guarda.
async function resolveYoutubeId(ch) {
  if (ch.channelId) return ch.channelId;
  const key = String(ch.query || ch.name).toLowerCase().trim();
  let id = KNOWN_YT_IDS[key] || KNOWN_YT_IDS[String(ch.name).toLowerCase().trim()];
  if (!id) {
    const handle = String(ch.query || ch.name).replace(/\s+/g, '');
    const { text } = await fetchText(`https://www.youtube.com/@${encodeURIComponent(handle)}`);
    id = (text.match(/"externalId":"(UC[\w-]{22})"/) || [])[1];
  }
  if (id) { ch.channelId = id; saveConfig(); }
  return id || null;
}

async function cachedLive(key, fn) {
  const c = liveCache.get(key);
  if (c && Date.now() - c.at < LIVE_TTL) return c.value;
  let value;
  try { value = await fn(); } catch (e) { value = c ? { ...c.value, stale: true } : { live: null, error: e.message }; }
  liveCache.set(key, { at: Date.now(), value });
  return value;
}

async function allLive() {
  const yt = await Promise.all((config.youtubeChannels || []).map(async (ch) => {
    const id = await resolveYoutubeId(ch).catch(() => null);
    if (!id) return { live: null, error: 'No encontré el canal de YouTube' };
    return cachedLive(`yt:${id}`, () => youtubeLive(id));
  }));
  const kick = await Promise.all((config.kickChannels || []).map((ch) => cachedLive(`kick:${ch.slug}`, () => kickLive(ch.slug))));
  return { yt, kick, checkedAt: Date.now() };
}

// ---------- Íconos y nombres reales (leídos del APK de cada app, como el inicio de la TV) ----------
const { appInfo, argbToCss } = require('./apkinfo');
const ICON_DIR = path.join(ROOT, 'icons');
const TMP_DIR = path.join(ROOT, '.tmp');
let iconQueue = Promise.resolve();
const iconPending = new Map();

function readMeta(pkg) { try { return JSON.parse(fs.readFileSync(path.join(ICON_DIR, `${pkg}.json`), 'utf8')); } catch { return null; } }

async function extractAppInfo(pkg) {
  const r = await sh(`pm path ${pkg}`);
  const apks = [...r.out.matchAll(/package:(\S+\.apk)/g)].map((m) => m[1]);
  if (!apks.length) throw new Error('sin APK');
  const meta = readMeta(pkg);
  if (meta && meta.apk === apks[0]) return meta; // misma versión instalada → usar lo guardado
  fs.mkdirSync(ICON_DIR, { recursive: true });
  // Dentro de la TV los APK se pueden leer directo; si no, se copian por adb.
  let files = apks.filter((f) => { try { fs.accessSync(f, fs.constants.R_OK); return true; } catch { return false; } });
  let tmp = null;
  if (files.length !== apks.length) {
    tmp = path.join(TMP_DIR, pkg);
    fs.mkdirSync(tmp, { recursive: true });
    files = [];
    for (const [i, apk] of apks.entries()) {
      // Solo hacen falta la base y los splits de recursos/densidad (no las librerías nativas).
      if (i > 0 && /split_config\.(arm|x86)/.test(apk)) continue;
      const dest = path.join(tmp, `${i}.apk`);
      const p = await adb(['-s', serial(), 'pull', apk, dest], 180000);
      if (p.ok) files.push(dest);
    }
  }
  try {
    const info = appInfo(files);
    const img = info.banner || info.icon;
    const out = { apk: apks[0], label: info.label || null, kind: info.banner ? 'banner' : info.icon ? 'icon' : null, ext: img ? img.ext : null, bg: argbToCss(img && img.bg) };
    if (img) fs.writeFileSync(path.join(ICON_DIR, `${pkg}.${img.ext}`), img.data);
    fs.writeFileSync(path.join(ICON_DIR, `${pkg}.json`), JSON.stringify(out));
    return out;
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Una app por vez (la TV tiene poca memoria); pedidos repetidos comparten el mismo trabajo.
function getAppInfo(pkg) {
  if (!/^[\w.]+$/.test(pkg)) return Promise.reject(new Error('paquete inválido'));
  if (iconPending.has(pkg)) return iconPending.get(pkg);
  const job = iconQueue.then(() => extractAppInfo(pkg)).finally(() => iconPending.delete(pkg));
  iconQueue = job.catch(() => {});
  iconPending.set(pkg, job);
  return job;
}

let cachedTizenTube = null;
async function tizentubePackage() {
  if (config.tizentubePackage) return config.tizentubePackage;
  if (cachedTizenTube) return cachedTizenTube;
  await requireTv();
  const r = await sh('pm list packages');
  const all = [...r.out.matchAll(/package:([\w.]+)/g)].map((m) => m[1]);
  cachedTizenTube = all.find((p) => /tizentube/i.test(p)) || all.find((p) => /reisxd/i.test(p)) || null;
  return cachedTizenTube;
}

const launch = (pkg) => sh(`monkey -p ${pkg} -c android.intent.category.LEANBACK_LAUNCHER 1 || monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function searchTizenTube(query) {
  const pkg = await tizentubePackage();
  if (!pkg) throw new Error('No encontré TizenTube instalado en la TV. Poné el paquete en Ajustes.');
  if (config.searchMode === 'intent') {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    const r = await sh(`am start -a android.intent.action.VIEW -d '${url}' -p ${pkg}`);
    if (r.ok && !/Error/i.test(r.out + r.err)) return { mode: 'intent', pkg };
  }
  // Macro: abrir la app, ir a buscar y escribir.
  await launch(pkg);
  await sleep(4500);
  await sh(`input keyevent ${KEYS.search}`);
  await sleep(1500);
  await sh(shellText(query));
  await sleep(400);
  await sh(`input keyevent ${KEYS.enter}`);
  return { mode: 'macro', pkg };
}

// La app de Kick para TV no acepta links (revisado en su APK): se maneja su buscador con el D-pad.
// Teclado de la app: grilla de 6 columnas + fila final con "_", espacio y borrar.
const KICK_PKG = 'com.kick.mobile';
const KICK_GRID = ['abcdef', 'ghijkl', 'mnopqr', 'stuvwx', 'yz1234', '567890'];
function kickTypeKeys(slug) {
  let r = 0, c = 0; const keys = [];
  const move = (tr, tc) => {
    while (r < tr) { keys.push(20); r++; } while (r > tr) { keys.push(19); r--; }
    while (c < tc) { keys.push(22); c++; } while (c > tc) { keys.push(21); c--; }
  };
  for (const ch of slug.toLowerCase()) {
    if (ch === '_') { move(5, 0); keys.push(20); keys.push(23); keys.push(19); r = 5; c = 0; continue; }
    const row = KICK_GRID.findIndex((g) => g.includes(ch));
    if (row < 0) continue;
    move(row, KICK_GRID[row].indexOf(ch)); keys.push(23);
  }
  move(5, 5); // a la última fila → la flecha derecha cae en el primer canal de "Canales"
  return keys;
}
let kickBusy = false;
async function openKick(slug) {
  await requireTv();
  const pkgs = await sh(`pm list packages ${KICK_PKG}`);
  if (!pkgs.ok) throw new Error(NOT_LINKED);
  // Siempre la app de Kick: si no está instalada se avisa (nunca se abre la web).
  if (!pkgs.out.includes(`package:${KICK_PKG}`)) throw new Error('La app de Kick no está instalada en la TV. Instalala desde el Play Store.');
  if (kickBusy) return { mode: 'busy' };
  kickBusy = true;
  (async () => {
    try {
      await sh(`am force-stop ${KICK_PKG}`);
      await launch(KICK_PKG);
      await sleep(10000);
      await sh('input keyevent 19; sleep 0.6; input keyevent 21; sleep 1.5; input keyevent 20; sleep 0.6');
      const keys = kickTypeKeys(slug);
      await sh(keys.map((k) => `input keyevent ${k}`).join('; '), 60000);
      await sleep(3500);
      await sh('input keyevent 22; sleep 0.8; input keyevent 23');
    } finally { kickBusy = false; }
  })();
  return { mode: 'app' };
}

async function closeForeground() {
  const r = await sh('dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity"');
  const m = r.out.match(/u0 ([\w.]+)\//);
  if (m && !/launcher|tvlauncher|apps\.tv|com\.termux/i.test(m[1])) {
    await sh(`am force-stop ${m[1]}`);
    return m[1];
  }
  fire(`input keyevent ${KEYS.home}`);
  return null;
}

// ---------- HTTP ----------
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

// IPs de esta máquina en la red (en Android os.networkInterfaces puede fallar → se pregunta por adb).
async function lanIps() {
  let ips = [];
  try {
    ips = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  } catch {}
  if (ips.length === 0 && ON_TV) {
    const r = await sh('ip -4 addr show');
    ips = [...r.out.matchAll(/inet (\d+\.\d+\.\d+\.\d+)/g)].map((m) => m[1]).filter((ip) => !ip.startsWith('127.'));
  }
  return ips;
}

const routes = {
  'GET /api/status': async () => ({
    connected: await isConnected(), tvIp: config.tvIp, adb: ADB, onTv: ON_TV,
    urls: (await lanIps()).map((ip) => `http://${ip}:${PORT}`),
    config: { ...config, kickClientSecret: undefined, kickKeySaved: !!(config.kickClientId && config.kickClientSecret) },
  }),
  'POST /api/connect': async (b) => {
    if (b.ip && !ON_TV) { config.tvIp = b.ip.trim(); saveConfig(); }
    cachedTizenTube = null; currentSerial = null;
    return connectTv();
  },
  // Vincular con "Depuración inalámbrica → Vincular con código" (puerto y código que muestra la TV).
  'POST /api/pair': async (b) => {
    const port = String(b.port || '').replace(/\D/g, '');
    const code = String(b.code || '').replace(/\D/g, '');
    if (!port || code.length !== 6) throw new Error('Poné el puerto y el código de 6 números que muestra la TV');
    const host = ON_TV ? '127.0.0.1' : config.tvIp.split(':')[0];
    const r = await adb(['pair', `${host}:${port}`, code], 20000);
    const out = (r.out + r.err).trim();
    if (!/Successfully paired/i.test(out)) return { paired: false, message: out };
    await sleep(1500);
    return { paired: true, ...(await connectTv()) };
  },
  'POST /api/key': async (b) => {
    if (!shellProc && !(await isConnected())) throw new Error(NOT_LINKED);
    const code = KEYS[b.key] ?? Number(b.code);
    if (!Number.isFinite(code)) throw new Error('Tecla desconocida');
    fire(b.long ? `input keyevent --longpress ${code}` : `input keyevent ${code}`);
    return { ok: true };
  },
  'POST /api/text': async (b) => {
    const text = String(b.text || '');
    if (b.clear) fire(`input keyevent 123 ${'67 '.repeat(60)}`);
    if (text) fire(shellText(text));
    if (b.enter) fire(`input keyevent ${KEYS.enter}`);
    return { ok: true };
  },
  'POST /api/clear': async () => { fire(`input keyevent 123 ${'67 '.repeat(60)}`); return { ok: true }; },
  'GET /api/apps': async () => {
    const apps = await listApps();
    // Lo que ya está guardado viene incluido para que la lista salga con nombres e íconos al instante.
    const known = {};
    for (const p of apps) { const m = readMeta(p); if (m) known[p] = { label: m.label, kind: m.kind, bg: m.bg, icon: m.ext ? `/api/icon?pkg=${p}&v=${encodeURIComponent(m.apk.length + m.apk.slice(-12))}` : null }; }
    return { apps, known, tizentube: await tizentubePackage() };
  },
  'GET /api/live': async () => allLive(),
  'GET /api/appinfo': async (_b, url) => {
    const pkg = url.searchParams.get('pkg') || '';
    await requireTv();
    const m = await getAppInfo(pkg);
    return { pkg, label: m.label, kind: m.kind, bg: m.bg, icon: m.ext ? `/api/icon?pkg=${pkg}&v=${encodeURIComponent(m.apk.length + m.apk.slice(-12))}` : null };
  },
  'POST /api/launch': async (b) => { await requireTv(); await launch(b.pkg); return { ok: true }; },
  'POST /api/tizentube': async () => {
    const pkg = await tizentubePackage();
    if (!pkg) throw new Error('No encontré TizenTube instalado en la TV.');
    await launch(pkg); return { ok: true, pkg };
  },
  'POST /api/search': async (b) => searchTizenTube(String(b.query || '')),
  'POST /api/kick': async (b) => {
    const slug = String(b.slug || '').replace(/[^\w-]/g, '');
    return { ok: true, ...(await openKick(slug)) };
  },
  'POST /api/settings': async () => { await sh('am start -a android.settings.SETTINGS'); return { ok: true }; },
  'POST /api/close': async () => ({ closed: await closeForeground() }),
  // Reinicia el servidor: el loop de boot.sh lo vuelve a levantar con la versión nueva.
  'POST /api/restart': async () => { setTimeout(() => process.exit(0), 300); return { ok: true }; },
  'POST /api/config': async (b) => {
    for (const k of ['tizentubePackage', 'searchMode', 'youtubeChannels', 'kickChannels', 'kickClientId', 'kickClientSecret']) if (k in b) config[k] = typeof b[k] === 'string' ? b[k].trim() : b[k];
    if ('kickClientId' in b || 'kickClientSecret' in b) { kickToken = null; [...liveCache.keys()].filter((k) => k.startsWith('kick:')).forEach((k) => liveCache.delete(k)); }
    cachedTizenTube = null; saveConfig(); return { ok: true };
  },
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/api/icon') {
    const pkg = url.searchParams.get('pkg') || '';
    const m = /^[\w.]+$/.test(pkg) && readMeta(pkg);
    const file = m && m.ext && path.join(ICON_DIR, `${pkg}.${m.ext}`);
    if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const type = { jpg: 'image/jpeg', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp' }[m.ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
    return fs.createReadStream(file).pipe(res);
  }
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try { send(res, 200, await handler(req.method === 'POST' ? await body(req) : {}, url)); }
    catch (e) { send(res, 500, { error: e.message }); }
    return;
  }
  let file = path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
  if (!file.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('No encontrado'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, '0.0.0.0', async () => {
  console.log(`\n  Control remoto listo${ON_TV ? ' (corriendo dentro de la TV)' : ''}.`);
  console.log(`  ADB: ${ADB}`);
  if (config.tvIp) {
    const r = await connectTv();
    console.log(`  TV ${serial()}: ${r.connected ? 'conectada' : r.message}`);
    if (ON_TV) console.log('  Si en la TV aparece "¿Permitir depuración?", marcá "Permitir siempre" y aceptá.');
  } else console.log('  Configurá la IP de la TV en la pestaña Ajustes.');
  console.log('\n  Abrí en tu celular (misma WiFi):');
  for (const ip of await lanIps()) console.log(`    http://${ip}:${PORT}`);
  // Reintento: si la conexión con la TV se cae, se vuelve a conectar sola.
  setInterval(async () => { if (config.tvIp && !(await isConnected())) await connectTv(); }, 30000);
});
