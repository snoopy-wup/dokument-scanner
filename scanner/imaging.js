// Bildverarbeitung für den Dokument-Scanner:
// Foto laden, Dokumentränder erkennen, perspektivisch entzerren, aufhellen, drehen.

export const MAX_PHOTO_PIXELS = 10_000_000; // iOS-Canvas-Grenze ~16,7 MP, Speicher schonen
const MAX_OUT_LONG = 3300;                  // ~280 dpi bei A4
const MAX_OUT_PIXELS = 9_000_000;

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

// Gibt den Speicher eines Canvas frei (wichtig auf iOS)
export function freeCanvas(c) { if (c) { c.width = 0; c.height = 0; } }

// Verkleinert schrittweise (halbieren), damit feine Schrift nicht "ausfranst".
export function drawScaled(src, srcW, srcH, w, h, target) {
  let cur = src, cw = srcW, ch = srcH;
  const temps = [];
  while (cw / 2 >= w && ch / 2 >= h) {
    const t = makeCanvas(Math.ceil(cw / 2), Math.ceil(ch / 2));
    const tc = t.getContext('2d');
    tc.imageSmoothingQuality = 'high';
    tc.drawImage(cur, 0, 0, t.width, t.height);
    temps.push(t);
    cur = t; cw = t.width; ch = t.height;
  }
  const out = target || makeCanvas(w, h);
  out.width = Math.max(1, Math.round(w));
  out.height = Math.max(1, Math.round(h));
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(cur, 0, 0, out.width, out.height);
  temps.forEach(freeCanvas);
  return out;
}

export async function decodeBlob(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    // erst nach dem Zeichnen freigeben wäre sauberer, decode() hält das Bild aber bereits
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

// Foto laden (EXIF-Drehung wird vom Browser berücksichtigt) und auf max. 10 MP begrenzen
export async function loadPhoto(blob) {
  const img = await decodeBlob(blob);
  const w = img.naturalWidth, h = img.naturalHeight;
  if (!w || !h) throw new Error('Das Bild konnte nicht gelesen werden.');
  const s = Math.min(1, Math.sqrt(MAX_PHOTO_PIXELS / (w * h)));
  return drawScaled(img, w, h, w * s, h * s);
}

// ---------- Ecken ----------
export function fullCorners(w, h) {
  return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
}

// sortiert 4 Punkte zu: oben links, oben rechts, unten rechts, unten links
export function orderCorners(pts) {
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let tl = 0;
  for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[tl].x + sorted[tl].y) tl = i;
  return [0, 1, 2, 3].map((k) => sorted[(tl + k) % 4]);
}

function quadArea(q) {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const p = q[i], n = q[(i + 1) % 4];
    a += p.x * n.y - n.x * p.y;
  }
  return Math.abs(a) / 2;
}

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < w) { s += src[y * w + xx]; n++; } }
      tmp[y * w + x] = s / n;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < h) { s += tmp[yy * w + x]; n++; } }
      out[y * w + x] = s / n;
    }
  }
  return out;
}

function otsu(g) {
  const hist = new Float64Array(256);
  for (let i = 0; i < g.length; i++) hist[Math.min(255, Math.max(0, g[i] | 0))]++;
  const total = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; t = i; }
  }
  return t;
}

// Sucht das Blatt (größte helle Fläche) und liefert seine 4 Ecken in Foto-Pixeln – oder null.
export function detectCorners(photo) {
  const S = 360;
  const sc = Math.min(1, S / Math.max(photo.width, photo.height));
  const small = drawScaled(photo, photo.width, photo.height, photo.width * sc, photo.height * sc);
  const w = small.width, h = small.height;
  const d = small.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  freeCanvas(small);
  let g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  g = boxBlur(g, w, h, 2);
  const t = otsu(g);

  // größte zusammenhängende helle Fläche
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let bestLabel = 0, bestArea = 0, label = 0;
  for (let i = 0; i < w * h; i++) {
    if (labels[i] || g[i] <= t) continue;
    label++;
    let sp = 0, area = 0;
    stack[sp++] = i; labels[i] = label;
    while (sp) {
      const p = stack[--sp];
      area++;
      const x = p % w, y = (p / w) | 0;
      if (x > 0 && !labels[p - 1] && g[p - 1] > t) { labels[p - 1] = label; stack[sp++] = p - 1; }
      if (x < w - 1 && !labels[p + 1] && g[p + 1] > t) { labels[p + 1] = label; stack[sp++] = p + 1; }
      if (y > 0 && !labels[p - w] && g[p - w] > t) { labels[p - w] = label; stack[sp++] = p - w; }
      if (y < h - 1 && !labels[p + w] && g[p + w] > t) { labels[p + w] = label; stack[sp++] = p + w; }
    }
    if (area > bestArea) { bestArea = area; bestLabel = label; }
  }
  if (!bestLabel || bestArea < 0.08 * w * h || bestArea > 0.97 * w * h) return null;

  // Umriss: je Zeile linkester und rechtester Punkt
  const pts = [];
  for (let y = 0; y < h; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < w; x++) if (labels[y * w + x] === bestLabel) { if (l < 0) l = x; r = x; }
    if (l >= 0) { pts.push({ x: l, y }, { x: r + 1, y }); }
  }

  // Viereck mit größter Fläche über mehrere Drehwinkel suchen (erfasst schräg liegende Blätter)
  let bestQ = null, bestA = 0;
  for (let deg = 0; deg < 90; deg += 3) {
    const a = deg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
    let mnS = Infinity, mxS = -Infinity, mnD = Infinity, mxD = -Infinity;
    let pmnS, pmxS, pmnD, pmxD;
    for (const p of pts) {
      const u = p.x * ca + p.y * sa, v = -p.x * sa + p.y * ca;
      const s = u + v, df = u - v;
      if (s < mnS) { mnS = s; pmnS = p; }
      if (s > mxS) { mxS = s; pmxS = p; }
      if (df < mnD) { mnD = df; pmnD = p; }
      if (df > mxD) { mxD = df; pmxD = p; }
    }
    const q = [pmnS, pmxD, pmxS, pmnD];
    const area = quadArea(q);
    if (area > bestA) { bestA = area; bestQ = q; }
  }
  if (!bestQ || bestA < 0.6 * bestArea) return null;
  return orderCorners(bestQ.map((p) => ({
    x: Math.min(photo.width, Math.max(0, p.x / sc)),
    y: Math.min(photo.height, Math.max(0, p.y / sc)),
  })));
}

// ---------- Entzerren ----------
// Abbildung Einheitsquadrat → Viereck (Heckbert)
function squareToQuad(q) {
  const [p0, p1, p2, p3] = q;
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, dy3 = p0.y - p1.y + p2.y - p3.y;
  const den = dx1 * dy2 - dx2 * dy1;
  let g = 0, h = 0;
  if (Math.abs(den) > 1e-9) {
    g = (dx3 * dy2 - dx2 * dy3) / den;
    h = (dx1 * dy3 - dx3 * dy1) / den;
  }
  return {
    a: p1.x - p0.x + g * p1.x, b: p3.x - p0.x + h * p3.x, c: p0.x,
    d: p1.y - p0.y + g * p1.y, e: p3.y - p0.y + h * p3.y, f: p0.y, g, h,
  };
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function warp(photo, corners) {
  const [tl, tr, br, bl] = corners;
  let W = Math.max(dist(tl, tr), dist(bl, br));
  let H = Math.max(dist(tl, bl), dist(tr, br));
  let s = Math.min(1, MAX_OUT_LONG / Math.max(W, H), Math.sqrt(MAX_OUT_PIXELS / (W * H)));
  W = Math.max(16, Math.round(W * s));
  H = Math.max(16, Math.round(H * s));

  const sw = photo.width, sh = photo.height;
  const sd = photo.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  const out = makeCanvas(W, H);
  const octx = out.getContext('2d', { willReadFrequently: true });
  const img = octx.createImageData(W, H);
  const od = img.data;
  const m = squareToQuad(corners);
  const maxX = sw - 1.001, maxY = sh - 1.001;
  let o = 0;
  for (let y = 0; y < H; y++) {
    const v = (y + 0.5) / H;
    for (let x = 0; x < W; x++) {
      const u = (x + 0.5) / W;
      const den = m.g * u + m.h * v + 1;
      let sx = (m.a * u + m.b * v + m.c) / den - 0.5;
      let sy = (m.d * u + m.e * v + m.f) / den - 0.5;
      if (sx < 0) sx = 0; else if (sx > maxX) sx = maxX;
      if (sy < 0) sy = 0; else if (sy > maxY) sy = maxY;
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      od[o] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
      od[o + 1] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
      od[o + 2] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
      od[o + 3] = 255;
      o += 4;
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

// ---------- Aufhellen ("Dokument") ----------
// Schätzt die Papierhelligkeit (inkl. Schatten/Farbstich) und teilt sie heraus:
// Hintergrund wird weiß, Schrift bleibt dunkel, Stempel/Unterschriften behalten ihre Farbe.
export function enhanceDocument(c) {
  const W = c.width, H = c.height;
  const sw = Math.max(8, Math.round(W / 24)), sh = Math.max(8, Math.round(H / 24));
  const small = drawScaled(c, W, H, sw, sh);
  const sctx = small.getContext('2d', { willReadFrequently: true });
  const simg = sctx.getImageData(0, 0, sw, sh);
  let a = simg.data, b = new Uint8ClampedArray(a.length);
  // 3× Maximum-Filter: entfernt Schrift aus der Hintergrundschätzung
  for (let it = 0; it < 3; it++) {
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const i = (y * sw + x) * 4;
        let r = 0, g = 0, bl = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= sh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= sw) continue;
            const j = (yy * sw + xx) * 4;
            if (a[j] > r) r = a[j];
            if (a[j + 1] > g) g = a[j + 1];
            if (a[j + 2] > bl) bl = a[j + 2];
          }
        }
        b[i] = r; b[i + 1] = g; b[i + 2] = bl; b[i + 3] = 255;
      }
    }
    [a, b] = [b, a];
  }
  // Untergrenze, damit große dunkle Flächen (Fotos) nicht ausbleichen
  const lum = [];
  for (let i = 0; i < a.length; i += 4) lum.push(0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2]);
  lum.sort((x, y) => x - y);
  const paper = lum[Math.floor(lum.length * 0.9)] || 255;
  const floor = paper * 0.6;
  for (let i = 0; i < a.length; i += 4) {
    for (let k = 0; k < 3; k++) if (a[i + k] < floor) a[i + k] = floor;
  }
  simg.data.set(a);
  sctx.putImageData(simg, 0, 0);

  const bgC = makeCanvas(W, H);
  const bctx = bgC.getContext('2d', { willReadFrequently: true });
  bctx.imageSmoothingEnabled = true;
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(small, 0, 0, W, H);
  freeCanvas(small);
  const bg = bctx.getImageData(0, 0, W, H).data;
  freeCanvas(bgC);

  const ctx = c.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const LO = 28, HI = 232, K = 255 / (HI - LO);
  for (let i = 0; i < d.length; i += 4) {
    for (let k = 0; k < 3; k++) {
      const v = (d[i + k] * 255) / (bg[i + k] || 1);
      d[i + k] = (v - LO) * K;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export function rotate(c, deg) {
  deg = ((deg % 360) + 360) % 360;
  if (!deg) return c;
  const swap = deg === 90 || deg === 270;
  const out = makeCanvas(swap ? c.height : c.width, swap ? c.width : c.height);
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(c, -c.width / 2, -c.height / 2);
  freeCanvas(c);
  return out;
}

export function canvasToBlob(c, type = 'image/jpeg', q = 0.92) {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('Bild-Kodierung fehlgeschlagen'))), type, q));
}

// Komplette Seite erzeugen: entzerren → (aufhellen) → drehen → JPEG + Vorschaubild
export async function processPage(photo, corners, rotation, filter) {
  let c = warp(photo, corners);
  if (filter === 'doc') enhanceDocument(c);
  c = rotate(c, rotation);
  const blob = await canvasToBlob(c, 'image/jpeg', 0.92);
  const tScale = Math.min(1, 320 / Math.max(c.width, c.height));
  const t = drawScaled(c, c.width, c.height, c.width * tScale, c.height * tScale);
  const thumb = await canvasToBlob(t, 'image/jpeg', 0.8);
  const res = { blob, thumb, w: c.width, h: c.height };
  freeCanvas(t);
  freeCanvas(c);
  return res;
}
