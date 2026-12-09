// Erzeugt aus den gescannten Seiten eine PDF, die unter eine Maximalgröße passt.
// Gleiches Verfahren wie im PDF-Verkleinerer: beste Auflösung/JPEG-Qualität suchen, die gerade noch passt.
import { PDFDocument } from '../lib/pdf-lib.esm.min.js';
import { decodeBlob, drawScaled, canvasToBlob } from './imaging.js';
import { embedOcrFont, addTextLayer } from '../ocr.js';

export const DPI_LEVELS = [200, 150, 120, 100, 85, 72, 60, 50, 40, 30];
export const QUALITIES = [0.92, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35, 0.25, 0.15, 0.08];
const MIN_Q_HIGH_DPI = 0.45; // über 72 dpi lieber Auflösung senken als Qualität ruinieren
const SAFETY = 0.97;         // Puffer für PDF-Struktur
const PAGE_LONG_PT = 842;    // lange Seite = A4-Höhe (29,7 cm)

export class Cancelled extends Error {}

// Seitenformat in Punkt: lange Seite wie A4, kurze Seite nach Seitenverhältnis des Scans
export function pageSizePt(w, h) {
  return h >= w
    ? { widthPt: PAGE_LONG_PT * w / h, heightPt: PAGE_LONG_PT }
    : { widthPt: PAGE_LONG_PT, heightPt: PAGE_LONG_PT * h / w };
}

const canvas = document.createElement('canvas');
const nextFrame = () => new Promise((r) => setTimeout(r, 0));

function toGray(c) {
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const y = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    d[i] = d[i + 1] = d[i + 2] = y;
  }
  ctx.putImageData(img, 0, 0);
}

async function renderPage(page, dpi, gray) {
  const size = pageSizePt(page.w, page.h);
  const img = await decodeBlob(page.blob);
  // nicht über die tatsächliche Auflösung des Scans hinaus vergrößern
  const s = Math.min(dpi / 72, page.w / size.widthPt);
  drawScaled(img, img.naturalWidth, img.naturalHeight, size.widthPt * s, size.heightPt * s, canvas);
  if (gray) toGray(canvas);
  return size;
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
  doc.setProducer('Dokument-Scanner');
  doc.setCreator('Dokument-Scanner');
  return doc.save({ useObjectStreams: true });
}

/**
 * pages: [{ blob, w, h }]
 * opts: { onStatus(text, pct), isCancelled(), texts?: Wörter je Seite für die unsichtbare Textebene (OCR) }
 * Ergebnis: { bytes, dpi, quality, reached, blobs }
 */
export async function compressPages(pages, targetBytes, gray, title, opts) {
  const setStatus = opts.onStatus || (() => {});
  const checkCancel = () => { if (opts.isCancelled && opts.isCancelled()) throw new Cancelled(); };
  const n = pages.length;
  const texts = opts.texts || null;
  // Platz für die Textebene vorab abziehen
  const textBytes = texts ? (await buildPdf(pages.map((p) => pageSizePt(p.w, p.h)), null, title, texts)).length : 0;
  const budget = targetBytes * SAFETY - 1500 - n * 700 - textBytes;
  if (budget <= 0) throw new Error('Die Zielgröße ist für diese Seitenzahl zu klein.');

  // --- Startstufe anhand von Beispielseiten schätzen ---
  setStatus('Analysiere Seiten …', 1);
  const samples = [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
  const sumPerQ = QUALITIES.map(() => 0);
  const EST_DPI = 100;
  for (const s of samples) {
    checkCancel();
    await renderPage(pages[s], EST_DPI, gray);
    for (let qi = 0; qi < QUALITIES.length; qi++) sumPerQ[qi] += (await canvasToBlob(canvas, 'image/jpeg', QUALITIES[qi])).size;
  }
  const est = (dpi, qi) => (sumPerQ[qi] / samples.length) * n * Math.pow(dpi / EST_DPI, 1.7);
  const qGood = QUALITIES.indexOf(0.65);
  let startLi = DPI_LEVELS.findIndex((d) => est(d, qGood) <= budget);
  if (startLi < 0) startLi = DPI_LEVELS.findIndex((d) => est(d, QUALITIES.length - 1) <= budget);
  if (startLi < 0) startLi = DPI_LEVELS.length - 1;

  // --- Stufen durchprobieren ---
  const levels = DPI_LEVELS.length - startLi;
  let smallest = null;
  for (let li = startLi; li < DPI_LEVELS.length; li++) {
    const span = 90 / levels;
    const base = 5 + span * (li - startLi);
    const dpi = DPI_LEVELS[li];
    const isLast = li === DPI_LEVELS.length - 1;
    const qList = QUALITIES.map((q, qi) => ({ q, qi })).filter(({ q }) => dpi <= 72 || q >= MIN_Q_HIGH_DPI - 1e-9);
    const lowestQi = qList[qList.length - 1].qi;
    const alive = new Map(qList.map(({ qi }) => [qi, { sum: 0, blobs: [] }]));
    const pageSizes = [];
    let failed = false;

    for (let p = 0; p < n; p++) {
      checkCancel();
      setStatus(`Auflösung ${dpi} dpi – Seite ${p + 1} von ${n}`, base + span * p / n);
      pageSizes.push(await renderPage(pages[p], dpi, gray));
      for (const { q, qi } of qList) {
        const st = alive.get(qi);
        if (!st) continue;
        const blob = await canvasToBlob(canvas, 'image/jpeg', q);
        st.sum += blob.size;
        st.blobs.push(blob);
        if (st.sum > budget && !(isLast && qi === lowestQi)) alive.delete(qi);
      }
      if (alive.size === 0) { failed = true; break; }
      const low = alive.get(lowestQi);
      if (!isLast && low && p + 1 >= 3 && low.sum * n / (p + 1) > budget * 1.25) { failed = true; break; }
      await nextFrame();
    }
    if (failed) continue;

    const fitting = [...alive.entries()].sort((a, b) => a[0] - b[0]); // beste Qualität zuerst
    for (const [qi, st] of fitting) {
      checkCancel();
      setStatus(`Erzeuge PDF (${dpi} dpi, Qualität ${Math.round(QUALITIES[qi] * 100)} %) …`, 97);
      const bytes = await buildPdf(pageSizes, st.blobs, title, texts);
      const info = { bytes, dpi, quality: QUALITIES[qi], blobs: st.blobs };
      if (bytes.length <= targetBytes) return { ...info, reached: true };
      if (!smallest || bytes.length < smallest.bytes.length) smallest = info;
    }
  }
  if (smallest) return { ...smallest, reached: false };
  throw new Error('Die Zielgröße konnte nicht erreicht werden.');
}
