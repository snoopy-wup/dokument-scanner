// Texterkennung (OCR) und unsichtbare Textebene – gemeinsam genutzt von PDF-Verkleinerer und Dokument-Scanner.
// Läuft komplett auf dem Gerät (Tesseract.js, Deutsch + Englisch). Es wird nichts hochgeladen.
import {
  StandardFonts, PDFOperator, PDFOperatorNames, PDFNumber,
  pushGraphicsState, popGraphicsState, beginText, endText,
  setFontAndSize, setTextMatrix, setTextRenderingMode, TextRenderingMode, showText,
} from './lib/pdf-lib.esm.min.js';

const BASE = new URL('./lib/tesseract/', import.meta.url).href;
let workerPromise = null;
let progressCb = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Texterkennung konnte nicht geladen werden (einmal online öffnen).'));
    document.head.append(s);
  });
}

// Startet (einmalig) die Texterkennung. Beim allerersten Mal werden ca. 12 MB geladen und danach offline vorgehalten.
export function prepareOcr() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(BASE + 'tesseract.min.js');
      return window.Tesseract.createWorker(['deu', 'eng'], 1, {
        workerPath: BASE + 'worker.min.js',
        corePath: BASE + 'core',
        langPath: BASE + 'lang',
        workerBlobURL: false,
        logger: (m) => { if (progressCb) progressCb(m); },
      });
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

/**
 * Erkennt Text auf einem Bild (Canvas). Ergebnis: Wörter in Seitenbruchteilen (0..1):
 * { t: Text, x: links, y: Grundlinie von oben, w: Breite, h: Schriftgröße }
 * onProgress(anteil 0..1) während der Erkennung.
 */
export async function recognizeCanvas(canvas, onProgress) {
  const worker = await prepareOcr();
  progressCb = (m) => { if (onProgress && m.status === 'recognizing text') onProgress(m.progress || 0); };
  try {
    const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
    const W = canvas.width, H = canvas.height;
    const out = [];
    for (const b of data.blocks || []) {
      for (const p of b.paragraphs || []) {
        for (const l of p.lines || []) {
          const lh = Math.max(1, l.bbox.y1 - l.bbox.y0);
          const bl = l.baseline;
          for (const w of l.words || []) {
            const t = (w.text || '').trim();
            if (!t || w.confidence < 15) continue;
            const cx = (w.bbox.x0 + w.bbox.x1) / 2;
            let yb = l.bbox.y1 - lh * 0.2;
            if (bl && bl.x1 > bl.x0) yb = bl.y0 + (bl.y1 - bl.y0) * ((cx - bl.x0) / (bl.x1 - bl.x0));
            out.push({ t, x: w.bbox.x0 / W, y: yb / H, w: (w.bbox.x1 - w.bbox.x0) / W, h: lh / H });
          }
        }
      }
    }
    return out;
  } finally {
    progressCb = null;
  }
}

/**
 * Vorhandenen Text einer PDF-Seite (pdf.js) im selben Format liefern – oder null, wenn die Seite
 * (fast) keinen Text hat (dann OCR verwenden).
 */
export async function pdfPageText(page) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((it) => it.str && it.str.trim());
  const chars = items.reduce((s, it) => s + it.str.trim().length, 0);
  if (chars < 20) return null;
  return items.map((it) => {
    const [a, b, c, d, e, f] = it.transform;
    const [vx, vy] = vp.convertToViewportPoint(e, f);
    const size = Math.hypot(c, d) || Math.hypot(a, b) || 10;
    return {
      t: it.str.trim(),
      x: vx / vp.width,
      y: vy / vp.height,
      w: Math.max(0, it.width) / vp.width,
      h: size / vp.height,
    };
  });
}

// ---------- Textebene in die PDF schreiben ----------
export async function embedOcrFont(doc) {
  return doc.embedFont(StandardFonts.Helvetica);
}

const encCache = new Map();
function cleanText(font, text) {
  let s = '';
  for (const ch of text) {
    let ok = encCache.get(ch);
    if (ok === undefined) {
      try { font.encodeText(ch); ok = true; } catch { ok = false; }
      encCache.set(ch, ok);
    }
    if (ok) s += ch;
  }
  return s;
}

// Legt die Wörter unsichtbar (Text-Rendermodus 3) auf die Seite: suchbar und markierbar, aber nicht sichtbar.
export function addTextLayer(pdfPage, font, words) {
  if (!words || !words.length) return;
  const { width: W, height: H } = pdfPage.getSize();
  const key = pdfPage.node.newFontDictionary(font.name, font.ref);
  const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
  for (const wd of words) {
    const text = cleanText(font, wd.t);
    if (!text) continue;
    const size = Math.max(1, wd.h * H);
    const target = wd.w * W;
    const natural = font.widthOfTextAtSize(text, size);
    const tz = natural > 0 && target > 0 ? Math.min(1000, Math.max(5, (target / natural) * 100)) : 100;
    ops.push(
      setFontAndSize(key, size),
      PDFOperator.of(PDFOperatorNames.SetTextHorizontalScaling, [PDFNumber.of(Math.round(tz * 10) / 10)]),
      setTextMatrix(1, 0, 0, 1, Math.round(wd.x * W * 100) / 100, Math.round((H - wd.y * H) * 100) / 100),
      showText(font.encodeText(text + ' ')),
    );
  }
  ops.push(endText(), popGraphicsState());
  pdfPage.pushOperators(...ops);
}
