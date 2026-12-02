

// =========================================================================
// YOJAN STUDIO CUSTOM SOUNDBOARD - SERVICE WORKER
// Acts as the backend (library, files, uploads, export data) and the offline cache.
// Audio lives in IndexedDB inside the app. Bump CACHE_VERSION on every release.
// =========================================================================
try { importScripts('./js/version.js'); } catch (e) { try { importScripts('./version.js'); } catch (e2) {} }
const CACHE_VERSION = (typeof APP_VERSION !== 'undefined' && APP_VERSION) ? APP_VERSION : 'v4.17.2';
const SHELL_CACHE = 'yojan-shell-' + CACHE_VERSION;
const SHELL_FILES = [
  './', './index.html', './app.html',
  './js/manifest.json', './js/version.js', './manifest.json', './version.js',
  './js/jszip.min.js', './js/chart.umd.min.js', './js/PptxViewJS.min.js',
  './js/pdf.min.js', './js/pdf.worker.min.js',
  './assets/icon-192.png', './assets/icon-512.png', './assets/signature.png',
  './assets/mx-grain.png', './assets/mx-platter.png', './assets/mx-vinyl.png', './assets/mx-sheen.png',
  './assets/mx-arm-base.png', './assets/mx-arm.png', './assets/mx-fader-cap.png',
  './assets/mx-icon-audio.png', './assets/mx-icon-folder.png', './assets/mx-icon-video.png',
  './icon-192.png', './icon-512.png', './signature.png'
];
const DB_NAME = 'yojan-soundboard';
const DB_VERSION = 1;
const AUDIO_EXTS = ['mp3','wav','ogg','oga','m4a','m4r','aac','flac','opus','wma','aiff','aif','amr','mp2','mpa','mpr','3ga','caf','mid','midi'];
const VIDEO_EXTS = ['mp4','mov','webm','mkv','m4v','3gp','3g2','avi','wmv','flv','f4v','ts','mts','m2ts','mpeg','mpg','ogv'];
const IMAGE_EXTS = ['jpg','jpeg','png','gif','webp','bmp','avif','ico','svg'];
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// ---------- lifecycle ----------
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  // The page asks which version is running, so the QR settings can show it
  if (event.data && event.data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: CACHE_VERSION });
  }
});
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const c = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL_FILES.map(async (f) => {
      try {
        // Bypass browser HTTP cache so updated HTML and mx-*.png files always land cleanly
        const res = await fetch(new Request(f, { cache: 'reload' }));
        if (res && res.ok) await c.put(f, res);
      } catch (e) {
        try { await c.add(f); } catch (err) {}
      }
    }));
  })());
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('yojan-shell-') && n !== SHELL_CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

// ---------- routing ----------
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.searchParams.has('action')) { event.respondWith(handleAction(event.request, url)); return; }
  if (url.pathname.includes('/mp3/')) { event.respondWith(serveAudio(event.request, url)); return; }
  if (event.request.method === 'GET' && event.request.mode === 'navigate') { event.respondWith(pageNetworkFirst(event.request)); return; }
  // Serve static shell assets (PNGs, manifest, version.js) from cache so the UI works 100% offline.
  // Requests with query strings (e.g. version.js?v=...) bypass cache so live update checks stay accurate.
  if (event.request.method === 'GET' && !url.search) { event.respondWith(assetCacheFirst(event.request)); }
});

async function assetCacheFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (e) {
    return new Response('', { status: 503 });
  }
}

async function pageNetworkFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(req.url);
  const key = url.origin + url.pathname.replace(/\/$/, '/index.html');
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) cache.put(key, res.clone());
    return res;
  } catch (e) {
    return (await cache.match(key)) || (await cache.match(new URL('./index.html', self.registration.scope).href)) ||
      new Response('Offline and no saved copy yet. Open the page once while online.', { status: 503 });
  }
}

// ---------- IndexedDB ----------
let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('files', { keyPath: 'rel' });     // file index (no audio data)
        d.createObjectStore('blobs');                          // audio data, key = rel path
        d.createObjectStore('folders', { keyPath: 'path' });  // folders, including empty ones
        d.createObjectStore('meta', { keyPath: 'rel' });      // volume and trim per file
        d.createObjectStore('parts');                          // upload chunks while uploading
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).then(async (d) => {
      await putRaw(d, 'folders', { path: 'qrcode' });         // QR landing folder always exists
      return d;
    });
  }
  return dbPromise;
}
function request(store, mode, fn) {
  return openDb().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
function putRaw(d, store, value, key) {
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readwrite');
    key === undefined ? t.objectStore(store).put(value) : t.objectStore(store).put(value, key);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}
const getAll = (s) => request(s, 'readonly', (o) => o.getAll());
const getOne = (s, k) => request(s, 'readonly', (o) => o.get(k));
const put = (s, v, k) => request(s, 'readwrite', (o) => (k === undefined ? o.put(v) : o.put(v, k)));
const del = (s, k) => request(s, 'readwrite', (o) => o.delete(k));

// ---------- path helpers ----------
const dirOf = (rel) => (rel.indexOf('/') >= 0 ? rel.slice(0, rel.lastIndexOf('/')) : '');
const baseOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
const extOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };
const stemOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(0, i) : name; };
const srcFor = (rel) => 'mp3/' + rel.split('/').map(encodeURIComponent).join('/');
function relFromSrc(src) {
  const raw = String(src || '').replace(/^mp3\//, '');
  return raw.split('/').map((p) => { try { return decodeURIComponent(p); } catch (e) { return p; } }).join('/');
}
function ancestors(folder) {
  const out = []; const parts = folder.split('/');
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(0, i + 1).join('/'));
  return out;
}
function cleanNameForFs(raw) {
  return String(raw || '').replace(/[^\p{L}\p{N}\s\-_.()\[\]&]+/gu, '').replace(/^[\s.]+|[\s.]+$/g, '');
}
function sanitizeRelFolder(raw) {
  const trimmed = String(raw || '').replace(/^[\/\s\\]+|[\/\s\\]+$/g, '');
  if (trimmed === '') return '';
  const clean = [];
  for (const part of trimmed.split('/')) {
    const p = cleanNameForFs(part);
    if (p === '' || p === '.' || p === '..') return null;
    clean.push(p);
  }
  return clean.join('/');
}
const clampRound = (v, lo, hi) => Math.round(Math.max(lo, Math.min(hi, v)) * 1000) / 1000;

async function folderExists(path) {
  if (path === '') return true;
  if (await getOne('folders', path)) return true;
  const files = await getAll('files');
  return files.some((f) => f.folder === path || f.folder.startsWith(path + '/'));
}
async function ensureFolders(folder) {
  if (!folder) return;
  for (const p of ancestors(folder)) await put('folders', { path: p });
}

// Runs several writes in ONE IndexedDB transaction: either all of them land or none do.
function txWrite(stores, fn) {
  return openDb().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(stores, 'readwrite');
    fn((name) => t.objectStore(name));
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// Moves a whole folder tree (files, empty folders, meta) from oldPath to newPath, atomically
async function moveTree(oldPath, newPath) {
  const files = (await getAll('files')).filter((f) => f.rel.indexOf(oldPath + '/') === 0);
  const moving = [];
  for (const f of files) {
    moving.push({ f, blob: await getOne('blobs', f.rel), meta: await getOne('meta', f.rel) });
  }
  const folders = (await getAll('folders')).filter((fo) => fo.path === oldPath || fo.path.indexOf(oldPath + '/') === 0);
  await txWrite(['files', 'blobs', 'meta', 'folders'], (store) => {
    for (const { f, blob, meta } of moving) {
      const newRel = newPath + f.rel.slice(oldPath.length);
      store('files').delete(f.rel); store('blobs').delete(f.rel); store('meta').delete(f.rel);
      store('files').put({ ...f, rel: newRel, folder: dirOf(newRel), name: baseOf(newRel) });
      store('blobs').put(blob, newRel);
      if (meta) store('meta').put({ ...meta, rel: newRel });
    }
    for (const fo of folders) store('folders').delete(fo.path);
    for (const fo of folders) store('folders').put({ path: newPath + fo.path.slice(oldPath.length) });
    for (const p of ancestors(newPath)) store('folders').put({ path: p });
  });
}

// ---------- JSON helper ----------
const json = (obj) => new Response(JSON.stringify(obj), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const fail = (msg) => json({ ok: false, error: msg });

// ---------- actions ----------

// One-time move of the old "new" folder to "qrcode". Runs before the first action.
async function migrateNewToQrcode() {
  const files = (await getAll('files')).filter((f) => f.folder === 'new' || f.folder.indexOf('new/') === 0);
  const folders = (await getAll('folders')).filter((fo) => fo.path === 'new' || fo.path.indexOf('new/') === 0);
  if (files.length === 0 && folders.length === 0) return;
  const plan = [];
  for (const f of files) {
    const newFolder = 'qrcode' + f.folder.slice(3);
    plan.push({ f, newFolder, newRel: newFolder + '/' + f.name, blob: await getOne('blobs', f.rel), meta: await getOne('meta', f.rel) });
  }
  await txWrite(['files', 'blobs', 'meta', 'folders'], (store) => {
    for (const x of plan) { store('files').delete(x.f.rel); store('blobs').delete(x.f.rel); store('meta').delete(x.f.rel); }
    for (const x of plan) {
      store('files').put({ ...x.f, rel: x.newRel, folder: x.newFolder });
      if (x.blob) store('blobs').put(x.blob, x.newRel);
      if (x.meta) store('meta').put({ ...x.meta, rel: x.newRel });
    }
    for (const fo of folders) store('folders').delete(fo.path);
    for (const fo of folders) store('folders').put({ path: 'qrcode' + fo.path.slice(3) });
    store('folders').put({ path: 'qrcode' });
  });
}
let migrationPromise = null;
function ensureMigrated() { if (!migrationPromise) migrationPromise = migrateNewToQrcode(); return migrationPromise; }

async function handleAction(req, url) {
  await ensureMigrated();
  const action = url.searchParams.get('action');
  try {
    if (action === 'list') return json(await listLibrary());
    if (action === 'net_info') return json({ ip: '', uploadUrl: '' });
    if (action === 'beat_push') return json({ ok: true });
    if (action === 'beat_pull') return json({ playing: false, bass: 0, hue: 24, bars: [] });
    if (action === 'upload_chunk') return json(await uploadChunk(req, url));

    if (req.method !== 'POST') return fail('POST method required.');
    const p = (await req.json().catch(() => null)) || {};
    switch (action) {
      case 'edit': return json(await editFile(p));
      case 'delete': return json(await deleteFile(p));
      case 'move': return json(await moveFile(p));
      case 'copy': return json(await copyFile(p));
      case 'folder_copy': return json(await folderCopy(p));
      case 'folder_new': return json(await folderNew(p));
      case 'folder_rename': return json(await folderRename(p));
      case 'folder_move': return json(await folderMove(p));
      case 'folder_delete': return json(await folderDelete(p));
      default: return fail('Unknown action.');
    }
  } catch (e) {
    return fail('Storage error: ' + (e && e.message ? e.message : e));
  }
}

async function listLibrary() {
  const files = await getAll('files');
  const folderRecs = await getAll('folders');
  const metaRecs = await getAll('meta');
  const folderSet = new Set();
  const counts = {};
  for (const r of folderRecs) ancestors(r.path).forEach((p) => folderSet.add(p));
  for (const f of files) {
    if (f.folder) ancestors(f.folder).forEach((p) => folderSet.add(p));
    counts[f.folder] = (counts[f.folder] || 0) + 1;
  }
  const items = files.map((f) => {
    const lx = String(f.ext || '').toLowerCase();
    return {
      name: stemOf(f.name),
      ext: lx ? lx.toUpperCase() : 'FILE',
      isAudio: AUDIO_EXTS.indexOf(lx) >= 0,
      isVideo: VIDEO_EXTS.indexOf(lx) >= 0,
      isImage: IMAGE_EXTS.indexOf(lx) >= 0,
      folder: f.folder,
      src: srcFor(f.rel),
      mtime: f.mtime || 0,
      size: f.size || 0,
    };
  }).sort((a, b) => collator.compare(a.name, b.name));
  const folders = Array.from(folderSet).map((path) => ({ path, name: baseOf(path), count: counts[path] || 0 }))
    .sort((a, b) => (a.path === 'qrcode' ? -1 : b.path === 'qrcode' ? 1 : collator.compare(a.path, b.path)));
  const meta = {};
  for (const m of metaRecs) meta[m.rel] = { vol: m.vol, ts: m.ts, te: m.te };
  return { exists: true, files: items, folders, totalFiles: items.length, meta };
}

async function uploadChunk(req, url) {
  const id = (url.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const chunk = parseInt(url.searchParams.get('chunk') || '-1', 10);
  const total = parseInt(url.searchParams.get('total') || '0', 10);
  const origName = baseOf(url.searchParams.get('name') || '');
  const mime = (url.searchParams.get('mime') || '').toLowerCase().trim();
  const folderRaw = sanitizeRelFolder(url.searchParams.get('folder') || '');
  if (folderRaw === null) return fail('Invalid target folder.');
  // No folder given (QR guest uploads) goes to qrcode. An empty folder means the real root (All).
  const folder = url.searchParams.has('folder') ? folderRaw : 'qrcode';
  if (id === '' || chunk < 0 || total <= 0 || chunk >= total || origName === '') return fail('Invalid chunk parameters.');
  const ext = extOf(origName);

  const data = await req.arrayBuffer();
  await put('parts', data, id + '|' + chunk);
  if (chunk < total - 1) return { ok: true, done: false, chunk };

  const buffers = [];
  for (let i = 0; i < total; i++) {
    const part = await getOne('parts', id + '|' + i);
    if (!part) { for (let j = 0; j < total; j++) await del('parts', id + '|' + j); return fail('Missing upload part.'); }
    buffers.push(part);
  }
  for (let i = 0; i < total; i++) await del('parts', id + '|' + i);

  let stem = cleanNameForFs(stemOf(origName));
  if (stem === '') stem = 'file_' + Date.now();
  const suffix = ext || '';
  const dotExt = suffix ? '.' + suffix : '';
  const prefix = folder ? folder + '/' : '';
  let finalName = stem + dotExt;
  let n = 1;
  while (await getOne('files', prefix + finalName)) { finalName = stem + ' (' + n + ')' + dotExt; n++; }
  const rel = prefix + finalName;
  const blob = new Blob(buffers, { type: mime || guessMime(suffix) });
  await ensureFolders(folder);
  await put('files', { rel, name: finalName, folder, ext: suffix, mtime: Date.now(), size: blob.size });
  await put('blobs', blob, rel);
  return { ok: true, done: true, savedAs: finalName };
}

async function editFile(p) {
  const rel = relFromSrc(p.src);
  const rec = await getOne('files', rel);
  if (!rec) return fail('Original file not found.');
  let newRel = rel;
  let cleanName = stemOf(rec.name);
  const rawNew = String(p.newName || '').trim();
  if (rawNew !== '') {
    cleanName = cleanNameForFs(rawNew);
    if (cleanName === '') return fail('Please enter a valid file name.');
    const fname = rec.ext ? cleanName + '.' + rec.ext : cleanName;
    newRel = (rec.folder ? rec.folder + '/' : '') + fname;
    if (newRel !== rel) {
      if (await getOne('files', newRel)) return fail('A file with that name already exists.');
      const blob = await getOne('blobs', rel);
      await del('files', rel); await del('blobs', rel);
      await put('files', { ...rec, rel: newRel, name: fname });
      await put('blobs', blob, newRel);
    }
  }
  const old = await getOne('meta', rel);
  let entry = (await getOne('meta', newRel)) || old || {};
  if (newRel !== rel) await del('meta', rel);
  if (p.baseVol !== undefined && p.baseVol !== null) entry.vol = clampRound(Number(p.baseVol), 0, 2);
  if (p.trimStart !== undefined && p.trimStart !== null) entry.ts = clampRound(Number(p.trimStart), 0, 86400);
  if (p.trimEnd !== undefined && p.trimEnd !== null) entry.te = clampRound(Number(p.trimEnd), 0, 86400);
  if (entry.vol === undefined) entry.vol = 1;
  if (entry.ts === undefined) entry.ts = 0;
  if (entry.te === undefined) entry.te = 0;
  const saved = { rel: newRel, vol: entry.vol, ts: entry.ts, te: entry.te };
  await put('meta', saved);
  return { ok: true, oldSrc: p.src, newSrc: srcFor(newRel), newName: cleanName, meta: { vol: saved.vol, ts: saved.ts, te: saved.te } };
}

async function deleteFile(p) {
  const rel = relFromSrc(p.src);
  if (!(await getOne('files', rel))) return fail('File not found.');
  await del('files', rel); await del('blobs', rel); await del('meta', rel);
  return { ok: true, deletedSrc: p.src };
}

async function moveFile(p) {
  const rel = relFromSrc(p.src);
  const rec = await getOne('files', rel);
  if (!rec) return fail('Original file not found.');
  const target = sanitizeRelFolder(p.folder || '');
  if (target === null) return fail('Invalid folder name.');
  if (target !== '' && !(await folderExists(target))) return fail('Target folder does not exist.');
  const dest = target === '' ? rec.name : target + '/' + rec.name;
  if (dest === rel) return { ok: true, newSrc: p.src };
  if (await getOne('files', dest)) return fail('A file with that name already exists in that folder.');
  const blob = await getOne('blobs', rel);
  const meta = await getOne('meta', rel);
  await del('files', rel); await del('blobs', rel); await del('meta', rel);
  await put('files', { ...rec, rel: dest, folder: target });
  await put('blobs', blob, dest);
  if (meta) await put('meta', { ...meta, rel: dest });
  return { ok: true, oldSrc: p.src, newSrc: srcFor(dest), folder: target };
}

async function folderNew(p) {
  const folder = sanitizeRelFolder(p.folder || '');
  if (folder === null || folder === '') return fail('Enter a valid folder name.');
  if (await folderExists(folder)) return fail('That folder already exists.');
  await ensureFolders(folder);
  return { ok: true, folder };
}

async function folderRename(p) {
  if (String(p.folder || '') === 'qrcode') return fail('The "qrcode" folder cannot be renamed.');
  const old = sanitizeRelFolder(p.folder || '');
  if (old === null || old === '') return fail('Folder not found.');
  if (!(await folderExists(old))) return fail('Folder not found.');
  const leaf = cleanNameForFs(p.newName || '');
  if (leaf === '') return fail('Enter a valid folder name.');
  const parent = dirOf(old);
  const nf = parent ? parent + '/' + leaf : leaf;
  if (nf === old) return { ok: true, folder: nf };
  if (await folderExists(nf)) return fail('A folder with that name already exists.');
  await moveTree(old, nf);
  return { ok: true, oldFolder: old, newFolder: nf };
}

async function folderMove(p) {
  const folder = sanitizeRelFolder(p.folder || '');
  if (folder === null || folder === '') return fail('Invalid folder.');
  const parent = sanitizeRelFolder(p.parent || '');
  if (parent === null) return fail('Invalid destination folder.');
  if (!(await folderExists(folder))) return fail('Folder not found.');
  if (parent === folder || parent.indexOf(folder + '/') === 0) return fail('Cannot move a folder inside itself.');
  const leaf = baseOf(folder);
  const nf = parent === '' ? leaf : parent + '/' + leaf;
  if (nf === folder) return { ok: true, oldFolder: folder, newFolder: nf };
  if (await folderExists(nf)) return fail('A folder with that name already exists there.');
  await ensureFolders(parent);
  await moveTree(folder, nf);
  return { ok: true, oldFolder: folder, newFolder: nf };
}

async function folderDelete(p) {
  if (String(p.folder || '') === 'qrcode') return fail('The "qrcode" folder cannot be deleted.');
  const folder = sanitizeRelFolder(p.folder || '');
  if (folder === null || folder === '') return fail('Invalid folder.');
  if (!(await folderExists(folder))) return fail('Folder not found.');
  const files = (await getAll('files')).filter((f) => f.rel.indexOf(folder + '/') === 0);
  const folders = (await getAll('folders')).filter((fo) => fo.path === folder || fo.path.indexOf(folder + '/') === 0);
  await txWrite(['files', 'blobs', 'meta', 'folders'], (store) => {
    for (const f of files) { store('files').delete(f.rel); store('blobs').delete(f.rel); store('meta').delete(f.rel); }
    for (const fo of folders) store('folders').delete(fo.path);
  });
  return { ok: true, folder };
}

// ---------- audio playback (Range-capable, from IndexedDB) ----------
// Name for a copied file inside a folder: name.mp3, then name(1).mp3, name(2).mp3 ...
async function uniqueFileRel(folder, stem, ext) {
  const prefix = folder ? folder + '/' : '';
  const suffix = ext ? '.' + ext : '';
  let n = 0;
  let candidate = prefix + stem + suffix;
  while (await getOne('files', candidate)) { n++; candidate = prefix + stem + '(' + n + ')' + suffix; }
  return candidate;
}

// Name for a copied folder inside a parent: folder, then folder(1), folder(2) ...
async function uniqueFolderPath(parent, name) {
  const prefix = parent ? parent + '/' : '';
  let n = 0;
  let candidate = prefix + name;
  while (await folderExists(candidate)) { n++; candidate = prefix + name + '(' + n + ')'; }
  return candidate;
}

async function copyFile(p) {
  const rel = relFromSrc(p.src);
  const rec = await getOne('files', rel);
  if (!rec) return fail('Original file not found.');
  const target = sanitizeRelFolder(p.folder || '');
  if (target === null) return fail('Invalid folder name.');
  if (target !== '' && !(await folderExists(target))) return fail('Target folder does not exist.');
  const blob = await getOne('blobs', rel);
  if (!blob) return fail('Audio data not found.');
  const meta = await getOne('meta', rel);
  const newRel = await uniqueFileRel(target, stemOf(rec.name), rec.ext);
  const newRec = { ...rec, rel: newRel, folder: target, name: baseOf(newRel), mtime: Date.now() };
  await txWrite(['files', 'blobs', 'meta'], (store) => {
    store('files').put(newRec);
    store('blobs').put(blob, newRel);
    if (meta) store('meta').put({ ...meta, rel: newRel });
  });
  return { ok: true, src: srcFor(newRel), newName: stemOf(newRec.name), folder: target };
}

async function folderCopy(p) {
  const folder = sanitizeRelFolder(p.folder || '');
  if (folder === null || folder === '') return fail('Invalid folder.');
  if (!(await folderExists(folder))) return fail('Folder not found.');
  const target = sanitizeRelFolder(p.target || '');
  if (target === null) return fail('Invalid destination.');
  if (target !== '' && !(await folderExists(target))) return fail('Destination folder not found.');
  if (target === folder || target.indexOf(folder + '/') === 0) return fail('A folder cannot be copied into itself.');

  const newRoot = await uniqueFolderPath(target, baseOf(folder));
  const files = (await getAll('files')).filter((f) => f.folder === folder || f.folder.indexOf(folder + '/') === 0);
  const folders = (await getAll('folders')).filter((fo) => fo.path === folder || fo.path.indexOf(folder + '/') === 0);
  const plan = [];
  for (const f of files) {
    const blob = await getOne('blobs', f.rel);
    if (!blob) continue;
    plan.push({ f, blob, meta: await getOne('meta', f.rel), newFolder: newRoot + f.folder.slice(folder.length) });
  }
  await txWrite(['files', 'blobs', 'meta', 'folders'], (store) => {
    for (const fo of folders) store('folders').put({ path: newRoot + fo.path.slice(folder.length) });
    for (const x of plan) {
      const newRel = (x.newFolder ? x.newFolder + '/' : '') + x.f.name;
      store('files').put({ ...x.f, rel: newRel, folder: x.newFolder, mtime: Date.now() });
      store('blobs').put(x.blob, newRel);
      if (x.meta) store('meta').put({ ...x.meta, rel: newRel });
    }
    for (const anc of ancestors(newRoot)) store('folders').put({ path: anc });
  });
  return { ok: true, folder: newRoot };
}

function guessMime(ext) {
  const map = {
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4',
    aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg', wma: 'audio/x-ms-wma',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', mkv: 'video/x-matroska',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon',
    pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12', ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow', ppsm: 'application/vnd.ms-powerpoint.slideshow.macroEnabled.12', potx: 'application/vnd.openxmlformats-officedocument.presentationml.template', potm: 'application/vnd.ms-powerpoint.template.macroEnabled.12'
  };
  return map[String(ext || '').toLowerCase()] || 'application/octet-stream';
}
async function serveAudio(req, url) {
  const idx = url.pathname.indexOf('/mp3/');
  const rel = url.pathname.slice(idx + 5).split('/').map((p) => { try { return decodeURIComponent(p); } catch (e) { return p; } }).join('/');
  const blob = await getOne('blobs', rel);
  if (!blob) return new Response('Not found', { status: 404 });
  const type = blob.type || guessMime(extOf(baseOf(rel)));
  const range = req.headers.get('range');
  const size = blob.size;
  if (!range) return new Response(blob, { headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  if (!m) return new Response(blob, { headers: { 'Content-Type': type } });
  let start, end;
  if (m[1] === '') { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
  else { start = parseInt(m[1], 10); end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1); }
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: { 'Content-Type': type, 'Content-Range': 'bytes ' + start + '-' + end + '/' + size, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' }
  });
}