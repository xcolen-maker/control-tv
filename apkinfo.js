// Lee el nombre, el banner y el ícono de una app directo de sus APK (sin dependencias).
// Es lo mismo que usa el inicio de la TV: application@label, application@banner y application@icon.
const fs = require('fs');
const zlib = require('zlib');

// ---------- ZIP (lectura por posición, sin cargar el APK entero) ----------
function openZip(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const read = (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b; };
  const tailLen = Math.min(size, 65557);
  const tail = read(size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) { fs.closeSync(fd); throw new Error('APK inválido'); }
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOff = tail.readUInt32LE(eocd + 16);
  const cd = read(cdOff, cdSize);
  const entries = new Map();
  for (let p = 0, n = 0; n < count && p < cd.length; n++) {
    const method = cd.readUInt16LE(p + 10);
    const csize = cd.readUInt32LE(p + 20);
    const nlen = cd.readUInt16LE(p + 28), xlen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
    const off = cd.readUInt32LE(p + 42);
    entries.set(cd.toString('utf8', p + 46, p + 46 + nlen), { method, csize, off });
    p += 46 + nlen + xlen + clen;
  }
  return {
    has: (name) => entries.has(name),
    get(name) {
      const e = entries.get(name);
      if (!e) return null;
      const lh = read(e.off, 30);
      const start = e.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const data = read(start, e.csize);
      return e.method === 8 ? zlib.inflateRawSync(data) : data;
    },
    close: () => fs.closeSync(fd),
  };
}

// ---------- Pool de strings (UTF-8 o UTF-16) ----------
function parseStringPool(buf, off) {
  const count = buf.readUInt32LE(off + 8);
  const flags = buf.readUInt32LE(off + 16);
  const strStart = off + buf.readUInt32LE(off + 20);
  const utf8 = (flags & 0x100) !== 0;
  const hdr = buf.readUInt16LE(off + 2);
  const cache = new Array(count);
  const get = (i) => {
    if (i < 0 || i >= count) return null;
    if (cache[i] !== undefined) return cache[i];
    let p = strStart + buf.readUInt32LE(off + hdr + i * 4);
    let s;
    if (utf8) {
      p += (buf[p] & 0x80) ? 2 : 1;
      let len = buf[p]; p++;
      if (len & 0x80) { len = ((len & 0x7f) << 8) | buf[p]; p++; }
      s = buf.toString('utf8', p, p + len);
    } else {
      let len = buf.readUInt16LE(p); p += 2;
      if (len & 0x8000) { len = ((len & 0x7fff) << 16) | buf.readUInt16LE(p); p += 2; }
      s = buf.toString('utf16le', p, p + len * 2);
    }
    return (cache[i] = s);
  };
  return { get };
}

// ---------- XML binario de Android (AndroidManifest, drawables .xml) ----------
// Devuelve elementos [{ name, attrs: { <resId del atributo>: { type, data, str } } }]
function parseAxml(buf) {
  let pool = null, resMap = [];
  const out = [];
  let p = buf.readUInt16LE(2);
  while (p + 8 <= buf.length) {
    const type = buf.readUInt16LE(p), hsize = buf.readUInt16LE(p + 2), size = buf.readUInt32LE(p + 4);
    if (size < 8) break;
    if (type === 0x0001) pool = parseStringPool(buf, p);
    else if (type === 0x0180) { resMap = []; for (let i = p + 8; i < p + size; i += 4) resMap.push(buf.readUInt32LE(i)); }
    else if (type === 0x0102 && pool) {
      const ext = p + hsize;
      const name = pool.get(buf.readInt32LE(ext + 4));
      const attrStart = buf.readUInt16LE(ext + 8), attrSize = buf.readUInt16LE(ext + 10), attrCount = buf.readUInt16LE(ext + 12);
      const attrs = {};
      for (let i = 0; i < attrCount; i++) {
        const a = ext + attrStart + i * attrSize;
        const nameIdx = buf.readInt32LE(a + 4);
        const rawIdx = buf.readInt32LE(a + 8);
        const vtype = buf[a + 15];
        const data = buf.readUInt32LE(a + 16);
        const key = resMap[nameIdx] || pool.get(nameIdx);
        attrs[key] = { type: vtype, data, str: rawIdx >= 0 ? pool.get(rawIdx) : null };
      }
      out.push({ name, attrs });
    }
    p += size;
  }
  return out;
}

// ---------- resources.arsc ----------
// Devuelve: lookup(resId) → [{ density, type, data, str }]
function parseArsc(buf) {
  const globalPool = parseStringPool(buf, buf.readUInt16LE(2));
  const table = new Map(); // resId → valores por configuración
  let p = buf.readUInt16LE(2);
  p += buf.readUInt32LE(p + 4); // saltar pool global
  while (p + 8 <= buf.length) {
    const type = buf.readUInt16LE(p), size = buf.readUInt32LE(p + 4);
    if (size < 8) break;
    if (type === 0x0200) parsePackage(buf, p, size, globalPool, table);
    p += size;
  }
  return { lookup: (id) => table.get(id) || [] };
}
function parsePackage(buf, start, size, globalPool, table) {
  const pkgId = buf.readUInt32LE(start + 8);
  const hsize = buf.readUInt16LE(start + 2);
  let p = start + hsize;
  const end = start + size;
  while (p + 8 <= end) {
    const type = buf.readUInt16LE(p), chs = buf.readUInt16LE(p + 2), size2 = buf.readUInt32LE(p + 4);
    if (size2 < 8) break;
    if (type === 0x0201) { // ResTable_type
      const typeId = buf[p + 8];
      const flags = buf[p + 9];
      const entryCount = buf.readUInt32LE(p + 12);
      const entriesStart = p + buf.readUInt32LE(p + 16);
      const cfg = p + 20;
      const density = buf.readUInt16LE(cfg + 14);
      const sparse = (flags & 0x01) !== 0;
      for (let i = 0; i < entryCount; i++) {
        let idx, eoff;
        if (sparse) { idx = buf.readUInt16LE(p + chs + i * 4); eoff = buf.readUInt16LE(p + chs + i * 4 + 2) * 4; }
        else { idx = i; eoff = buf.readUInt32LE(p + chs + i * 4); if (eoff === 0xffffffff) continue; }
        const e = entriesStart + eoff;
        if (e + 8 > end) continue;
        const esize = buf.readUInt16LE(e), eflags = buf.readUInt16LE(e + 2);
        if (eflags & 0x0001) continue; // complejo (estilos)
        const v = e + esize;
        const vtype = buf[v + 3], data = buf.readUInt32LE(v + 4);
        const id = ((pkgId & 0xff) << 24) | (typeId << 16) | idx;
        const list = table.get(id >>> 0) || [];
        list.push({ density, type: vtype, data, str: vtype === 0x03 ? globalPool.get(data) : null });
        table.set(id >>> 0, list);
      }
    }
    p += size2;
  }
}

// ---------- Resolver label / banner / icon ----------
const ATTR = { label: 0x01010001, icon: 0x01010002, banner: 0x0101031f, drawable: 0x01010199, src: 0x01010119 };
const V = {
  vpW: 0x01010402, vpH: 0x01010403, fill: 0x01010404, path: 0x01010405, stroke: 0x01010406, strokeW: 0x01010407,
  cap: 0x0101040b, join: 0x0101040c, fillA: 0x010104cc, strokeA: 0x010104cb, fillType: 0x0101051e,
  pivotX: 0x010101b5, pivotY: 0x010101b6, rotation: 0x01010326, scaleX: 0x01010324, scaleY: 0x01010325, tx: 0x01010320, ty: 0x01010321,
};
const f32 = (u) => { const b = Buffer.alloc(4); b.writeUInt32LE(u >>> 0); return b.readFloatLE(0); };
const SYS_COLORS = { 0x0106000b: 0xffffffff, 0x0106000c: 0xff000000, 0x0106000d: 0x00000000 };
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

// VectorDrawable de Android → SVG (paths, colores, trazos y grupos básicos)
function vectorToSvg(els, color) {
  const root = els[0];
  const num = (a, d) => (a ? (a.type === 0x04 ? f32(a.data) : a.type === 0x10 ? a.data | 0 : d) : d);
  const vw = num(root.attrs[V.vpW], 24), vh = num(root.attrs[V.vpH], 24);
  const paint = (a) => {
    const c = color(a);
    if (c == null) return null;
    return { hex: `#${((c >>> 0) & 0xffffff).toString(16).padStart(6, '0')}`, alpha: ((c >>> 24) & 0xff) / 255 };
  };
  let body = '';
  for (const el of els.slice(1)) {
    if (el.name === 'group') {
      const a = el.attrs;
      const px = num(a[V.pivotX], 0), py = num(a[V.pivotY], 0);
      const t = `translate(${num(a[V.tx], 0) + px} ${num(a[V.ty], 0) + py}) rotate(${num(a[V.rotation], 0)}) scale(${num(a[V.scaleX], 1)} ${num(a[V.scaleY], 1)}) translate(${-px} ${-py})`;
      body += `<g transform="${t}">`;
    } else if (el.name === 'path' && el.attrs[V.path]) {
      const a = el.attrs;
      const fill = paint(a[V.fill]), stroke = paint(a[V.stroke]);
      let s = `<path d="${esc(a[V.path].str || '')}"`;
      s += fill && fill.alpha > 0 ? ` fill="${fill.hex}" fill-opacity="${(fill.alpha * num(a[V.fillA], 1)).toFixed(3)}"` : ' fill="none"';
      if (a[V.fillType] && a[V.fillType].data === 1) s += ' fill-rule="evenodd"';
      if (stroke && stroke.alpha > 0) {
        s += ` stroke="${stroke.hex}" stroke-opacity="${(stroke.alpha * num(a[V.strokeA], 1)).toFixed(3)}" stroke-width="${num(a[V.strokeW], 0)}"`;
        s += ` stroke-linecap="${['butt', 'round', 'square'][a[V.cap] ? a[V.cap].data : 0] || 'butt'}"`;
        s += ` stroke-linejoin="${['miter', 'round', 'bevel'][a[V.join] ? a[V.join].data : 0] || 'miter'}"`;
      }
      body += s + '/>';
    }
  }
  // Cerrar grupos abiertos (el parser no guarda los cierres; se cierran al final)
  body += '</g>'.repeat(els.filter((e) => e.name === 'group').length);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vw} ${vh}">${body}</svg>`);
}
// Algunas apps (p. ej. TizenTube) guardan los recursos sin extensión: se reconoce por el contenido.
function sniff(b) {
  if (!b || b.length < 12) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return 'png';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b.readUInt16LE(0) === 0x0003 && b.readUInt16LE(2) === 0x0008) return 'xml';
  return null;
}

function appInfo(apkFiles) {
  const zips = apkFiles.map((f) => { try { return openZip(f); } catch { return null; } }).filter(Boolean);
  try {
    const base = zips.find((z) => z.has('AndroidManifest.xml') && z.has('resources.arsc')) || zips[0];
    const manifest = parseAxml(base.get('AndroidManifest.xml'));
    const tables = zips.filter((z) => z.has('resources.arsc')).map((z) => ({ z, t: parseArsc(z.get('resources.arsc')) }));
    const app = manifest.find((el) => el.name === 'application') || { attrs: {} };
    const act = manifest.find((el) => (el.name === 'activity' || el.name === 'activity-alias') && (el.attrs[ATTR.banner] || el.attrs[ATTR.icon]));

    const values = (id) => tables.flatMap(({ z, t }) => t.lookup(id).map((v) => ({ ...v, z })));
    const resolveString = (attr) => {
      if (!attr) return null;
      if (attr.type === 0x03) return attr.str;
      if (attr.type !== 0x01) return null;
      const v = values(attr.data).find((x) => x.type === 0x03 && x.density === 0) || values(attr.data).find((x) => x.type === 0x03);
      return v ? v.str : null;
    };
    // Busca la imagen de mayor densidad; si es un .xml (ícono adaptable) entra a buscar la capa de adelante.
    const resolveImage = (id, depth = 0) => {
      if (!id || depth > 4) return null;
      const dens = (v) => (v.density === 0xffff || v.density === 0xfffe ? -1 : v.density);
      const all = values(id);
      const cands = all.filter((v) => v.type === 0x03 && v.str).sort((a, b) => dens(b) - dens(a));
      // Alias (@mipmap/x → @drawable/y): seguir la referencia
      if (!cands.length) { const alias = all.find((v) => v.type === 0x01); if (alias) return resolveImage(alias.data, depth + 1); }
      let xmlData = null;
      for (const c of cands) {
        const data = c.z.get(c.str);
        const kind = sniff(data);
        if (kind === 'xml') { if (!xmlData) xmlData = data; continue; }
        if (kind) return { data, ext: kind };
      }
      if (xmlData) {
        const els = parseAxml(xmlData);
        if (els[0] && els[0].name === 'vector') {
          const color = (a) => {
            if (!a) return null;
            if (a.type >= 0x1c && a.type <= 0x1f) return a.data;
            if (a.type === 0x01) {
              if (a.data in SYS_COLORS) return SYS_COLORS[a.data];
              const c = values(a.data).find((v) => v.type >= 0x1c && v.type <= 0x1f);
              return c ? c.data : null;
            }
            return null;
          };
          return { data: vectorToSvg(els, color), ext: 'svg' };
        }
        const pick = (tag) => els.find((el) => el.name === tag);
        const order = [pick('foreground'), pick('bitmap'), pick('item'), pick('background'), ...els];
        let bg = null;
        const bgEl = pick('background');
        if (bgEl && bgEl.attrs[ATTR.drawable]) {
          const a = bgEl.attrs[ATTR.drawable];
          if (a.type >= 0x1c && a.type <= 0x1f) bg = a.data;
          else if (a.type === 0x01) { const c = values(a.data).find((v) => v.type >= 0x1c && v.type <= 0x1f); if (c) bg = c.data; }
        }
        for (const el of order) {
          if (!el) continue;
          for (const key of [ATTR.drawable, ATTR.src]) {
            const a = el.attrs[key];
            if (a && a.type === 0x01) { const r = resolveImage(a.data, depth + 1); if (r) return { ...r, bg: r.bg ?? bg }; }
          }
        }
      }
      return null;
    };
    const ref = (attr) => (attr && attr.type === 0x01 ? attr.data : null);
    const banner = resolveImage(ref(app.attrs[ATTR.banner]) || ref(act && act.attrs[ATTR.banner]));
    const icon = resolveImage(ref(app.attrs[ATTR.icon]) || ref(act && act.attrs[ATTR.icon]));
    return { label: resolveString(app.attrs[ATTR.label]), banner, icon };
  } finally { zips.forEach((z) => z.close()); }
}

const argbToCss = (n) => (n == null ? null : `#${((n >>> 0) & 0xffffff).toString(16).padStart(6, '0')}`);
module.exports = { appInfo, argbToCss };
