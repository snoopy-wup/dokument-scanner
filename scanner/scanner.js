import { folders, foldersSupported, ensureWritable, writeIntoDir } from '../folders.js';
import { loadPhoto, detectCorners, fullCorners, orderCorners, processPage, drawScaled, freeCanvas } from './imaging.js';
import { compressPages, Cancelled } from './compress.js';
import * as store from './store.js';
import { prepareOcr, recognizeCanvas } from '../ocr.js';
import { decodeBlob } from './imaging.js';

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const camInput = $('cam'), pickInput = $('pick');
const pagesWrap = $('pages-wrap'), pagesEl = $('pages'), pagesTitle = $('pages-title'), scanStatus = $('scan-status');
const nameInput = $('name'), maxMbInput = $('maxmb'), presets = $('presets');
const goBtn = $('go'), cancelBtn = $('cancel');
const progWrap = $('progress-wrap'), prog = $('progress'), statusEl = $('status');
const resultBox = $('result'), resultTitle = $('result-title'), resultText = $('result-text');
const downloadLink = $('download'), shareBtn = $('share'), shareHint = $('share-hint'), saveBtn = $('save'), saveInfo = $('save-info');
const optPreview = $('opt-preview'), previewWrap = $('preview-wrap'), previewEl = $('preview'), previewInfo = $('preview-info');
const saveArea = $('save-area'), targetSel = $('target'), makeDefaultBtn = $('make-default');
const defaultRow = $('default-folder-row'), defaultFolderName = $('default-folder-name');
const pickDefaultBtn = $('pick-default'), clearDefaultBtn = $('clear-default');

// ---------- Zustand ----------
/** @type {{id:string, corners:{x:number,y:number}[], rotation:number, filter:string, w:number, h:number,
 *          photo:Blob, blob:Blob, thumb:Blob, thumbUrl:string}[]} */
let pages = [];
let busy = false;       // Seiten werden gerade verarbeitet
let compressing = false;
let cancelled = false;
let resultUrl = null, resultFile = null, previewUrls = [];
let handedOver = false; // Ergebnis wurde gespeichert/geteilt/heruntergeladen

// ---------- Hilfen ----------
const fmtMB = (bytes) => (bytes / 1048576).toLocaleString('de-DE', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) + ' MB';
const parseMB = (v) => parseFloat(String(v).replace(',', '.'));
const colorMode = () => document.querySelector('input[name="color"]:checked').value;
const filterMode = () => document.querySelector('input[name="filter"]:checked').value;
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;

function defaultName() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `Scan_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}
function cleanName() {
  const n = nameInput.value.trim().replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '-').trim();
  return n || defaultName();
}
function setStatus(text, pct) {
  statusEl.textContent = text;
  if (pct != null) prog.value = Math.max(0, Math.min(100, pct));
}
function setScanStatus(text) {
  scanStatus.hidden = !text;
  scanStatus.textContent = text || '';
}

// ---------- Speichern auf dem Gerät ----------
async function saveMeta() {
  try {
    await store.set('kv', 'pages', pages.map(({ id, corners, rotation, filter, w, h, ocr }) => ({ id, corners, rotation, filter, w, h, ocr: ocr || null })));
  } catch (e) { console.warn('Seiten konnten nicht gesichert werden', e); }
}
async function savePageBlobs(p, withPhoto) {
  try {
    if (withPhoto) await store.set('blobs', p.id + ':photo', p.photo);
    await store.set('blobs', p.id + ':blob', p.blob);
    await store.set('blobs', p.id + ':thumb', p.thumb);
  } catch (e) { console.warn('Seite konnte nicht gesichert werden', e); }
}
async function deletePageBlobs(id) {
  for (const k of ['photo', 'blob', 'thumb']) await store.set('blobs', `${id}:${k}`, null).catch(() => {});
}
async function loadPages() {
  try {
    const meta = (await store.get('kv', 'pages')) || [];
    for (const m of meta) {
      const [photo, blob, thumb] = await Promise.all(['photo', 'blob', 'thumb'].map((k) => store.get('blobs', `${m.id}:${k}`)));
      if (!photo || !blob || !thumb) continue;
      pages.push({ ...m, photo, blob, thumb, thumbUrl: URL.createObjectURL(thumb) });
    }
    const name = await store.get('kv', 'name');
    nameInput.value = (pages.length && name) || defaultName();
  } catch (e) {
    console.warn('Gespeicherte Seiten konnten nicht geladen werden', e);
    nameInput.value = defaultName();
  }
  renderPages();
}

// ---------- Seitenliste ----------
function renderPages() {
  pagesEl.innerHTML = '';
  pages.forEach((p, i) => {
    const item = document.createElement('div');
    item.className = 'page';
    item.innerHTML = `
      <button type="button" class="page-img" data-act="edit" aria-label="Seite ${i + 1} bearbeiten">
        <img alt=""><span class="page-num">${i + 1}</span>
      </button>
      <div class="page-actions">
        <button type="button" data-act="left" title="Nach vorne" ${i === 0 ? 'disabled' : ''}>◀</button>
        <button type="button" data-act="rot" title="Drehen">⟳</button>
        <button type="button" data-act="del" title="Löschen">✕</button>
        <button type="button" data-act="right" title="Nach hinten" ${i === pages.length - 1 ? 'disabled' : ''}>▶</button>
      </div>`;
    item.querySelector('img').src = p.thumbUrl;
    item.dataset.index = i;
    pagesEl.append(item);
  });
  pagesWrap.hidden = pages.length === 0;
  pagesTitle.textContent = pages.length === 1 ? '1 Seite' : `${pages.length} Seiten`;
  updateButtons();
}

function updateButtons() {
  goBtn.disabled = busy || compressing || pages.length === 0;
  camInput.disabled = pickInput.disabled = busy || compressing;
  for (const b of pagesEl.querySelectorAll('button')) if (busy || compressing) b.disabled = true;
}

function invalidateResult() {
  resultBox.hidden = true;
  handedOver = false;
}

pagesEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn || busy || compressing) return;
  const i = +btn.closest('.page').dataset.index;
  const p = pages[i];
  const act = btn.dataset.act;
  if (act === 'edit') return openEditor(p);
  if (act === 'left' || act === 'right') {
    const j = act === 'left' ? i - 1 : i + 1;
    [pages[i], pages[j]] = [pages[j], pages[i]];
    invalidateResult();
    renderPages();
    saveMeta();
  } else if (act === 'del') {
    if (!confirm(`Seite ${i + 1} löschen?`)) return;
    pages.splice(i, 1);
    URL.revokeObjectURL(p.thumbUrl);
    invalidateResult();
    renderPages();
    await saveMeta();
    deletePageBlobs(p.id);
  } else if (act === 'rot') {
    await withBusy(async () => {
      setScanStatus('Drehe Seite …');
      p.rotation = (p.rotation + 90) % 360;
      await reprocess(p);
    });
  }
});

$('clear-pages').addEventListener('click', async () => {
  if (!pages.length || busy || compressing) return;
  if (!confirm('Alle Seiten löschen?')) return;
  await clearAll();
});

async function clearAll() {
  pages.forEach((p) => URL.revokeObjectURL(p.thumbUrl));
  pages = [];
  invalidateResult();
  renderPages();
  nameInput.value = defaultName();
  try { await store.clear('blobs'); await store.clear('kv'); } catch (e) { console.warn(e); }
}

async function withBusy(fn) {
  busy = true;
  updateButtons();
  try { await fn(); }
  catch (e) { console.error(e); alert('Fehler bei der Bildverarbeitung: ' + (e && e.message ? e.message : e)); }
  finally {
    busy = false;
    setScanStatus('');
    renderPages();
  }
}

// Seite aus dem Originalfoto neu berechnen (nach Drehen / Ecken ändern / Filterwechsel)
async function reprocess(p, photo) {
  const own = !photo;
  if (own) photo = await loadPhoto(p.photo);
  try {
    const corners = p.corners.map((c) => ({ x: c.x * photo.width, y: c.y * photo.height }));
    const r = await processPage(photo, corners, p.rotation, filterMode());
    Object.assign(p, { blob: r.blob, thumb: r.thumb, w: r.w, h: r.h, filter: filterMode(), ocr: null });
    if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    p.thumbUrl = URL.createObjectURL(r.thumb);
  } finally {
    if (own) freeCanvas(photo);
  }
  invalidateResult();
  await savePageBlobs(p, false);
  await saveMeta();
}

async function addPage(photoBlob, photo, cornersPx) {
  const p = {
    id: newId(),
    photo: photoBlob,
    rotation: 0,
    corners: cornersPx.map((c) => ({ x: c.x / photo.width, y: c.y / photo.height })),
  };
  const r = await processPage(photo, cornersPx, 0, filterMode());
  Object.assign(p, { blob: r.blob, thumb: r.thumb, w: r.w, h: r.h, filter: filterMode(), thumbUrl: URL.createObjectURL(r.thumb) });
  pages.push(p);
  invalidateResult();
  await savePageBlobs(p, true);
  await saveMeta();
  store.set('kv', 'name', nameInput.value).catch(() => {});
}

// ---------- Bilder aufnehmen / auswählen ----------
camInput.addEventListener('change', () => {
  const f = camInput.files[0];
  camInput.value = '';
  if (f) openEditor(null, f);
});

pickInput.addEventListener('change', async () => {
  const files = [...pickInput.files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));
  pickInput.value = '';
  if (!files.length) return;
  if (files.length === 1) return openEditor(null, files[0]);
  await withBusy(async () => {
    for (let i = 0; i < files.length; i++) {
      setScanStatus(`Verarbeite Bild ${i + 1} von ${files.length} …`);
      await nextFrame();
      const photo = await loadPhoto(files[i]);
      try {
        await addPage(files[i], photo, detectCorners(photo) || fullCorners(photo.width, photo.height));
      } finally { freeCanvas(photo); }
      renderPages();
    }
  });
});

// ---------- Ecken-Editor ----------
const editorEl = $('editor'), stage = $('editor-stage'), edCanvas = $('editor-canvas'), edCtx = edCanvas.getContext('2d');
const loupe = $('loupe'), loupeCtx = loupe.getContext('2d'), edBusy = $('editor-busy');
const edFull = $('ed-full'), edOk = $('ed-ok'), edCancel = $('ed-cancel');
const ed = { page: null, blob: null, photo: null, disp: null, corners: null, auto: null, active: -1, grab: null, s: 1, ox: 0, oy: 0, dpr: 1 };
const HANDLE_R = 13, HIT_R = 44, MARGIN = 26;

async function openEditor(page, blob) {
  if (busy || compressing) return;
  busy = true;
  updateButtons();
  ed.page = page; ed.blob = blob || page.photo;
  editorEl.hidden = false;
  document.body.classList.add('editing');
  edBusy.textContent = 'Lade Foto …';
  edBusy.hidden = false;
  edOk.disabled = edFull.disabled = true;
  await nextFrame();
  try {
    ed.photo = await loadPhoto(ed.blob);
    ed.auto = detectCorners(ed.photo);
    const pw = ed.photo.width, ph = ed.photo.height;
    ed.corners = page
      ? page.corners.map((c) => ({ x: c.x * pw, y: c.y * ph }))
      : (ed.auto || fullCorners(pw, ph));
    layoutEditor();
    edBusy.hidden = true;
    edOk.disabled = edFull.disabled = false;
  } catch (e) {
    console.error(e);
    alert('Das Bild konnte nicht geladen werden: ' + (e && e.message ? e.message : e));
    closeEditor();
  }
}

function closeEditor() {
  editorEl.hidden = true;
  document.body.classList.remove('editing');
  freeCanvas(ed.photo); freeCanvas(ed.disp);
  Object.assign(ed, { page: null, blob: null, photo: null, disp: null, corners: null, auto: null, active: -1 });
  busy = false;
  renderPages();
}

const isFull = () => {
  const f = fullCorners(ed.photo.width, ed.photo.height);
  return ed.corners.every((c, i) => Math.abs(c.x - f[i].x) < 1 && Math.abs(c.y - f[i].y) < 1);
};
function updateFullBtn() {
  edFull.textContent = isFull() && ed.auto ? 'Automatisch' : 'Ganzes Bild';
  edFull.disabled = isFull() && !ed.auto;
}

function layoutEditor() {
  if (!ed.photo) return;
  const r = stage.getBoundingClientRect();
  ed.dpr = window.devicePixelRatio || 1;
  edCanvas.width = Math.round(r.width * ed.dpr);
  edCanvas.height = Math.round(r.height * ed.dpr);
  const pw = ed.photo.width, ph = ed.photo.height;
  ed.s = Math.min((r.width - 2 * MARGIN) / pw, (r.height - 2 * MARGIN) / ph);
  ed.ox = (r.width - pw * ed.s) / 2;
  ed.oy = (r.height - ph * ed.s) / 2;
  freeCanvas(ed.disp);
  ed.disp = drawScaled(ed.photo, pw, ph, pw * ed.s * ed.dpr, ph * ed.s * ed.dpr);
  drawEditor();
}

const toCss = (p) => ({ x: ed.ox + p.x * ed.s, y: ed.oy + p.y * ed.s });

function drawEditor() {
  const c = edCtx, d = ed.dpr;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = '#000';
  c.fillRect(0, 0, edCanvas.width, edCanvas.height);
  c.setTransform(d, 0, 0, d, 0, 0);
  c.drawImage(ed.disp, ed.ox, ed.oy, ed.photo.width * ed.s, ed.photo.height * ed.s);
  const q = ed.corners.map(toCss);
  // außerhalb abdunkeln
  c.beginPath();
  c.rect(0, 0, edCanvas.width / d, edCanvas.height / d);
  c.moveTo(q[0].x, q[0].y);
  for (let i = 1; i < 4; i++) c.lineTo(q[i].x, q[i].y);
  c.closePath();
  c.fillStyle = 'rgba(0,0,0,.5)';
  c.fill('evenodd');
  // Rahmen
  c.beginPath();
  c.moveTo(q[0].x, q[0].y);
  for (let i = 1; i < 4; i++) c.lineTo(q[i].x, q[i].y);
  c.closePath();
  c.lineWidth = 2;
  c.strokeStyle = '#42a5f5';
  c.stroke();
  // Griffe
  q.forEach((p, i) => {
    c.beginPath();
    c.arc(p.x, p.y, i === ed.active ? HANDLE_R + 4 : HANDLE_R, 0, Math.PI * 2);
    c.fillStyle = 'rgba(66,165,245,.25)';
    c.fill();
    c.lineWidth = 3;
    c.strokeStyle = '#fff';
    c.stroke();
  });
}

function drawLoupe(fingerX) {
  const i = ed.active;
  if (i < 0) { loupe.hidden = true; return; }
  const W = loupe.width, cssW = 120, zoom = 2.5;
  const span = cssW / (ed.s * zoom);            // sichtbarer Ausschnitt in Foto-Pixeln
  const p = ed.corners[i];
  const sx0 = p.x - span / 2, sy0 = p.y - span / 2;
  const k = W / span;
  loupeCtx.setTransform(1, 0, 0, 1, 0, 0);
  loupeCtx.fillStyle = '#000';
  loupeCtx.fillRect(0, 0, W, W);
  // Quellbereich auf das Foto beschneiden (Safari zeichnet sonst evtl. nichts)
  const ax = Math.max(0, sx0), ay = Math.max(0, sy0);
  const bx = Math.min(ed.photo.width, sx0 + span), by = Math.min(ed.photo.height, sy0 + span);
  if (bx > ax && by > ay) loupeCtx.drawImage(ed.photo, ax, ay, bx - ax, by - ay, (ax - sx0) * k, (ay - sy0) * k, (bx - ax) * k, (by - ay) * k);
  // Kanten zu den Nachbarecken
  const toL = (q) => ({ x: (q.x - sx0) * k, y: (q.y - sy0) * k });
  const a = toL(ed.corners[(i + 3) % 4]), b = toL(p), c2 = toL(ed.corners[(i + 1) % 4]);
  loupeCtx.beginPath();
  loupeCtx.moveTo(a.x, a.y); loupeCtx.lineTo(b.x, b.y); loupeCtx.lineTo(c2.x, c2.y);
  loupeCtx.lineWidth = 3; loupeCtx.strokeStyle = '#42a5f5'; loupeCtx.stroke();
  // Fadenkreuz
  loupeCtx.beginPath();
  loupeCtx.moveTo(W / 2 - 14, W / 2); loupeCtx.lineTo(W / 2 + 14, W / 2);
  loupeCtx.moveTo(W / 2, W / 2 - 14); loupeCtx.lineTo(W / 2, W / 2 + 14);
  loupeCtx.lineWidth = 2; loupeCtx.strokeStyle = '#fff'; loupeCtx.stroke();
  // Lupe auf die Seite, auf der der Finger nicht ist
  const left = fingerX > stage.clientWidth / 2;
  loupe.style.left = left ? '8px' : '';
  loupe.style.right = left ? '' : '8px';
  loupe.hidden = false;
}

function stagePos(e) {
  const r = edCanvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

edCanvas.addEventListener('pointerdown', (e) => {
  if (!ed.photo || !edBusy.hidden) return;
  const pos = stagePos(e);
  let best = -1, bestD = HIT_R;
  ed.corners.forEach((c, i) => {
    const s = toCss(c);
    const d = Math.hypot(s.x - pos.x, s.y - pos.y);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (best < 0) return;
  e.preventDefault();
  edCanvas.setPointerCapture(e.pointerId);
  ed.active = best;
  const s = toCss(ed.corners[best]);
  ed.grab = { dx: s.x - pos.x, dy: s.y - pos.y };
  drawEditor();
  drawLoupe(pos.x);
});

edCanvas.addEventListener('pointermove', (e) => {
  if (ed.active < 0) return;
  e.preventDefault();
  const pos = stagePos(e);
  const x = (pos.x + ed.grab.dx - ed.ox) / ed.s;
  const y = (pos.y + ed.grab.dy - ed.oy) / ed.s;
  ed.corners[ed.active] = {
    x: Math.min(ed.photo.width, Math.max(0, x)),
    y: Math.min(ed.photo.height, Math.max(0, y)),
  };
  drawEditor();
  drawLoupe(pos.x);
});

function endDrag() {
  if (ed.active < 0) return;
  ed.active = -1;
  loupe.hidden = true;
  drawEditor();
  updateFullBtn();
}
edCanvas.addEventListener('pointerup', endDrag);
edCanvas.addEventListener('pointercancel', endDrag);

edFull.addEventListener('click', () => {
  ed.corners = isFull() && ed.auto ? ed.auto.map((c) => ({ ...c })) : fullCorners(ed.photo.width, ed.photo.height);
  drawEditor();
  updateFullBtn();
});

edCancel.addEventListener('click', closeEditor);

edOk.addEventListener('click', async () => {
  edOk.disabled = edFull.disabled = edCancel.disabled = true;
  edBusy.textContent = 'Verarbeite …';
  edBusy.hidden = false;
  await nextFrame();
  try {
    const corners = orderCorners(ed.corners);
    if (ed.page) {
      ed.page.corners = corners.map((c) => ({ x: c.x / ed.photo.width, y: c.y / ed.photo.height }));
      await reprocess(ed.page, ed.photo);
    } else {
      await addPage(ed.blob, ed.photo, corners);
    }
  } catch (e) {
    console.error(e);
    alert('Fehler bei der Bildverarbeitung: ' + (e && e.message ? e.message : e));
  } finally {
    edCancel.disabled = false;
    closeEditor();
  }
});

window.addEventListener('resize', () => { if (!editorEl.hidden && ed.photo) layoutEditor(); });

// ---------- Einstellungen ----------
function updatePresets() {
  const v = parseMB(maxMbInput.value);
  for (const b of presets.querySelectorAll('button')) b.classList.toggle('active', parseFloat(b.dataset.mb) === v);
}
presets.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  maxMbInput.value = b.dataset.mb;
  maxMbInput.dispatchEvent(new Event('input'));
});
maxMbInput.addEventListener('input', () => {
  updatePresets();
  localStorage.setItem('scan-maxmb', maxMbInput.value);
});
document.querySelectorAll('input[name="color"]').forEach((r) =>
  r.addEventListener('change', () => localStorage.setItem('scan-color', colorMode())));
nameInput.addEventListener('change', () => store.set('kv', 'name', nameInput.value).catch(() => {}));

document.querySelectorAll('input[name="filter"]').forEach((r) => r.addEventListener('change', async () => {
  localStorage.setItem('scan-filter', filterMode());
  const todo = pages.filter((p) => p.filter !== filterMode());
  if (!todo.length) return;
  await withBusy(async () => {
    for (let i = 0; i < todo.length; i++) {
      setScanStatus(`Bearbeite Seite ${i + 1} von ${todo.length} neu …`);
      await nextFrame();
      await reprocess(todo[i]);
    }
  });
}));

if (localStorage.getItem('scan-maxmb')) maxMbInput.value = localStorage.getItem('scan-maxmb');
if (localStorage.getItem('scan-color') === 'gray') $('c-gray').checked = true;
if (localStorage.getItem('scan-filter') === 'orig') $('f-orig').checked = true;
updatePresets();

// ---------- Texterkennung (OCR) ----------
const optOcr = $('opt-ocr'), ocrInfo = $('ocr-info');
function warmUpOcr() {
  ocrInfo.hidden = false;
  ocrInfo.className = 'info ocr-info';
  ocrInfo.textContent = 'Texterkennung wird vorbereitet (beim ersten Mal ca. 12 MB) …';
  prepareOcr().then(
    () => { ocrInfo.textContent = 'Texterkennung bereit (Deutsch + Englisch, läuft auf dem Gerät).'; },
    (e) => { ocrInfo.className = 'info ocr-info warn'; ocrInfo.textContent = e.message || String(e); },
  );
}
optOcr.checked = localStorage.getItem('scan-ocr') === '1';
optOcr.addEventListener('change', () => {
  localStorage.setItem('scan-ocr', optOcr.checked ? '1' : '0');
  if (optOcr.checked) warmUpOcr(); else ocrInfo.hidden = true;
});
if (optOcr.checked) warmUpOcr();

// Erkennt den Text aller Seiten, die noch kein Ergebnis haben (Ergebnis wird je Seite gemerkt)
async function runOcr() {
  const todo = pages.filter((p) => !p.ocr);
  for (let i = 0; i < todo.length; i++) {
    if (cancelled) throw new Cancelled();
    const label = `Texterkennung – Seite ${pages.indexOf(todo[i]) + 1} von ${pages.length}`;
    setStatus(label + ' …', (i / todo.length) * 100);
    const img = await decodeBlob(todo[i].blob);
    const s = Math.min(1, 2600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = drawScaled(img, img.naturalWidth, img.naturalHeight, img.naturalWidth * s, img.naturalHeight * s);
    try {
      todo[i].ocr = await recognizeCanvas(c, (f) => setStatus(`${label} (${Math.round(f * 100)} %)`, ((i + f) / todo.length) * 100));
    } finally { freeCanvas(c); }
    await saveMeta();
  }
}

// ---------- PDF erstellen ----------
cancelBtn.addEventListener('click', () => { cancelled = true; setStatus('Breche ab …'); });

goBtn.addEventListener('click', async () => {
  const mb = parseMB(maxMbInput.value);
  if (!pages.length) return;
  if (!(mb > 0)) { alert('Bitte eine gültige Maximalgröße in MB angeben.'); return; }

  cancelled = false;
  compressing = true;
  updateButtons();
  cancelBtn.hidden = false;
  progWrap.hidden = false;
  resultBox.hidden = true;
  setStatus('Starte …', 0);

  try {
    const gray = colorMode() === 'gray';
    const base = cleanName();
    const ocr = optOcr.checked;
    if (ocr) await runOcr();
    const res = await compressPages(pages, mb * 1048576, gray, base, {
      onStatus: setStatus,
      isCancelled: () => cancelled,
      texts: ocr ? pages.map((p) => p.ocr || []) : null,
    });
    // z. B. "Scan_2026-12-08_14-30_2MB.pdf", "Rechnung_0,5MB_grau.pdf"
    const mbText = mb.toLocaleString('de-DE', { maximumFractionDigits: 2 });
    const name = `${base}_${mbText}MB${gray ? '_grau' : ''}.pdf`;
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    const blob = new Blob([res.bytes], { type: 'application/pdf' });
    resultUrl = URL.createObjectURL(blob);
    resultFile = new File([blob], name, { type: 'application/pdf' });
    downloadLink.href = resultUrl;
    downloadLink.download = name;
    handedOver = false;

    const n = pages.length;
    resultTitle.textContent = res.reached ? 'Fertig ✔' : 'Zielgröße nicht ganz erreicht';
    resultText.textContent =
      `„${name}“ · ${n} ${n === 1 ? 'Seite' : 'Seiten'} · ${fmtMB(res.bytes.length)}` +
      ` · ${res.dpi} dpi, JPEG-Qualität ${Math.round(res.quality * 100)} %` +
      (gray ? ', Graustufen' : ', Farbe') +
      (ocr ? `, durchsuchbar (${pages.reduce((s, p) => s + (p.ocr ? p.ocr.length : 0), 0)} Wörter erkannt)` : '') +
      (res.reached ? '' : '. Das ist das kleinste mögliche Ergebnis.');

    const canShare = !!(navigator.canShare && navigator.canShare({ files: [resultFile] }));
    const canSaveToFolder = 'showSaveFilePicker' in window;
    saveArea.hidden = !canSaveToFolder;
    shareBtn.hidden = !canShare;
    shareBtn.className = canShare && !canSaveToFolder ? 'primary' : 'secondary';
    shareBtn.textContent = isIOS ? 'In Dateien sichern / Teilen …' : 'Teilen …';
    shareHint.hidden = !(canShare && isIOS);
    downloadLink.className = !canShare && !canSaveToFolder ? 'primary button' : 'secondary button';
    if (canSaveToFolder) buildTargets();
    saveInfo.hidden = true;
    resultBox.hidden = false;
    setStatus('Fertig.', 100);
    showPreview(res.blobs);
    resultBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    if (err instanceof Cancelled) setStatus('Abgebrochen.', 0);
    else {
      console.error(err);
      setStatus('Fehler: ' + (err && err.message ? err.message : err), 0);
    }
  } finally {
    compressing = false;
    cancelBtn.hidden = true;
    renderPages();
  }
});

// ---------- Vorschau ----------
let lastBlobs = null;
function showPreview(blobs) {
  lastBlobs = blobs;
  previewUrls.forEach((u) => URL.revokeObjectURL(u));
  previewUrls = [];
  previewEl.innerHTML = '';
  previewWrap.hidden = !optPreview.checked;
  if (!optPreview.checked || !blobs) return;
  blobs.forEach((b, i) => {
    const url = URL.createObjectURL(b);
    previewUrls.push(url);
    const img = document.createElement('img');
    img.src = url;
    img.alt = `Seite ${i + 1}`;
    const label = document.createElement('p');
    label.className = 'page-label';
    label.textContent = `Seite ${i + 1} von ${blobs.length}`;
    previewEl.append(img, label);
  });
  previewInfo.textContent = `Vorschau der neuen PDF (${blobs.length} ${blobs.length === 1 ? 'Seite' : 'Seiten'}) – so wird sie gespeichert:`;
}
optPreview.checked = localStorage.getItem('scan-preview') === '1';
optPreview.addEventListener('change', () => {
  localStorage.setItem('scan-preview', optPreview.checked ? '1' : '0');
  if (!resultBox.hidden) showPreview(lastBlobs);
});

// ---------- Speichern / Teilen ----------
function markHandedOver(text) {
  handedOver = true;
  if (text) { saveInfo.textContent = text; saveInfo.hidden = false; }
}

shareBtn.addEventListener('click', async () => {
  try {
    await navigator.share({ files: [resultFile], title: resultFile.name });
    markHandedOver(`„${resultFile.name}“ wurde weitergegeben.`);
  } catch (e) { if (e.name !== 'AbortError') alert('Teilen nicht möglich: ' + e.message); }
});
downloadLink.addEventListener('click', () => markHandedOver());

$('new-scan').addEventListener('click', async () => {
  if (!handedOver && pages.length && !confirm('Die PDF wurde noch nicht gespeichert oder geteilt. Trotzdem alle Seiten löschen und neu beginnen?')) return;
  await clearAll();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

// Speicherziele am PC (Edge/Chrome) – wie im PDF-Verkleinerer. Werte: default | recent0..4 | pick | dialog
function buildTargets() {
  targetSel.innerHTML = '';
  const add = (value, label) => {
    const o = document.createElement('option');
    o.value = value; o.textContent = label;
    targetSel.append(o);
  };
  if (folders.defaultDir) add('default', `★ Standardordner: ${folders.defaultDir.name}`);
  folders.recent.forEach((d, i) => add('recent' + i, `Zuletzt: ${d.name}`));
  if (foldersSupported) add('pick', 'Anderen Ordner wählen …');
  add('dialog', 'Speichern unter … (Dialog)');
  const values = [...targetSel.options].map((o) => o.value);
  const last = localStorage.getItem('scan-saveTarget');
  if (folders.defaultDir) targetSel.value = 'default';
  else if (values.includes(last)) targetSel.value = last;
  else targetSel.value = values[0];
  updateMakeDefault();
}
function updateMakeDefault() { makeDefaultBtn.hidden = !targetSel.value.startsWith('recent'); }
targetSel.addEventListener('change', updateMakeDefault);

makeDefaultBtn.addEventListener('click', async () => {
  const dir = folders.recent[+targetSel.value.slice(6)];
  if (!dir) return;
  await folders.setDefault(dir);
  refreshFolderUI();
  buildTargets();
});

saveBtn.addEventListener('click', async () => {
  const t = targetSel.value;
  try {
    let savedName, where = '';
    if (t === 'dialog') {
      const handle = await window.showSaveFilePicker({
        id: 'scan-ziel',
        suggestedName: resultFile.name,
        types: [{ description: 'PDF-Datei', accept: { 'application/pdf': ['.pdf'] } }],
      });
      const w = await handle.createWritable();
      await w.write(resultFile);
      await w.close();
      savedName = handle.name;
      localStorage.setItem('scan-saveTarget', t);
    } else {
      let dir;
      if (t === 'default') dir = folders.defaultDir;
      else if (t === 'pick') dir = await folders.pick();
      else dir = folders.recent[+t.slice(6)];
      if (!dir) return;
      if (!(await ensureWritable(dir))) throw new Error('Der Zugriff auf den Ordner wurde nicht erlaubt.');
      savedName = await writeIntoDir(dir, resultFile);
      where = dir.name;
      if (t !== 'default') {
        await folders.touch(dir);
        localStorage.setItem('scan-saveTarget', 'recent0');
        buildTargets();
        targetSel.value = [...targetSel.options].some((o) => o.value === 'recent0') ? 'recent0' : targetSel.value;
        updateMakeDefault();
      }
    }
    markHandedOver(where ? `Gespeichert als „${savedName}“ im Ordner „${where}“.` : `Gespeichert als „${savedName}“.`);
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (e.name === 'NotFoundError') alert('Der Ordner existiert nicht mehr oder ist nicht erreichbar.');
    else alert('Speichern nicht möglich: ' + e.message);
  }
});

function refreshFolderUI() {
  defaultRow.hidden = !foldersSupported;
  defaultFolderName.textContent = folders.defaultDir ? folders.defaultDir.name : 'keiner';
  clearDefaultBtn.hidden = !folders.defaultDir;
  pickDefaultBtn.textContent = folders.defaultDir ? 'Ändern …' : 'Festlegen …';
}
pickDefaultBtn.addEventListener('click', async () => {
  try {
    const dir = await folders.pick(folders.defaultDir || undefined);
    await folders.setDefault(dir);
    refreshFolderUI();
    if (!resultBox.hidden && !saveArea.hidden) buildTargets();
  } catch (e) { if (e.name !== 'AbortError') alert('Ordner konnte nicht gewählt werden: ' + e.message); }
});
clearDefaultBtn.addEventListener('click', async () => {
  await folders.clearDefault();
  refreshFolderUI();
  if (!resultBox.hidden && !saveArea.hidden) buildTargets();
});
folders.load().then(refreshFolderUI);

// ---------- Installation ----------
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install-card').hidden = false;
});
window.addEventListener('appinstalled', () => { $('install-card').hidden = true; installPrompt = null; });
$('install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice;
  if (outcome === 'accepted') $('install-card').hidden = true;
  installPrompt = null;
});
if (isIOS && !isStandalone && localStorage.getItem('scan-ios-hint') !== 'off') $('ios-install').hidden = false;
$('ios-install-close').addEventListener('click', () => {
  $('ios-install').hidden = true;
  localStorage.setItem('scan-ios-hint', 'off');
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

loadPages();
