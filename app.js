import * as pdfjsLib from './lib/pdf.min.mjs';
import { PDFDocument } from './lib/pdf-lib.esm.min.js';
import { folders, foldersSupported, ensureWritable, writeIntoDir } from './folders.js';
import { prepareOcr, recognizeCanvas, pdfPageText, embedOcrFont, addTextLayer } from './ocr.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './lib/pdf.worker.min.mjs';

// ---------- Einstellungen der Kompression ----------
// Auflösungsstufen (dpi), von gut nach klein. Es wird die höchste Stufe gesucht,
// bei der das Ergebnis mit ordentlicher JPEG-Qualität unter die Zielgröße passt.
const DPI_LEVELS = [200, 150, 120, 100, 85, 72, 60, 50, 40, 30];
const QUALITIES = [0.92, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35, 0.25, 0.15, 0.08];
const MIN_Q_HIGH_DPI = 0.45;  // über 72 dpi lieber Auflösung senken als Qualität ruinieren
const MAX_PIXELS = 16_000_000; // iOS-Canvas-Grenze (~16,7 MP)
const SAFETY = 0.97;           // Puffer für PDF-Struktur

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const fileInput = $('file'), drop = $('drop'), dropText = $('drop-text'), fileInfo = $('file-info');
const maxMbInput = $('maxmb'), presets = $('presets');
const goBtn = $('go'), cancelBtn = $('cancel');
const progWrap = $('progress-wrap'), prog = $('progress'), statusEl = $('status');
const resultBox = $('result'), resultTitle = $('result-title'), resultText = $('result-text');
const downloadLink = $('download'), shareBtn = $('share'), saveBtn = $('save'), saveInfo = $('save-info');
const optPreview = $('opt-preview'), previewWrap = $('preview-wrap'), previewEl = $('preview'), previewInfo = $('preview-info');
const saveArea = $('save-area'), targetSel = $('target'), makeDefaultBtn = $('make-default');
const defaultRow = $('default-folder-row'), defaultName = $('default-folder-name');
const pickDefaultBtn = $('pick-default'), clearDefaultBtn = $('clear-default');

let currentFile = null;
let currentHandle = null; // FileSystemFileHandle der Original-PDF (falls verfügbar)
let cancelled = false;
let resultUrl = null;
let resultFile = null;

// ---------- Hilfen ----------
const fmtMB = (bytes) => (bytes / 1048576).toLocaleString('de-DE', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) + ' MB';
const parseMB = (v) => parseFloat(String(v).replace(',', '.'));
const colorMode = () => document.querySelector('input[name="color"]:checked').value;
const nextFrame = () => new Promise((r) => setTimeout(r, 0));
class Cancelled extends Error {}
const checkCancel = () => { if (cancelled) throw new Cancelled(); };

function setStatus(text, pct) {
  statusEl.textContent = text;
  if (pct != null) prog.value = Math.max(0, Math.min(100, pct));
}

function canvasToJpeg(canvas, q) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG-Kodierung fehlgeschlagen'))), 'image/jpeg', q));
}

function toGray(ctx, w, h) {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const y = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    d[i] = d[i + 1] = d[i + 2] = y;
  }
  ctx.putImageData(img, 0, 0);
}

const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

async function renderPage(pdf, pageNo, dpi, gray) {
  const page = await pdf.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  let scale = dpi / 72;
  const area = base.width * base.height * scale * scale;
  if (area > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / area);
  const vp = page.getViewport({ scale });
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
  if (gray) toGray(ctx, canvas.width, canvas.height);
  page.cleanup();
  return { widthPt: base.width, heightPt: base.height };
}

// blobs = null → nur Textebene (zum Messen ihres Platzbedarfs)
async function buildPdf(pageSizes, blobs, title, texts) {
  const doc = await PDFDocument.create();
  const font = texts ? await embedOcrFont(doc) : null;
  for (let i = 0; i < pageSizes.length; i++) {
    const { widthPt: w, heightPt: h } = pageSizes[i];
    const p = doc.addPage([w, h]);
    if (blobs) {
      const img = await doc.embedJpg(await blobs[i].arrayBuffer());
      p.drawImage(img, { x: 0, y: 0, width: w, height: h });
    }
    if (texts && texts[i]) addTextLayer(p, font, texts[i]);
  }
  doc.setTitle(title);
  doc.setProducer('PDF-Verkleinerer');
  doc.setCreator('PDF-Verkleinerer');
  return doc.save({ useObjectStreams: true });
}

// Schätzt anhand weniger Beispielseiten, bei welcher dpi-Stufe man starten sollte.
async function pickStartLevel(pdf, budget, gray) {
  const n = pdf.numPages;
  const samples = [...new Set([1, Math.ceil(n / 2), n])].slice(0, Math.min(3, n));
  const sumPerQ = QUALITIES.map(() => 0);
  const EST_DPI = 100;
  for (const s of samples) {
    checkCancel();
    await renderPage(pdf, s, EST_DPI, gray);
    for (let qi = 0; qi < QUALITIES.length; qi++) sumPerQ[qi] += (await canvasToJpeg(canvas, QUALITIES[qi])).size;
  }
  const est = (dpi, qi) => (sumPerQ[qi] / samples.length) * n * Math.pow(dpi / EST_DPI, 1.7);
  const qGood = QUALITIES.indexOf(0.65);
  for (let li = 0; li < DPI_LEVELS.length; li++) if (est(DPI_LEVELS[li], qGood) <= budget) return li;
  for (let li = 0; li < DPI_LEVELS.length; li++) if (est(DPI_LEVELS[li], QUALITIES.length - 1) <= budget) return li;
  return DPI_LEVELS.length - 1;
}

// Rendert alle Seiten bei einer dpi-Stufe und kodiert jede Seite in mehreren Qualitäten.
// Qualitäten, deren Summe das Budget sprengt, werden sofort verworfen (spart Speicher).
async function tryLevel(pdf, li, budget, gray, progressBase, progressSpan) {
  const dpi = DPI_LEVELS[li];
  const isLast = li === DPI_LEVELS.length - 1;
  const n = pdf.numPages;
  const qList = QUALITIES.map((q, qi) => ({ q, qi }))
    .filter(({ q }) => dpi <= 72 || q >= MIN_Q_HIGH_DPI - 1e-9);
  const lowestQi = qList[qList.length - 1].qi;
  const alive = new Map(qList.map(({ qi }) => [qi, { sum: 0, blobs: [] }]));
  const pageSizes = [];

  for (let p = 1; p <= n; p++) {
    checkCancel();
    setStatus(`Auflösung ${dpi} dpi – Seite ${p} von ${n}`, progressBase + progressSpan * (p - 1) / n);
    pageSizes.push(await renderPage(pdf, p, dpi, gray));
    for (const { q, qi } of qList) {
      const st = alive.get(qi);
      if (!st) continue;
      const blob = await canvasToJpeg(canvas, q);
      st.sum += blob.size;
      st.blobs.push(blob);
      if (st.sum > budget && !(isLast && qi === lowestQi)) alive.delete(qi);
    }
    if (alive.size === 0) return null; // nichts passt mehr → nächste Stufe
    // Hochrechnung: wenn selbst die niedrigste Qualität klar zu groß wird, früh abbrechen
    const low = alive.get(lowestQi);
    if (!isLast && low && p >= 3 && low.sum * n / p > budget * 1.25) return null;
    await nextFrame();
  }
  const fitting = [...alive.entries()].sort((a, b) => a[0] - b[0]); // beste Qualität zuerst
  return { dpi, pageSizes, fitting };
}

// Text je Seite für die unsichtbare Textebene: vorhandenen Text übernehmen, sonst Texterkennung (OCR)
const OCR_DPI = 250;
async function collectTexts(pdf) {
  const n = pdf.numPages;
  const texts = [], sizes = [];
  let ocrPages = 0;
  for (let p = 1; p <= n; p++) {
    checkCancel();
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    sizes.push({ widthPt: vp.width, heightPt: vp.height });
    let words = await pdfPageText(page);
    if (!words) {
      const label = `Texterkennung – Seite ${p} von ${n}`;
      setStatus(label + ' …', ((p - 1) / n) * 100);
      await renderPage(pdf, p, OCR_DPI, false);
      words = await recognizeCanvas(canvas, (f) => setStatus(`${label} (${Math.round(f * 100)} %)`, ((p - 1 + f) / n) * 100));
      ocrPages++;
    }
    texts.push(words);
  }
  return { texts, sizes, ocrPages };
}

async function compress(file, targetBytes, gray, ocr) {
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({
    data,
    cMapUrl: './lib/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: './lib/standard_fonts/',
  }).promise;
  try {
    const title = file.name.replace(/\.pdf$/i, '');
    let texts = null, ocrInfo = null, textBytes = 0;
    if (ocr) {
      setStatus('Bereite Texterkennung vor …', 0);
      const t = await collectTexts(pdf);
      texts = t.texts;
      ocrInfo = { ocrPages: t.ocrPages, words: texts.reduce((s, w) => s + w.length, 0) };
      textBytes = (await buildPdf(t.sizes, null, title, texts)).length; // Platz für die Textebene
    }
    const budget = targetBytes * SAFETY - 1500 - pdf.numPages * 700 - textBytes;
    if (budget <= 0) throw new Error('Die Zielgröße ist für diese Seitenzahl zu klein.');

    setStatus('Analysiere Dokument …', 1);
    const startLi = await pickStartLevel(pdf, budget, gray);
    const levels = DPI_LEVELS.length - startLi;
    let smallest = null;

    for (let li = startLi; li < DPI_LEVELS.length; li++) {
      const span = 90 / levels;
      const base = 5 + span * (li - startLi);
      const res = await tryLevel(pdf, li, budget, gray, base, span);
      if (!res) continue;
      for (const [qi, st] of res.fitting) {
        checkCancel();
        setStatus(`Erzeuge PDF (${res.dpi} dpi, Qualität ${Math.round(QUALITIES[qi] * 100)} %) …`, 97);
        const bytes = await buildPdf(res.pageSizes, st.blobs, title, texts);
        const info = { bytes, dpi: res.dpi, quality: QUALITIES[qi], ocrInfo };
        if (bytes.length <= targetBytes) return { ...info, reached: true };
        if (!smallest || bytes.length < smallest.bytes.length) smallest = info;
      }
    }
    if (smallest) return { ...smallest, reached: false };
    throw new Error('Die Zielgröße konnte nicht erreicht werden.');
  } finally {
    pdf.destroy();
  }
}

// ---------- UI ----------
function setFile(file, handle) {
  if (!file) return;
  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
    fileInfo.hidden = false;
    fileInfo.className = 'info warn';
    fileInfo.textContent = 'Das ist keine PDF-Datei.';
    return;
  }
  currentFile = file;
  currentHandle = handle || null;
  dropText.textContent = file.name;
  updateFileInfo();
  goBtn.disabled = false;
  resultBox.hidden = true;
}

function updateFileInfo() {
  if (!currentFile) return;
  const target = parseMB(maxMbInput.value) * 1048576;
  fileInfo.hidden = false;
  if (target && currentFile.size <= target) {
    fileInfo.className = 'info warn';
    fileInfo.textContent = `Aktuelle Größe: ${fmtMB(currentFile.size)} – die Datei ist bereits kleiner als die Zielgröße.`;
  } else {
    fileInfo.className = 'info';
    fileInfo.textContent = `Aktuelle Größe: ${fmtMB(currentFile.size)}`;
  }
}

function updatePresets() {
  const v = parseMB(maxMbInput.value);
  for (const b of presets.querySelectorAll('button')) b.classList.toggle('active', parseFloat(b.dataset.mb) === v);
}

fileInput.addEventListener('change', () => setFile(fileInput.files[0]));

// Wo verfügbar (Edge/Chrome am PC): Datei-Auswahl mit "Handle", damit später im selben Ordner gespeichert werden kann
const canSaveToFolder = 'showSaveFilePicker' in window;
drop.addEventListener('click', async (e) => {
  if (!('showOpenFilePicker' in window)) return; // Fallback: normales <input type=file>
  e.preventDefault();
  try {
    const [handle] = await window.showOpenFilePicker({
      id: 'pdf-quelle',
      types: [{ description: 'PDF-Dateien', accept: { 'application/pdf': ['.pdf'] } }],
    });
    setFile(await handle.getFile(), handle);
  } catch (err) { if (err.name !== 'AbortError') console.error(err); }
});

['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', async (e) => {
  const file = e.dataTransfer.files[0];
  const item = e.dataTransfer.items && e.dataTransfer.items[0];
  // Handle muss noch während des Events angefordert werden
  const handlePromise = item && item.getAsFileSystemHandle ? item.getAsFileSystemHandle().catch(() => null) : null;
  const handle = handlePromise ? await handlePromise : null;
  setFile(file, handle && handle.kind === 'file' ? handle : null);
});

presets.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  maxMbInput.value = b.dataset.mb;
  maxMbInput.dispatchEvent(new Event('input'));
});
maxMbInput.addEventListener('input', () => {
  updatePresets();
  updateFileInfo();
  localStorage.setItem('maxmb', maxMbInput.value);
});
document.querySelectorAll('input[name="color"]').forEach((r) =>
  r.addEventListener('change', () => localStorage.setItem('color', colorMode())));

// gespeicherte Einstellungen laden
if (localStorage.getItem('maxmb')) maxMbInput.value = localStorage.getItem('maxmb');
if (localStorage.getItem('color') === 'gray') $('c-gray').checked = true;
updatePresets();

// ---------- Texterkennung (OCR) ----------
const optOcr = $('opt-ocr'), ocrInfoEl = $('ocr-info');
function warmUpOcr() {
  ocrInfoEl.hidden = false;
  ocrInfoEl.className = 'info ocr-info';
  ocrInfoEl.textContent = 'Texterkennung wird vorbereitet (beim ersten Mal ca. 12 MB) …';
  prepareOcr().then(
    () => { ocrInfoEl.textContent = 'Texterkennung bereit (Deutsch + Englisch, läuft auf dem Gerät).'; },
    (e) => { ocrInfoEl.className = 'info ocr-info warn'; ocrInfoEl.textContent = e.message || String(e); },
  );
}
optOcr.checked = localStorage.getItem('ocr') === '1';
optOcr.addEventListener('change', () => {
  localStorage.setItem('ocr', optOcr.checked ? '1' : '0');
  if (optOcr.checked) warmUpOcr(); else ocrInfoEl.hidden = true;
});
if (optOcr.checked) warmUpOcr();

cancelBtn.addEventListener('click', () => { cancelled = true; setStatus('Breche ab …'); });

goBtn.addEventListener('click', async () => {
  const mb = parseMB(maxMbInput.value);
  if (!currentFile) return;
  if (!(mb > 0)) { alert('Bitte eine gültige Maximalgröße in MB angeben.'); return; }

  cancelled = false;
  goBtn.disabled = true;
  cancelBtn.hidden = false;
  progWrap.hidden = false;
  resultBox.hidden = true;
  setStatus('Lade PDF …', 0);

  try {
    const gray = colorMode() === 'gray';
    const res = await compress(currentFile, mb * 1048576, gray, optOcr.checked);
    // z. B. "Rechnung_2MB.pdf", "Rechnung_0,5MB_grau.pdf"
    const mbText = mb.toLocaleString('de-DE', { maximumFractionDigits: 2 });
    const name = currentFile.name.replace(/\.pdf$/i, '') + `_${mbText}MB` + (gray ? '_grau' : '') + '.pdf';
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    const blob = new Blob([res.bytes], { type: 'application/pdf' });
    resultUrl = URL.createObjectURL(blob);
    resultFile = new File([blob], name, { type: 'application/pdf' });
    downloadLink.href = resultUrl;
    downloadLink.download = name;

    const saved = Math.round((1 - res.bytes.length / currentFile.size) * 100);
    resultTitle.textContent = res.reached ? 'Fertig ✔' : 'Zielgröße nicht ganz erreicht';
    resultText.textContent =
      `${fmtMB(currentFile.size)} → ${fmtMB(res.bytes.length)}` +
      (saved > 0 ? ` (−${saved} %)` : '') +
      ` · ${res.dpi} dpi, JPEG-Qualität ${Math.round(res.quality * 100)} %` +
      (gray ? ', Graustufen' : ', Farbe') +
      (res.ocrInfo ? `, durchsuchbar (${res.ocrInfo.words} Textstellen` +
        (res.ocrInfo.ocrPages ? `, ${res.ocrInfo.ocrPages} ${res.ocrInfo.ocrPages === 1 ? 'Seite' : 'Seiten'} per Texterkennung)` : ')') : '') +
      (res.reached ? '' : '. Das ist das kleinste mögliche Ergebnis.');
    shareBtn.hidden = !(navigator.canShare && navigator.canShare({ files: [resultFile] }));
    // Am PC: Speicherziel-Auswahl + "Speichern" als Hauptknopf, sonst Herunterladen/Teilen
    saveArea.hidden = !canSaveToFolder;
    downloadLink.className = canSaveToFolder ? 'secondary button' : 'primary button';
    buildTargets();
    saveInfo.hidden = true;
    resultBox.hidden = false;
    setStatus('Fertig.', 100);
    previewWrap.hidden = true;
    if (optPreview.checked) renderPreview(res.bytes); // läuft im Hintergrund weiter
    resultBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    if (err instanceof Cancelled) {
      setStatus('Abgebrochen.', 0);
    } else {
      console.error(err);
      const msg = err && err.name === 'PasswordException'
        ? 'Die PDF ist passwortgeschützt und kann nicht verarbeitet werden.'
        : 'Fehler: ' + (err && err.message ? err.message : err);
      setStatus(msg, 0);
    }
  } finally {
    goBtn.disabled = false;
    cancelBtn.hidden = true;
  }
});

// ---------- Vorschau der neuen PDF ----------
let previewToken = 0;
async function renderPreview(bytes) {
  const token = ++previewToken;
  previewEl.innerHTML = '';
  previewWrap.hidden = false;
  previewInfo.textContent = 'Vorschau wird erstellt …';
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  try {
    const n = doc.numPages;
    const cssWidth = Math.max(200, previewEl.clientWidth - 20);
    for (let p = 1; p <= n; p++) {
      if (token !== previewToken) return; // neue Vorschau gestartet / ausgeschaltet
      const page = await doc.getPage(p);
      const base = page.getViewport({ scale: 1 });
      const scale = (cssWidth * (window.devicePixelRatio || 1)) / base.width;
      const vp = page.getViewport({ scale: Math.min(scale, 3) });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const label = document.createElement('p');
      label.className = 'page-label';
      label.textContent = `Seite ${p} von ${n}`;
      previewEl.append(c, label);
      page.cleanup();
    }
    previewInfo.textContent = `Vorschau der neuen PDF (${n} ${n === 1 ? 'Seite' : 'Seiten'}) – so wird sie gespeichert:`;
  } finally {
    doc.destroy();
  }
}

optPreview.checked = localStorage.getItem('preview') === '1';
optPreview.addEventListener('change', () => {
  localStorage.setItem('preview', optPreview.checked ? '1' : '0');
  if (!optPreview.checked) { previewToken++; previewWrap.hidden = true; previewEl.innerHTML = ''; }
  else if (resultFile && !resultBox.hidden) resultFile.arrayBuffer().then((b) => renderPreview(new Uint8Array(b)));
});

// ---------- Speicherziele ----------
// Werte: default | original | recent0..4 | pick | dialog
function buildTargets() {
  targetSel.innerHTML = '';
  const add = (value, label) => {
    const o = document.createElement('option');
    o.value = value; o.textContent = label;
    targetSel.append(o);
  };
  if (folders.defaultDir) add('default', `★ Standardordner: ${folders.defaultDir.name}`);
  if (currentHandle) add('original', 'Ordner der Original-PDF (mit Dialog)');
  folders.recent.forEach((d, i) => add('recent' + i, `Zuletzt: ${d.name}`));
  if (foldersSupported) add('pick', 'Anderen Ordner wählen …');
  add('dialog', 'Speichern unter … (Dialog)');

  const values = [...targetSel.options].map((o) => o.value);
  const last = localStorage.getItem('saveTarget');
  if (folders.defaultDir) targetSel.value = 'default';
  else if (values.includes(last)) targetSel.value = last;
  else targetSel.value = currentHandle ? 'original' : values[0];
  updateMakeDefault();
}

function updateMakeDefault() {
  makeDefaultBtn.hidden = !targetSel.value.startsWith('recent');
}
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
    if (t === 'original' || t === 'dialog') {
      const opts = {
        suggestedName: resultFile.name,
        types: [{ description: 'PDF-Datei', accept: { 'application/pdf': ['.pdf'] } }],
      };
      if (t === 'original' && currentHandle) opts.startIn = currentHandle; // öffnet im Ordner der Original-PDF
      else opts.id = 'pdf-ziel';
      const handle = await window.showSaveFilePicker(opts);
      const w = await handle.createWritable();
      await w.write(resultFile);
      await w.close();
      savedName = handle.name;
      localStorage.setItem('saveTarget', t);
    } else {
      let dir;
      if (t === 'default') dir = folders.defaultDir;
      else if (t === 'pick') dir = await folders.pick(currentHandle || undefined);
      else dir = folders.recent[+t.slice(6)];
      if (!dir) return;
      if (!(await ensureWritable(dir))) throw new Error('Der Zugriff auf den Ordner wurde nicht erlaubt.');
      savedName = await writeIntoDir(dir, resultFile);
      where = dir.name;
      if (t !== 'default') {
        await folders.touch(dir); // wandert in "Zuletzt" nach oben
        localStorage.setItem('saveTarget', 'recent0');
        buildTargets();
        if (!folders.defaultDir) targetSel.value = 'recent0';
        else targetSel.value = [...targetSel.options].some((o) => o.value === 'recent0') ? 'recent0' : 'default';
        updateMakeDefault();
      }
    }
    saveInfo.textContent = where ? `Gespeichert als „${savedName}“ im Ordner „${where}“.` : `Gespeichert als „${savedName}“.`;
    saveInfo.hidden = false;
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (e.name === 'NotFoundError') alert('Der Ordner existiert nicht mehr oder ist nicht erreichbar.');
    else alert('Speichern nicht möglich: ' + e.message);
  }
});

// ---------- Standardordner (Einstellungen) ----------
function refreshFolderUI() {
  defaultRow.hidden = !foldersSupported;
  defaultName.textContent = folders.defaultDir ? folders.defaultDir.name : 'keiner';
  clearDefaultBtn.hidden = !folders.defaultDir;
  pickDefaultBtn.textContent = folders.defaultDir ? 'Ändern …' : 'Festlegen …';
}
pickDefaultBtn.addEventListener('click', async () => {
  try {
    const dir = await folders.pick(folders.defaultDir || undefined);
    await folders.setDefault(dir);
    refreshFolderUI();
    if (!resultBox.hidden) buildTargets();
  } catch (e) { if (e.name !== 'AbortError') alert('Ordner konnte nicht gewählt werden: ' + e.message); }
});
clearDefaultBtn.addEventListener('click', async () => {
  await folders.clearDefault();
  refreshFolderUI();
  if (!resultBox.hidden) buildTargets();
});
folders.load().then(refreshFolderUI);

shareBtn.addEventListener('click', async () => {
  try { await navigator.share({ files: [resultFile], title: resultFile.name }); }
  catch (e) { if (e.name !== 'AbortError') alert('Teilen nicht möglich: ' + e.message); }
});

// "App installieren"-Knopf (Edge/Chrome unter Windows und Android)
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

// Installierte App unter Windows: "Öffnen mit → PDF-Verkleinerer"
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (params.files && params.files.length) setFile(await params.files[0].getFile(), params.files[0]);
  });
}

// Windows-exe: PDF wurde per "Öffnen mit" / auf die exe gezogen übergeben
if (new URLSearchParams(location.search).has('datei')) {
  fetch('__file').then(async (r) => {
    if (!r.ok) return;
    const name = decodeURIComponent(r.headers.get('X-Filename') || 'dokument.pdf');
    setFile(new File([await r.blob()], name, { type: 'application/pdf' }));
  }).catch(() => {});
}

// Service Worker für Offline-Betrieb / Installation
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
