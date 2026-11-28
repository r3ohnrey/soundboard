

// =========================================================================
// YOJAN STUDIO CUSTOM SOUNDBOARD - SERVICE WORKER
// Acts as the backend (library, files, uploads, export data) and the offline cache.
// Audio lives in IndexedDB inside the app. Bump CACHE_VERSION on every release.
// =========================================================================
const CACHE_VERSION = 'v4';
const SHELL_CACHE = 'yojan-shell-' + CACHE_VERSION;
const SHELL_FILES = ['./', './index.html', './app.html', './manifest.json', './icon-192.png', './icon-512.png'];
const DB_NAME = 'yojan-soundboard';
const DB_VERSION = 1;
const AUDIO_EXTS = ['mp3','wav','ogg','oga','m4a','m4r','aac','flac','opus','wma','aiff','aif','amr','mp2','mpa','mpr','3ga','caf','mid','midi'];
const VIDEO_EXTS = ['mp4','mov','webm','mkv','m4v','3gp','3g2','avi','wmv','flv','f4v','ts','mts','m2ts','mpeg','mpg','ogv'];
const ALLOWED_EXTS = AUDIO_EXTS.concat(VIDEO_EXTS);
const BLOCKED_EXTS = ['php','phtml','phar','html','htm','xhtml','svg','js','mjs','css','exe','bat','sh','py','pl'];
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// ---------- lifecycle ----------
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((c) => Promise.all(SHELL_FILES.map((f) => c.add(f).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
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
  if (event.request.method === 'GET' && event.request.mode === 'navigate') { event.respondWith(pageNetworkFirst(event.request)); }
});

async function pageNetworkFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(req.url);
  const key = url.origin + url.pathname.replace(/\/$/, '/index.html');
  try {
    const res = await fetch(req);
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
      await putRaw(d, 'folders', { path: 'new' });            // landing folder always exists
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

// Moves a whole folder tree (files, empty folders, meta) from oldPath to newPath
async function moveTree(oldPath, newPath) {
  const files = await getAll('files');
  for (const f of files) {
    if (f.rel.indexOf(oldPath + '/') !== 0) continue;
    const newRel = newPath + f.rel.slice(oldPath.length);
    const blob = await getOne('blobs', f.rel);
    const meta = await getOne('meta', f.rel);
    await del('files', f.rel); await del('blobs', f.rel); await del('meta', f.rel);
    await put('files', { ...f, rel: newRel, folder: dirOf(newRel), name: baseOf(newRel) });
    await put('blobs', blob, newRel);
    if (meta) await put('meta', { ...meta, rel: newRel });
  }
  const folders = await getAll('folders');
  for (const fo of folders) {
    if (fo.path === oldPath || fo.path.indexOf(oldPath + '/') === 0) {
      await del('folders', fo.path);
      await put('folders', { path: newPath + fo.path.slice(oldPath.length) });
    }
  }
  await ensureFolders(newPath);
}

// ---------- JSON helper ----------
const json = (obj) => new Response(JSON.stringify(obj), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const fail = (msg) => json({ ok: false, error: msg });

// ---------- actions ----------
async function handleAction(req, url) {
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
  const items = files.map((f) => ({
    name: stemOf(f.name),
    ext: f.ext ? f.ext.toUpperCase() : 'MEDIA',
    isVideo: VIDEO_EXTS.indexOf(f.ext) >= 0,
    folder: f.folder,
    src: srcFor(f.rel),
    mtime: f.mtime || 0,
  })).sort((a, b) => collator.compare(a.name, b.name));
  const folders = Array.from(folderSet).map((path) => ({ path, name: baseOf(path), count: counts[path] || 0 }))
    .sort((a, b) => (a.path === 'new' ? -1 : b.path === 'new' ? 1 : collator.compare(a.path, b.path)));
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
  const folder = folderRaw === '' ? 'new' : folderRaw;
  if (id === '' || chunk < 0 || total <= 0 || chunk >= total || origName === '') return fail('Invalid chunk parameters.');
  const ext = extOf(origName);
  const mediaMime = mime.indexOf('audio/') === 0 || mime.indexOf('video/') === 0;
  if (BLOCKED_EXTS.indexOf(ext) >= 0 || (ALLOWED_EXTS.indexOf(ext) < 0 && !mediaMime)) return fail('Only audio or video files are allowed.');

  const data = await req.arrayBuffer();
  await put('parts', data, id + '|' + chunk);
  if (chunk < total - 1) return { ok: true, done: false, chunk };

  const buffers = [];
  for (let i = 0; i < total; i++) {
    const part = await getOne('parts', id + '|' + i);
    if (!part) return fail('Missing upload part.');
    buffers.push(part);
  }
  for (let i = 0; i < total; i++) await del('parts', id + '|' + i);

  let stem = cleanNameForFs(stemOf(origName));
  if (stem === '') stem = 'media_' + Date.now();
  const suffix = ext || 'mp3';
  let finalName = stem + '.' + suffix;
  let n = 1;
  while (await getOne('files', folder + '/' + finalName)) { finalName = stem + ' (' + n + ').' + suffix; n++; }
  const rel = folder + '/' + finalName;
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
  const folder = sanitizeRelFolder(p.folder || '');
  if (folder === null || folder === '') return fail('Invalid folder.');
  if (!(await folderExists(folder))) return fail('Folder not found.');
  const files = await getAll('files');
  for (const f of files) {
    if (f.rel.indexOf(folder + '/') === 0) { await del('files', f.rel); await del('blobs', f.rel); await del('meta', f.rel); }
  }
  const folders = await getAll('folders');
  for (const fo of folders) {
    if (fo.path === folder || fo.path.indexOf(folder + '/') === 0) await del('folders', fo.path);
  }
  return { ok: true, folder };
}

// ---------- audio playback (Range-capable, from IndexedDB) ----------
function guessMime(ext) {
  const map = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
  return map[ext] || 'application/octet-stream';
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
