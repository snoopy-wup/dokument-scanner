// Ordner-Verwaltung: Standardordner + die letzten 5 anderen Ordner.
// Ordner-"Handles" (Zugriffsrechte auf einen Ordner) werden in IndexedDB gespeichert,
// damit sie nach einem Neustart der App wieder zur Verfügung stehen.

const DB_NAME = 'pdf-verkleinerer';
const STORE = 'kv';
const MAX_RECENT = 5;

export const foldersSupported = 'showDirectoryPicker' in window;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kvGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kvSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    if (value === undefined || value === null) tx.objectStore(STORE).delete(key);
    else tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function same(a, b) {
  if (!a || !b) return false;
  try { return await a.isSameEntry(b); } catch { return false; }
}

export const folders = {
  defaultDir: null, // FileSystemDirectoryHandle | null
  recent: [],       // FileSystemDirectoryHandle[] (ohne den Standardordner), neuester zuerst

  async load() {
    if (!foldersSupported) return;
    try {
      this.defaultDir = (await kvGet('defaultDir')) || null;
      this.recent = (await kvGet('recentDirs')) || [];
    } catch (e) { console.warn('Ordner konnten nicht geladen werden', e); }
  },

  async save() {
    await kvSet('defaultDir', this.defaultDir);
    await kvSet('recentDirs', this.recent);
  },

  // Ordner als zuletzt benutzt vormerken (nach vorne, ohne Duplikate, max. 5, nicht der Standardordner)
  async touch(dir) {
    if (await same(dir, this.defaultDir)) return;
    const rest = [];
    for (const d of this.recent) if (!(await same(d, dir))) rest.push(d);
    this.recent = [dir, ...rest].slice(0, MAX_RECENT);
    await this.save();
  },

  async setDefault(dir) {
    const old = this.defaultDir;
    this.defaultDir = dir;
    // neuer Standard raus aus "zuletzt", alter Standard rein
    const rest = [];
    for (const d of this.recent) if (!(await same(d, dir))) rest.push(d);
    this.recent = rest;
    await this.save();
    if (old && !(await same(old, dir))) await this.touch(old);
  },

  async clearDefault() {
    const old = this.defaultDir;
    this.defaultDir = null;
    await this.save();
    if (old) await this.touch(old);
  },

  async pick(startIn) {
    const opts = { id: 'pdf-ordner', mode: 'readwrite' };
    if (startIn) opts.startIn = startIn;
    return window.showDirectoryPicker(opts);
  },
};

// Schreibrecht für einen Ordner sicherstellen (fragt ggf. einmal nach)
export async function ensureWritable(dir) {
  const o = { mode: 'readwrite' };
  if ((await dir.queryPermission(o)) === 'granted') return true;
  return (await dir.requestPermission(o)) === 'granted';
}

async function exists(dir, name) {
  try { await dir.getFileHandle(name); return true; } catch { return false; }
}

// Datei in einen Ordner schreiben. Existiert der Name schon, wird gefragt bzw. "(2)" angehängt.
export async function writeIntoDir(dir, file) {
  let name = file.name;
  if (await exists(dir, name)) {
    if (!confirm(`„${name}“ gibt es im Ordner „${dir.name}“ schon.\n\nOK = überschreiben\nAbbrechen = als neue Datei mit Nummer speichern`)) {
      const base = name.replace(/\.pdf$/i, '');
      let i = 2;
      while (await exists(dir, `${base} (${i}).pdf`)) i++;
      name = `${base} (${i}).pdf`;
    }
  }
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(file);
  await w.close();
  return name;
}
