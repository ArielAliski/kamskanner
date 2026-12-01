'use strict';
(() => {
  // Shown in backups and the settings sheet. Keep in step with CACHE in sw.js.
  const APP_VERSION = 'v4';

  /* ---------- tiny helpers ---------- */
  const $ = s => document.querySelector(s);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const dbg = (...a) => { if (window.DBG) window.DBG.log(...a); };

  function getSet(k, d) { try { const v = localStorage.getItem('scn_' + k); return v == null ? d : v; } catch { return d; } }
  function setSet(k, v) { try { localStorage.setItem('scn_' + k, v); } catch { /* ignore */ } }

  let toastTimer;
  // A short message. With `action` ({label, run}) it shows a button (e.g. Undo) and stays a little longer.
  function toast(msg, ms = 3800, action) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('act', !!action);
    if (action) {
      const b = document.createElement('button');
      b.textContent = action.label;
      b.onclick = () => { t.classList.remove('on'); clearTimeout(toastTimer); action.run(); };
      t.appendChild(b);
      ms = Math.max(ms, 6500);
    }
    t.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), ms);
  }
  // The busy overlay. Pass onStop to show a Stop button (it stays until busy(false)).
  function busy(on, text, onStop) {
    $('#busy').hidden = !on; if (text) $('#busyText').textContent = text;
    const b = $('#busyStop');
    if (!on) { b.hidden = true; b.onclick = null; }
    else if (onStop) { b.hidden = false; b.onclick = onStop; }
  }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function defaultName() {
    const d = new Date();
    return `Scan ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}.${pad2(d.getMinutes())}`;
  }
  function fmtDate(ts) {
    try { return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
    catch { return new Date(ts).toString(); }
  }
  function fmtSize(b) {
    if (b > 1073741824) return (b / 1073741824).toFixed(1) + ' GB';
    return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
  }
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  function safeFile(n) { return (n || 'scan').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'scan'; }
  const isStandalone = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const isQuota = e => !!e && (e.name === 'QuotaExceededError' || /quota|space/i.test(e.message || ''));
  const errMsg = e => (e && (e.message || e.name)) || String(e);

  /* ---------- image helpers ---------- */
  function blobToImage(blob) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read that image')); };
      img.src = url;
    });
  }
  function drawScaled(src, sw, sh, maxDim) {
    const s = Math.min(1, maxDim / Math.max(sw, sh));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * s)); c.height = Math.max(1, Math.round(sh * s));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c;
  }
  function canvasToBlob(c, type, q) {
    return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Image encoding failed')), type, q));
  }
  function thumbOf(c) { return drawScaled(c, c.width, c.height, 260).toDataURL('image/jpeg', 0.7); }
  function rotateCanvas(c) { // 90° clockwise
    const r = document.createElement('canvas');
    r.width = c.height; r.height = c.width;
    const g = r.getContext('2d');
    g.translate(r.width, 0); g.rotate(Math.PI / 2); g.drawImage(c, 0, 0);
    return r;
  }
  async function fileToSrcBlob(file) { // normalise any photo to a <=2800px JPEG (also applies EXIF rotation)
    const img = await blobToImage(file);
    const c = drawScaled(img, img.naturalWidth, img.naturalHeight, 2800);
    return canvasToBlob(c, 'image/jpeg', 0.9);
  }

  /* ---------- storage (IndexedDB) ---------- */
  // App-level values (last backup time…) live in a reserved record of the `data` store, so no DB version
  // bump was needed. Doc ids are base36 and can never start with '_'.
  const APP_KEY = '_app';
  const DB = (() => {
    let dbp;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('scanner', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('data')) db.createObjectStore('data', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => { dbp = null; rej(r.error); };
    }));
    const p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const txDone = t => new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Save was cancelled')); });
    return {
      async listDocs() { const db = await open(); return p(db.transaction('docs').objectStore('docs').getAll()); },
      async countDocs() { const db = await open(); return p(db.transaction('docs').objectStore('docs').count()); },
      async getData(id) { const db = await open(); return p(db.transaction('data').objectStore('data').get(id)); },
      async save(meta, data) {
        const db = await open();
        const t = db.transaction(['docs', 'data'], 'readwrite');
        t.objectStore('docs').put(meta); t.objectStore('data').put(data);
        return txDone(t);
      },
      // Read back what was just written: both records exist and the page count matches.
      async verify(id, pageCount) {
        const db = await open();
        const t = db.transaction(['docs', 'data']);
        const [m, d] = await Promise.all([p(t.objectStore('docs').get(id)), p(t.objectStore('data').get(id))]);
        return !!m && !!d && Array.isArray(d.pages) && d.pages.length === pageCount && m.count === pageCount;
      },
      async getMeta(id) { const db = await open(); return p(db.transaction('docs').objectStore('docs').get(id)); },
      async remove(id) {
        const db = await open();
        const t = db.transaction(['docs', 'data'], 'readwrite');
        t.objectStore('docs').delete(id); t.objectStore('data').delete(id);
        return txDone(t);
      },
      // Change only the metadata record (e.g. move to / out of Recently Deleted). fn(meta) edits it in place.
      async updateMeta(id, fn) {
        const db = await open();
        const t = db.transaction('docs', 'readwrite'), st = t.objectStore('docs');
        const r = st.get(id);
        r.onsuccess = () => { if (r.result) { fn(r.result); st.put(r.result); } };
        return txDone(t);
      },
      /* Read-modify-write of one scan in a single transaction, so background work (OCR) can never overwrite
         changes saved meanwhile. fn(meta, data) edits both in place; return false to skip the write. */
      async update(id, fn) {
        const db = await open();
        const t = db.transaction(['docs', 'data'], 'readwrite');
        const ms = t.objectStore('docs'), ds = t.objectStore('data');
        const rm = ms.get(id), rd = ds.get(id);
        let m, d, n = 0;
        const both = () => {
          if (++n < 2 || !m || !d) return;
          if (fn(m, d) === false) return;
          ms.put(m); ds.put(d);
        };
        rm.onsuccess = () => { m = rm.result; both(); };
        rd.onsuccess = () => { d = rd.result; both(); };
        return txDone(t);
      },
      async getApp() { return (await this.getData(APP_KEY)) || { id: APP_KEY }; },
      async putApp(fields) {
        const cur = await this.getApp();
        const db = await open();
        const t = db.transaction('data', 'readwrite');
        t.objectStore('data').put({ ...cur, ...fields, id: APP_KEY });
        return txDone(t);
      },
    };
  })();

  /* ---------- state ---------- */
  const S = {
    doc: null,        // {id,name,created,updated,pages:[]}
    origin: 'pages',  // where to go after an edit: 'camera' | 'import' | 'pages'
    queue: [],        // imported files waiting to be edited
    edit: null,
    stream: null,
    meter: null,
    camPlay: '-',
    camStarting: false,
    camSize: null,    // size constraints of the current stream
    torchOK: false,   // the camera exposes a torch (light)
    focusTimer: null,
    camLowRes: false, // full resolution stalled this session, so 1080p is used
    working: false,   // a backup or restore is running     // last video.play() outcome (shown in the debug panel)
    view: 'library',
    sessionAdded: 0,  // pages added since ＋ Scan / ＋ Add page (for the "save a copy" prompt)
    cv: null,
    cvPromise: null,
    exp: null,        // export sheet state
    sheetSeq: 0, sheetCancel: null,
    persisted: null,  // navigator.storage.persisted() result
    backup: { at: 0, scans: 0, pages: 0 },
  };

  /* ---------- OpenCV loading (lazy, cached by the service worker) ---------- */
  function loadCV() {
    if (S.cvPromise) return S.cvPromise;
    S.cvPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'lib/opencv.js';
      s.onload = async () => {
        try {
          let m = window.cv;
          if (m instanceof Promise) m = await m;
          else if (!m.Mat) await new Promise(r => { m.onRuntimeInitialized = r; });
          S.cv = m;
          resolve();
        } catch (e) { S.cvPromise = null; reject(e); }
      };
      s.onerror = () => { S.cvPromise = null; reject(new Error('Could not load the scanning engine')); };
      document.head.appendChild(s);
    });
    return S.cvPromise;
  }

  /* ---------- OCR (Tesseract.js, vendored in lib/ocr, Indonesian + English) ----------
     Loaded on first use. Everything runs on the phone: the worker, the WASM core and the language files are all
     local files, cached by the service worker. Results are stored on the page:
       page.ocr = { text, words:[{t, b:[x0,y0,x1,y1]}], rev, at }   (word boxes normalised 0..1 to page.out)
     `rev` is the page.rev the text was read from; a result is dropped if the page changed meanwhile. */
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = src;
      s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }
  function loadOCR() {
    if (S.ocrPromise) return S.ocrPromise;
    S.ocrPromise = (async () => {
      if (!window.Tesseract) await loadScript('lib/ocr/tesseract.min.js');
      const base = new URL('lib/ocr/', location.href).href;
      const worker = await window.Tesseract.createWorker('ind+eng', 1, {
        workerPath: base + 'worker.min.js', corePath: base, langPath: base.replace(/\/$/, ''),
        workerBlobURL: false,  // a plain same-origin worker, so the service worker serves its files offline
        cacheMethod: 'none',   // the service worker already caches the language files; don't store them twice
        gzip: true,
      });
      await worker.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' });
      S.ocr = worker;
      return worker;
    })().catch(e => { S.ocrPromise = null; throw e; });
    return S.ocrPromise;
  }

  const rotBox = (b, k) => { const r = Smart.rotateRect({ x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] }, k); return [r.x, r.y, r.x + r.w, r.y + r.h].map(v => Math.round(v * 1e4) / 1e4); };

  async function ocrImage(blob) {
    const worker = await loadOCR();
    const img = await blobToImage(blob);
    const c = drawScaled(img, img.naturalWidth, img.naturalHeight, 2000);
    const { data } = await worker.recognize(c, {}, { text: true, blocks: true });
    const W = c.width, H = c.height, r4 = v => Math.round(v * 1e4) / 1e4;
    const words = Smart.wordsFromBlocks(data.blocks).map(w => ({ t: w.t, b: [r4(w.b[0] / W), r4(w.b[1] / H), r4(w.b[2] / W), r4(w.b[3] / H)] }));
    return { text: (data.text || '').trim(), words, at: Date.now() };
  }

  /* Read the text of every page of these scans that has none yet, saving after each page. Fields (receipt
     date/amount/place…) are worked out again for each scan; typed-in fields (fields.manual) are kept.
     Scans with a default name get a name from the receipt. Returns the number of pages read. */
  async function ocrDocs(ids, onProgress, shouldStop, onlyNew) {
    let done = 0;
    const jobs = [];
    for (const id of ids) {
      const pages = S.doc && S.doc.id === id ? S.doc.pages : ((await DB.getData(id)) || {}).pages || [];
      pages.forEach(p => {
        if (onlyNew && !p.rev) return;
        if (!p.ocr || (p.ocr.rev || null) !== (p.rev || null)) jobs.push({ id, pageId: p.id, rev: p.rev || null, out: p.out });
      });
    }
    const touched = new Set();
    for (let k = 0; k < jobs.length; k++) {
      if (shouldStop && shouldStop()) break;
      const j = jobs[k];
      if (onProgress) onProgress(k + 1, jobs.length);
      let res;
      try { res = await ocrImage(j.out); } catch (e) { dbg('ocr failed', e); throw e; }
      res.rev = j.rev;
      const apply = pages => {
        const p = pages.find(q => q.id === j.pageId && (q.rev || null) === j.rev);
        if (!p) return false;
        p.ocr = res; return true;
      };
      if (S.doc && S.doc.id === j.id) { if (apply(S.doc.pages)) { touched.add(j.id); await persist(); } }
      else await DB.update(j.id, (m, d) => { if (!apply(d.pages)) return false; Object.assign(m, metaOf({ ...m, pages: d.pages })); touched.add(j.id); });
      done++;
    }
    for (const id of touched) await refreshFields(id);
    return done;
  }

  /* Work out the receipt fields from the OCR text, per page (page.fields) and for the whole scan (doc.fields),
     keeping anything typed in (fields.manual), and save them. */
  async function refreshFields(id) {
    const upd = d => {
      const text = docText(d.pages);
      if (!text) return null;
      d.pages.forEach(p => {
        if (p.ocr && p.ocr.text && !(p.fields && p.fields.manual)) p.fields = { ...Smart.extractFields(p.ocr.text), auto: true };
      });
      if (!(d.fields && d.fields.manual)) d.fields = { ...Smart.extractFields(text), auto: true };
      if (Smart.isDefaultName(d.name)) {
        const per = pageReceipts(d.pages);
        const n = per.length >= 2 ? Smart.smartNameMulti(per.map(r => r.f)) : Smart.smartName(d.fields);
        if (n) d.name = n;
      }
      return d;
    };
    if (S.doc && S.doc.id === id) {
      const before = S.doc.name;
      upd(S.doc);
      await persist();
      if (S.view === 'pages') { $('#docName').value = S.doc.name; if (before !== S.doc.name) toast(`Named “${S.doc.name}” from the receipt`); }
      return;
    }
    await DB.update(id, (m, d) => {
      const doc = { ...m, pages: d.pages };
      if (!upd(doc)) return false;
      Object.assign(m, metaOf(doc));
    });
  }

  /* When a scan opens: quietly read the text of pages made with this version (they have a `rev`) that have none
     yet, if the setting is on. Older pages are read on request (Details, Expenses), not behind the user's back. */
  async function autoOcr(doc) {
    if (getSet('autoOcr', '1') !== '1' || !doc || S.ocrBusy) return;
    if (!doc.pages.some(p => p.rev && (!p.ocr || p.ocr.rev !== p.rev))) return;
    S.ocrBusy = true;
    const bar = $('#ocrStatus');
    try {
      await ocrDocs([doc.id], (i, n) => { if (S.doc && S.doc.id === doc.id && S.view === 'pages') { bar.hidden = false; bar.textContent = `Reading text… ${i} of ${n}`; } },
        () => !(S.doc && S.doc.id === doc.id) || S.view === 'camera' || S.view === 'edit', true);
    } catch (e) { dbg('auto OCR stopped', e); }
    finally { S.ocrBusy = false; bar.hidden = true; }
  }

  /* ---------- views ---------- */
  const VIEWS = ['library', 'camera', 'edit', 'pages', 'expenses', 'sign'];
  function show(name) {
    S.view = name;
    VIEWS.forEach(v => { $('#view-' + v).hidden = v !== name; });
    if (name !== 'camera' && name !== 'edit') stopCamera();
    else if (name === 'edit' && S.torchOK && torchWanted()) applyCam({}, false); // no light while editing
    closeSheet();
  }

  /* ---------- storage health / backup state ---------- */
  async function requestPersist() {
    try {
      if (!navigator.storage || !navigator.storage.persist) return;
      S.persisted = await navigator.storage.persisted();
      if (!S.persisted) S.persisted = await navigator.storage.persist();
    } catch (e) { dbg('persist failed', e); }
  }

  async function loadBackupState() {
    const b = { at: Number(getSet('lastBackupAt', '0')) || 0, scans: 0, pages: 0 };
    const [sc, pg] = getSet('lastBackupCounts', '0,0').split(',').map(Number);
    b.scans = sc || 0; b.pages = pg || 0;
    try {
      const r = await DB.getApp();
      if ((r.lastBackupAt || 0) > b.at) { b.at = r.lastBackupAt; b.scans = r.lastBackupScans || 0; b.pages = r.lastBackupPages || 0; }
    } catch (e) { dbg('getApp failed', e); }
    S.backup = b;
  }

  async function saveBackupState(at, scans, pages) {
    S.backup = { at, scans, pages };
    setSet('lastBackupAt', String(at)); setSet('lastBackupCounts', `${scans},${pages}`);
    try { await DB.putApp({ lastBackupAt: at, lastBackupScans: scans, lastBackupPages: pages }); }
    catch (e) { dbg('putApp failed', e); }
  }

  // Remember that this app has held scans, so an empty DB later can be recognised as data loss.
  async function noteDocCount() {
    try {
      const n = await DB.countDocs();
      setSet('docCount', String(n));
      if (n > 0) setSet('hadData', '1');
    } catch (e) { dbg('count failed', e); }
  }

  function saveErrorText(e) {
    return isQuota(e) ? 'Storage full: back up, then delete old scans.' : 'Could not save: ' + errMsg(e);
  }

  /* ---------- library ---------- */
  async function openLibrary() {
    S.doc = null; S.queue = [];
    show('library');
    let all = [], failed = false;
    try { all = await DB.listDocs(); } catch (e) { failed = true; toast('Storage unavailable: ' + errMsg(e), 6000); }
    // Recently Deleted: anything there for more than TRASH_DAYS is deleted for good now.
    const now = Date.now();
    for (const m of all.filter(m => Smart.trashExpired(m, now))) {
      try { await DB.remove(m.id); } catch (e) { dbg('purge failed', e); }
    }
    all = all.filter(m => !Smart.trashExpired(m, now));
    const docs = all.filter(m => !Smart.isTrashed(m)), trash = all.length - docs.length;
    docs.sort((a, b) => b.updated - a.updated);
    S.libDocs = docs;
    renderLibList();
    $('#emptyLib').hidden = docs.length > 0;
    $('#libSearch').hidden = docs.length < 4;
    $('#trashRow').hidden = !trash;
    $('#trashCount').textContent = trash;
    $('#installTip').hidden = isStandalone() || getSet('tipDismissed', '0') === '1';

    // Loss detection: the DB is empty but this app is known to have held scans. (Scans in Recently Deleted
    // count as held: they are still in the database.)
    if (all.length) { setSet('hadData', '1'); setSet('docCount', String(all.length)); }
    const lost = !failed && !all.length && getSet('hadData', '0') === '1' && Number(getSet('docCount', '0')) > 0;
    $('#lostPanel').hidden = !lost;
    if (lost) $('#emptyLib').hidden = true;

    const nudge = Backup.backupNudge(docs, S.backup.at, Date.now());
    $('#backupBanner').hidden = !nudge;
    if (nudge) {
      $('#backupBannerText').textContent = nudge.never
        ? `${plural(nudge.pending, 'scan')} not backed up yet.`
        : `${plural(nudge.pending, 'scan')} not backed up.`;
    }
    $('#lastBackup').textContent = S.backup.at
      ? `Last backup: ${fmtDate(S.backup.at)} (${plural(S.backup.scans, 'scan')})`
      : 'No backup yet';
  }

  // The scan list, filtered by the search box (name, receipt place/amount/date and OCR text).
  function renderLibList() {
    const q = ($('#libSearch').value || '').trim().toLowerCase();
    const list = $('#docList'); list.innerHTML = '';
    let shown = 0;
    for (const d of S.libDocs || []) {
      if (q) {
        const f = d.fields || {};
        const hay = [d.name, f.place, f.date, f.plate, f.amount != null ? String(f.amount) : '', d.text].join(' ').toLowerCase();
        if (!q.split(/\s+/).every(w => hay.includes(w))) continue;
      }
      shown++;
      const row = document.createElement('button');
      row.className = 'row'; row.dataset.id = d.id;
      row.innerHTML = '<img alt=""><div class="meta"><div class="name"></div><div class="sub"></div></div><span class="chev">›</span>';
      if (d.thumb) row.querySelector('img').src = d.thumb;
      row.querySelector('.name').textContent = d.name;
      const f = d.fields;
      const money = f && f.amount != null ? ` · ${Smart.formatAmount(f.amount, f.currency)}` : '';
      row.querySelector('.sub').textContent = `${plural(d.count, 'page')}${money} · ${fmtDate(d.updated)}`;
      list.appendChild(row);
    }
    $('#noMatch').hidden = !q || shown > 0;
  }

  /* ---------- recently deleted ----------
     Deleting a scan only marks it (`deletedAt`); it stays in the database for Smart.TRASH_DAYS days and can be
     put back. A deleted page becomes its own one-page entry there, remembering where it came from. */
  async function trashDoc(id) {
    await DB.updateMeta(id, m => { m.deletedAt = Date.now(); });
  }

  async function untrashDoc(id) {
    await DB.updateMeta(id, m => { delete m.deletedAt; delete m.fromDoc; delete m.fromIndex; m.updated = Date.now(); });
  }

  // Move page i of the open scan to Recently Deleted. The page is saved there first, then removed from the scan.
  async function trashPage(i) {
    const d = S.doc, p = d.pages[i]; if (!p) return;
    const now = Date.now();
    const t = { id: uid(), name: `${d.name} – page ${i + 1}`, created: now, updated: now, pages: [p],
      deletedAt: now, fromDoc: d.id, fromIndex: i };
    try {
      await DB.save(metaOf(t), { id: t.id, pages: [p] });
      if (!await DB.verify(t.id, 1)) throw new Error('could not be read back');
    } catch (e) { toast(saveErrorText(e), 6000); return; }
    d.pages.splice(i, 1);
    if (!await persist()) { d.pages.splice(i, 0, p); try { await DB.remove(t.id); } catch { /* ignore */ } renderGrid(); return; }
    renderGrid();
    toast(`Page ${i + 1} moved to Recently Deleted`, 0, { label: 'Undo', run: () => restoreTrashed(t.id, true) });
  }

  // Put a Recently Deleted entry back: a single page goes back into its scan (if that scan still exists),
  // anything else becomes a normal scan again.
  async function restoreTrashed(id, quiet) {
    try {
      const meta = await DB.getMeta(id);
      if (!meta) return;
      if (meta.fromDoc) {
        const home = await DB.getMeta(meta.fromDoc);
        const data = await DB.getData(id);
        if (home && !home.deletedAt && data && data.pages && data.pages.length) {
          const pg = data.pages[0];
          if (S.doc && S.doc.id === home.id) {
            S.doc.pages.splice(Math.min(meta.fromIndex || 0, S.doc.pages.length), 0, pg);
            if (!await persist()) return;
            if (S.view === 'pages') renderGrid();
          } else {
            let ok = false;
            await DB.update(home.id, (m, d) => {
              d.pages.splice(Math.min(meta.fromIndex || 0, d.pages.length), 0, pg);
              Object.assign(m, metaOf({ ...m, pages: d.pages, updated: Date.now() }));
              ok = true;
            });
            if (!ok) throw new Error('the scan could not be updated');
          }
          await DB.remove(id);
          if (!quiet) toast(`Page put back in “${home.name}”`);
          return true;
        }
      }
      await untrashDoc(id);
      if (!quiet) toast(`“${meta.name}” is back`);
      return true;
    } catch (e) { toast('Could not put it back: ' + errMsg(e), 6000); return false; }
  }

  async function openTrash() {
    let all = [];
    try { all = (await DB.listDocs()).filter(Smart.isTrashed); } catch (e) { toast(errMsg(e)); return; }
    all.sort((a, b) => b.deletedAt - a.deletedAt);
    const id = openSheet('<h2>Recently Deleted</h2>' +
      `<p class="muted">Deleted scans and pages are kept here for ${Smart.TRASH_DAYS} days, then removed for good.</p>` +
      '<div id="trList" class="list"></div>' +
      '<div class="row2"><button id="trEmpty" class="danger">Delete all now</button><button id="trClose" class="primary">Close</button></div>');
    const list = $('#trList');
    if (!all.length) list.innerHTML = '<p class="muted">Nothing here.</p>';
    for (const m of all) {
      const r = document.createElement('div'); r.className = 'row trrow';
      r.innerHTML = '<img alt=""><div class="meta"><div class="name"></div><div class="sub"></div></div>' +
        '<button data-a="put" class="primary">Put back</button><button data-a="del" class="danger" aria-label="Delete for good">✕</button>';
      if (m.thumb) r.querySelector('img').src = m.thumb;
      r.querySelector('.name').textContent = m.name;
      const left = Smart.trashDaysLeft(m);
      r.querySelector('.sub').textContent = `${plural(m.count, 'page')} · ${left ? plural(left, 'day') + ' left' : 'removed today'}`;
      r.querySelector('[data-a="put"]').onclick = async () => { if (await restoreTrashed(m.id)) { r.remove(); refreshLibIfShown(); } };
      r.querySelector('[data-a="del"]').onclick = async () => {
        if (!confirm(`Delete “${m.name}” for good? This can’t be undone.`)) return;
        try { await DB.remove(m.id); await noteDocCount(); r.remove(); refreshLibIfShown(); } catch (e) { toast('Delete failed: ' + errMsg(e)); }
      };
      list.appendChild(r);
    }
    $('#trEmpty').hidden = !all.length;
    $('#trEmpty').onclick = async () => {
      if (!confirm(`Delete ${plural(all.length, 'item')} for good? This can’t be undone.`)) return;
      try { for (const m of all) await DB.remove(m.id); await noteDocCount(); } catch (e) { toast('Delete failed: ' + errMsg(e)); }
      if (sheetIs(id)) closeSheet();
      openLibrary();
    };
    $('#trClose').onclick = closeSheet;
    S.sheetCancel = () => { if (S.libDirty) { S.libDirty = false; setTimeout(openLibrary, 0); } };
  }
  // The library under the sheet is refreshed once the sheet closes (refreshing now would close the sheet).
  function refreshLibIfShown() { S.libDirty = true; }

  async function openDoc(id) {
    busy(true, 'Opening…');
    try {
      const metas = await DB.listDocs();
      const meta = metas.find(m => m.id === id);
      const data = await DB.getData(id);
      if (!meta || !data) throw new Error('Scan not found');
      S.doc = { ...meta, pages: data.pages || [] };
      openPages();
    } catch (e) { toast('Could not open: ' + errMsg(e)); }
    finally { busy(false); }
  }

  /* Metadata record of a scan (the light `docs` store, listed on the library screen). Besides the basics it holds
     `fields` (receipt fields from OCR, or typed in), `text` (OCR text of all pages, for search) and, for scans in
     Recently Deleted, `deletedAt` (+ `fromDoc`/`fromIndex` for a single deleted page). */
  function metaOf(d) {
    const m = { id: d.id, name: d.name, created: d.created, updated: d.updated, count: d.pages.length, thumb: d.pages[0] ? d.pages[0].thumb : null };
    if (d.fields) m.fields = d.fields;
    // Several receipts in one scan (a batch of tickets): one expense per page that has an amount.
    const per = pageReceipts(d.pages);
    if (per.length >= 2) m.receipts = per;
    const text = docText(d.pages);
    if (text) m.text = text;
    if (d.deletedAt) { m.deletedAt = d.deletedAt; if (d.fromDoc) { m.fromDoc = d.fromDoc; m.fromIndex = d.fromIndex; } }
    return m;
  }
  const docText = pages => pages.map(p => (p.ocr && p.ocr.text) || '').join('\n').trim().slice(0, 6000);
  const pageReceipts = pages => pages.map((p, i) => p.fields && p.fields.amount != null ? { n: i + 1, id: p.id, f: p.fields } : null).filter(Boolean);

  // Save the current doc, then read it back. Returns true when the data is safely stored.
  async function persist() {
    const d = S.doc; if (!d) return false;
    d.updated = Date.now(); d.count = d.pages.length; d.thumb = d.pages[0] ? d.pages[0].thumb : null;
    const meta = metaOf(d);
    try {
      await DB.save(meta, { id: d.id, pages: d.pages });
      if (!await DB.verify(d.id, d.pages.length)) throw new Error('the saved scan could not be read back');
      noteDocCount();
      return true;
    } catch (e) {
      dbg('save failed', e);
      toast(saveErrorText(e), 7000);
      return false;
    }
  }

  /* ---------- camera ---------- */
  function stopCamera() {
    clearInterval(S.meter); S.meter = null;
    if (S.stream) { S.stream.getTracks().forEach(t => t.stop()); S.stream = null; }
    const v = $('#video'); if (v) v.srcObject = null;
  }

  const streamLive = () => !!S.stream && S.stream.getVideoTracks().some(t => t.readyState === 'live');

  async function openCamera() {
    if (S.camStarting) return;
    S.camStarting = true;
    try { await startCamera(); } finally { S.camStarting = false; }
  }

  async function startCamera() {
    S.origin = 'camera';
    show('camera');
    $('#camError').hidden = true; $('#camHint').hidden = true; $('#camTap').hidden = true;
    if (!streamLive()) {
      stopCamera();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return camError('This browser can’t open the camera here.');
      }
      let stream;
      try {
        // Full resolution (4:3, like paper): the shutter grabs a video frame, so this sets photo quality.
        // If it ever stalls the preview, attachVideo() falls back to 1080p for the rest of the session.
        const size = S.camLowRes ? { width: { ideal: 1920 }, height: { ideal: 1080 } }
          : { width: { ideal: 4032 }, height: { ideal: 3024 } };
        S.camSize = size; // re-sent with every applyConstraints(), which replaces the whole constraint set
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, ...size },
          audio: false,
        });
      } catch (err) {
        dbg('getUserMedia failed', err);
        const msg = err && err.name === 'NotAllowedError'
          ? 'Camera access is blocked. Allow it in iPhone Settings → Safari → Camera, then try again.'
          : err && err.name === 'NotFoundError' ? 'No camera was found on this device.'
          : 'Couldn’t start the camera (' + ((err && err.name) || 'error') + ').';
        return camError(msg);
      }
      if (S.view !== 'camera') { stream.getTracks().forEach(t => t.stop()); return; } // user left meanwhile
      S.stream = stream;
      stream.getVideoTracks().forEach(t => {
        t.addEventListener('ended', () => dbg('camera track ended'));
        t.addEventListener('mute', () => dbg('camera track muted'));
      });
    }
    await attachVideo();
    if (!S.camLowRes && S.camPlay === 'ok' && !await framesArrive(3000) && S.view === 'camera') {
      dbg('no video frames at full resolution, retrying at 1080p');
      S.camLowRes = true;
      stopCamera();
      await startCamera();
      return;
    }
    setupCameraControls();
    startLightMeter();
    loadCV().catch(() => {}); // warm up the engine while the user lines up the page
  }

  // (Re)connect the stream to the <video> and start playback. Safe to call repeatedly.
  async function attachVideo() {
    const v = $('#video');
    v.muted = true; v.playsInline = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('autoplay', '');
    if (v.srcObject !== S.stream) v.srcObject = S.stream;
    if (v.readyState < 1) {
      await new Promise(res => {
        const t = setTimeout(res, 3000);
        v.addEventListener('loadedmetadata', () => { clearTimeout(t); res(); }, { once: true });
      });
    }
    try {
      await v.play();
      S.camPlay = 'ok';
      $('#camTap').hidden = true;
    } catch (err) {
      S.camPlay = 'rejected: ' + ((err && err.name) || err);
      dbg('video.play() rejected', err);
      if (S.view === 'camera') $('#camTap').hidden = false;
    }
  }

  /* ---------- camera controls: torch (light) and tap-to-focus ----------
     Both depend on what the browser exposes through track.getCapabilities(); the light button only appears
     when `torch` is supported. The debug panel lists the capabilities. */
  const camTrack = () => (S.stream ? S.stream.getVideoTracks()[0] : null);
  function camCaps() {
    const t = camTrack();
    try { return (t && t.getCapabilities && t.getCapabilities()) || {}; } catch { return {}; }
  }
  const torchWanted = () => getSet('torch', '0') === '1';

  // applyConstraints replaces all constraints, so always send size + torch state + the extra settings together.
  async function applyCam(extra, torchOn) {
    const t = camTrack(); if (!t || !t.applyConstraints) return false;
    const adv = { ...extra };
    if (S.torchOK) adv.torch = torchOn === undefined ? torchWanted() : torchOn;
    if (!Object.keys(adv).length) return true;
    try { await t.applyConstraints({ ...(S.camSize || {}), advanced: [adv] }); return true; }
    catch (e) { dbg('applyConstraints failed', adv, e); return false; }
  }

  function setupCameraControls() {
    const caps = camCaps();
    S.torchOK = caps.torch === true || (Array.isArray(caps.torch) && caps.torch.includes(true));
    $('#btnTorch').hidden = !S.torchOK;
    syncTorchButton();
    if (S.torchOK && torchWanted()) applyCam({});
  }

  function syncTorchButton() {
    const on = S.torchOK && torchWanted(), b = $('#btnTorch');
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? '💡 Light on' : '💡 Light';
  }

  async function toggleTorch() {
    const on = !torchWanted();
    setSet('torch', on ? '1' : '0');
    if (!await applyCam({})) { setSet('torch', on ? '0' : '1'); toast('Couldn’t switch the light'); }
    syncTorchButton();
  }

  async function focusAt(nx, ny, px, py) {
    const ring = $('#focusRing');
    ring.hidden = true; void ring.offsetWidth; // restart the animation
    ring.style.left = px + 'px'; ring.style.top = py + 'px'; ring.hidden = false;
    const caps = camCaps();
    const sup = (navigator.mediaDevices.getSupportedConstraints && navigator.mediaDevices.getSupportedConstraints()) || {};
    const modes = caps.focusMode || [], extra = {};
    if (sup.pointsOfInterest || caps.pointsOfInterest) extra.pointsOfInterest = [{ x: nx, y: ny }];
    if (modes.includes('single-shot')) extra.focusMode = 'single-shot';
    else if (modes.includes('continuous')) extra.focusMode = 'continuous'; // re-applying re-triggers autofocus
    if ((caps.exposureMode || []).includes('continuous') && extra.pointsOfInterest) extra.exposureMode = 'continuous';
    if (!Object.keys(extra).length) { dbg('tap-to-focus: not supported here (no focusMode/pointsOfInterest)'); return; }
    await applyCam(extra);
    if (extra.focusMode === 'single-shot' && modes.includes('continuous')) {
      clearTimeout(S.focusTimer);
      S.focusTimer = setTimeout(() => { if (S.view === 'camera') applyCam({ focusMode: 'continuous' }); }, 4000);
    }
  }

  // Map a tap on the <video> (object-fit: contain) to normalised frame coordinates; taps on the black bars are ignored.
  function onVideoTap(ev) {
    const v = $('#video'); if (!v.videoWidth) return;
    const r = v.getBoundingClientRect();
    const s = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const dw = v.videoWidth * s, dh = v.videoHeight * s;
    const x = ev.clientX - r.left - (r.width - dw) / 2, y = ev.clientY - r.top - (r.height - dh) / 2;
    if (x < 0 || y < 0 || x > dw || y > dh) return;
    focusAt(x / dw, y / dh, ev.clientX - r.left, ev.clientY - r.top);
  }

  // Resolves true once the video has real frames, false after `ms`.
  async function framesArrive(ms) {
    const v = $('#video'), t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (v.videoWidth > 0 && v.readyState >= 2) return true;
      await sleep(100);
    }
    return false;
  }

  function camError(msg) {
    $('#camErrorText').textContent = msg;
    $('#camError').hidden = false;
  }

  function startLightMeter() {
    clearInterval(S.meter);
    const c = document.createElement('canvas'); c.width = 32; c.height = 24;
    const g = c.getContext('2d', { willReadFrequently: true });
    S.meter = setInterval(() => {
      const v = $('#video');
      if (!v.videoWidth || $('#view-camera').hidden) return;
      g.drawImage(v, 0, 0, 32, 24);
      const d = g.getImageData(0, 0, 32, 24).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const avg = sum / (d.length / 4);
      const hint = $('#camHint');
      if (avg < 45) {
        hint.textContent = S.torchOK && !torchWanted() ? 'Too dark — tap 💡 Light' : 'Too dark — find more light';
        hint.hidden = false;
      }
      else hint.hidden = true;
    }, 900);
  }

  async function shutter() {
    const v = $('#video');
    if (!v.videoWidth) { toast('Camera isn’t ready yet'); return; }
    busy(true, 'Capturing…');
    try {
      const c = drawScaled(v, v.videoWidth, v.videoHeight, 2800);
      const blob = await canvasToBlob(c, 'image/jpeg', 0.9);
      busy(false);
      await startEdit(blob, {});
    } catch (e) { busy(false); toast('Capture failed: ' + errMsg(e)); }
  }

  async function startFromFile(file) {
    busy(true, 'Loading photo…');
    try {
      const blob = await fileToSrcBlob(file);
      busy(false);
      await startEdit(blob, {});
    } catch (e) {
      busy(false); toast(e.message || 'Could not load that photo');
      afterEdit();
    }
  }

  function cameraStatus() {
    const v = $('#video'), t = S.stream && S.stream.getVideoTracks()[0];
    const r = v.getBoundingClientRect(), ce = $('#camError');
    let s = `view: ${S.view}\nvideo: readyState=${v.readyState} ${v.videoWidth}x${v.videoHeight} paused=${v.paused} ` +
      `srcObject=${!!v.srcObject} box=${Math.round(r.width)}x${Math.round(r.height)}\nplay(): ${S.camPlay}` +
      `\ncamError: hidden=${ce.hidden} display=${getComputedStyle(ce).display}`;
    if (t) {
      const st = t.getSettings ? t.getSettings() : {};
      s += `\ntrack: ${t.readyState} muted=${t.muted} enabled=${t.enabled} ${st.width}x${st.height} ` +
        `fps=${st.frameRate ? Math.round(st.frameRate) : '?'} facing=${st.facingMode || '?'}`;
      const c = camCaps();
      s += `\ncaps: torch=${JSON.stringify(c.torch)} focusMode=${JSON.stringify(c.focusMode)} ` +
        `pointsOfInterest=${!!c.pointsOfInterest} zoom=${c.zoom ? c.zoom.max : '-'} · light ${torchWanted() ? 'on' : 'off'}`;
    } else s += '\ntrack: none';
    s += `\nrequested: ${S.camLowRes ? '1080p (fallback)' : '4032x3024'} · storage persisted: ${S.persisted}`;
    return s;
  }

  /* ---------- edit: crop ---------- */
  const DEFAULT_CORNERS = () => [[0.05, 0.05], [0.95, 0.05], [0.95, 0.95], [0.05, 0.95]];

  async function startEdit(srcBlob, opts) {
    show('edit');
    busy(true, 'Loading…');
    try {
      const img = await blobToImage(srcBlob);
      const srcCanvas = drawScaled(img, img.naturalWidth, img.naturalHeight, 2800);
      S.edit = {
        srcBlob, srcCanvas,
        corners: opts.corners || null,
        filter: opts.filter || getSet('filter', 'natural'),
        rot: opts.rot || 0,
        pageIndex: opts.pageIndex == null ? null : opts.pageIndex,
        pageId: opts.pageId || null, marks: opts.marks || null,
        mode: 'crop', warped: null, cache: {}, view: null,
      };
      setEditMode('crop');
      layoutCrop();
      if (!S.edit.corners) await autoDetect();
      else drawCrop();
    } catch (e) {
      toast('Could not open photo: ' + errMsg(e));
      S.edit = null; afterEdit();
    } finally { busy(false); }
  }

  function setEditMode(mode) {
    const e = S.edit; e.mode = mode;
    const crop = mode === 'crop';
    $('#cropCanvas').hidden = !crop; $('#previewCanvas').hidden = crop;
    $('#cropTools').hidden = !crop; $('#filterTools').hidden = crop;
    $('#editTitle').textContent = crop ? 'Adjust corners' : 'Choose a look';
    $('#editNext').textContent = crop ? 'Next ›' : 'Save page';
  }

  async function autoDetect() {
    const e = S.edit; if (!e) return;
    busy(true, 'Finding page edges…');
    await sleep(30);
    try {
      await loadCV();
      const c = e.srcCanvas;
      const small = drawScaled(c, c.width, c.height, 600);
      const id = small.getContext('2d').getImageData(0, 0, small.width, small.height);
      const found = CVOps.detectQuad(S.cv, id.data, small.width, small.height);
      dbg('detect', found ? `${found.method} score ${found.score}` : 'nothing');
      if (found) {
        e.corners = found.corners;
        if (found.score < 0.45) toast('Check the corners — drag them if they’re off.');
      } else { e.corners = DEFAULT_CORNERS(); toast('Couldn’t find the page edges — drag the corners to fit.'); }
    } catch (err) {
      e.corners = DEFAULT_CORNERS();
      toast('Auto-detect unavailable (' + errMsg(err) + '). Drag the corners.');
    } finally { busy(false); }
    drawCrop();
  }

  function layoutCrop() {
    const e = S.edit; if (!e) return;
    const stage = $('#editStage'), cv = $('#cropCanvas');
    const r = stage.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    cv.style.width = r.width + 'px'; cv.style.height = r.height + 'px';
    cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
    const pad = 26;
    const sc = Math.min((r.width - pad * 2) / e.srcCanvas.width, (r.height - pad * 2) / e.srcCanvas.height);
    e.view = {
      dpr, sc, w: r.width, h: r.height,
      ox: (r.width - e.srcCanvas.width * sc) / 2, oy: (r.height - e.srcCanvas.height * sc) / 2,
    };
  }

  function cornerPx(e) {
    const v = e.view, iw = e.srcCanvas.width * v.sc, ih = e.srcCanvas.height * v.sc;
    return e.corners.map(c => [v.ox + c[0] * iw, v.oy + c[1] * ih]);
  }

  function drawCrop() {
    const e = S.edit; if (!e || !e.view || e.mode !== 'crop') return;
    const v = e.view, g = $('#cropCanvas').getContext('2d');
    g.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    g.clearRect(0, 0, v.w, v.h);
    const iw = e.srcCanvas.width * v.sc, ih = e.srcCanvas.height * v.sc;
    g.drawImage(e.srcCanvas, v.ox, v.oy, iw, ih);
    const pts = cornerPx(e);
    g.save();
    g.fillStyle = 'rgba(0,0,0,.5)';
    g.beginPath();
    g.rect(v.ox, v.oy, iw, ih);
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < 4; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
    g.fill('evenodd');
    g.restore();
    g.strokeStyle = '#38bdf8'; g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < 4; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath(); g.stroke();
    for (const p of pts) {
      g.beginPath(); g.arc(p[0], p[1], 12, 0, Math.PI * 2);
      g.fillStyle = 'rgba(255,255,255,.9)'; g.fill();
      g.lineWidth = 3; g.strokeStyle = '#2563eb'; g.stroke();
    }
  }

  (function wireCropDrag() {
    const cv = $('#cropCanvas');
    let drag = -1;
    const pos = ev => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
    cv.addEventListener('pointerdown', ev => {
      const e = S.edit; if (!e || e.mode !== 'crop') return;
      const [x, y] = pos(ev);
      let best = -1, bd = 56;
      cornerPx(e).forEach((p, i) => { const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = i; } });
      if (best >= 0) { drag = best; cv.setPointerCapture(ev.pointerId); ev.preventDefault(); }
    });
    cv.addEventListener('pointermove', ev => {
      const e = S.edit; if (drag < 0 || !e) return;
      const [x, y] = pos(ev), v = e.view;
      const iw = e.srcCanvas.width * v.sc, ih = e.srcCanvas.height * v.sc;
      e.corners[drag] = [Math.min(1, Math.max(0, (x - v.ox) / iw)), Math.min(1, Math.max(0, (y - v.oy) / ih))];
      drawCrop();
    });
    const end = () => { drag = -1; };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  })();

  /* ---------- edit: flatten + filters ---------- */
  async function toFilter() {
    const e = S.edit; if (!e) return;
    busy(true, 'Flattening page…');
    await sleep(30);
    try {
      await loadCV();
      const c = e.srcCanvas;
      const id = c.getContext('2d').getImageData(0, 0, c.width, c.height);
      const out = CVOps.warp(S.cv, id.data, c.width, c.height, e.corners, 2400);
      let wc = document.createElement('canvas');
      wc.width = out.width; wc.height = out.height;
      wc.getContext('2d').putImageData(new ImageData(out.data, out.width, out.height), 0, 0);
      for (let i = 0; i < (e.rot / 90) % 4; i++) wc = rotateCanvas(wc);
      e.warped = wc; e.cache = {};
      setEditMode('filter');
      await applyFilter(e.filter);
    } catch (err) {
      toast('Could not process the page: ' + errMsg(err));
    } finally { busy(false); }
  }

  async function applyFilter(name) {
    const e = S.edit; if (!e || !e.warped) return;
    e.filter = name;
    document.querySelectorAll('.chip').forEach(b => b.classList.toggle('on', b.dataset.filter === name));
    if (!e.cache[name]) {
      if (name === 'original') e.cache[name] = e.warped;
      else {
        busy(true, 'Applying…'); await sleep(20);
        try {
          const w = e.warped;
          const id = w.getContext('2d').getImageData(0, 0, w.width, w.height);
          const out = CVOps.filter(S.cv, id.data, w.width, w.height, name);
          const c = document.createElement('canvas'); c.width = out.width; c.height = out.height;
          c.getContext('2d').putImageData(new ImageData(out.data, out.width, out.height), 0, 0);
          e.cache[name] = c;
        } finally { busy(false); }
      }
    }
    fitPreview();
  }

  function fitPreview() {
    const e = S.edit; if (!e || e.mode !== 'filter') return;
    const src = e.cache[e.filter]; if (!src) return;
    const r = $('#editStage').getBoundingClientRect(), pad = 16;
    const sc = Math.min((r.width - pad * 2) / src.width, (r.height - pad * 2) / src.height);
    const c = $('#previewCanvas');
    c.width = src.width; c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    c.style.width = Math.round(src.width * sc) + 'px'; c.style.height = Math.round(src.height * sc) + 'px';
  }

  async function finishEdit() {
    const e = S.edit; if (!e) return;
    const out = e.cache[e.filter]; if (!out) return;
    busy(true, 'Saving page…');
    try {
      // signatures placed on this page earlier are drawn again on the re-made page
      const marks = e.marks || [];
      const final = marks.length ? await drawMarks(out, marks, e.rot) : out;
      const blob = await canvasToBlob(final, 'image/jpeg', 0.88);
      const page = {
        id: e.pageId || uid(), src: e.srcBlob, corners: e.corners, filter: e.filter, rot: e.rot,
        out: blob, w: final.width, h: final.height, thumb: thumbOf(final), rev: uid(),
      };
      if (marks.length) page.marks = marks;
      setSet('filter', e.filter);
      if (!S.doc) S.doc = { id: uid(), name: defaultName(), created: Date.now(), pages: [] };
      if (e.pageIndex != null && S.doc.pages[e.pageIndex]) S.doc.pages[e.pageIndex] = page;
      else { S.doc.pages.push(page); S.sessionAdded++; }
      await persist(); // shows its own error; the page stays in memory and is retried on the next save
    } catch (err) {
      busy(false); toast('Could not save the page: ' + errMsg(err)); return;
    }
    busy(false);
    afterEdit();
  }

  function afterEdit() {
    S.edit = null;
    if (S.queue.length) { startFromFile(S.queue.shift()); return; }
    if (S.origin === 'camera') { openCamera(); return; }
    if (S.doc) openPages(); else openLibrary();
  }

  /* ---------- pages ---------- */
  function openPages() {
    show('pages');
    $('#docName').value = S.doc.name;
    renderGrid();
    autoOcr(S.doc);
  }

  function renderGrid() {
    const g = $('#pageGrid'); g.innerHTML = '';
    S.doc.pages.forEach((p, i) => {
      const d = document.createElement('div'); d.className = 'card'; d.dataset.i = i;
      d.innerHTML = '<img data-a="view" alt=""><div class="num"></div><div class="acts">' +
        '<button data-a="left" aria-label="Move earlier">◀</button><button data-a="right" aria-label="Move later">▶</button>' +
        '<button data-a="rot" aria-label="Rotate">⟳</button><button data-a="edit" aria-label="Edit">✎</button>' +
        '<button data-a="del" aria-label="Delete">✕</button></div>';
      d.querySelector('img').src = p.thumb;
      d.querySelector('.num').textContent = i + 1;
      g.appendChild(d);
    });
  }

  async function pageAction(i, a) {
    const pages = S.doc.pages, p = pages[i]; if (!p) return;
    if (a === 'left' && i > 0) { [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]]; }
    else if (a === 'right' && i < pages.length - 1) { [pages[i + 1], pages[i]] = [pages[i], pages[i + 1]]; }
    else if (a === 'del') { await trashPage(i); return; }
    else if (a === 'rot') {
      busy(true, 'Rotating…');
      try {
        const img = await blobToImage(p.out);
        const c = rotateCanvas(drawScaled(img, img.naturalWidth, img.naturalHeight, 99999));
        p.out = await canvasToBlob(c, 'image/jpeg', 0.88);
        p.w = c.width; p.h = c.height; p.thumb = thumbOf(c); p.rot = ((p.rot || 0) + 90) % 360; p.rev = uid();
        // the recognised words turn with the page (signature marks keep their own rotation, see Smart.rotateRect)
        if (p.ocr && p.ocr.words) p.ocr = { ...p.ocr, rev: p.rev, words: p.ocr.words.map(wd => ({ t: wd.t, b: rotBox(wd.b, 1) })) };
      } catch (e) { toast('Rotate failed: ' + errMsg(e)); } finally { busy(false); }
    }
    else if (a === 'edit') {
      S.origin = 'pages';
      await startEdit(p.src, { pageIndex: i, corners: p.corners, filter: p.filter, rot: p.rot || 0, pageId: p.id, marks: p.marks });
      return;
    }
    else if (a === 'view') { viewPage(p, i); return; }
    else return;
    await persist(); renderGrid();
  }

  function viewPage(p, i) {
    const url = URL.createObjectURL(p.out);
    openSheet('<img class="big" alt=""><div class="row2"><button id="vShare">Share page</button>' +
      '<button id="vSign">✍ Sign</button><button id="vClose" class="primary">Close</button></div>');
    $('#sheet img').src = url;
    S.sheetCancel = () => URL.revokeObjectURL(url);
    $('#vClose').onclick = closeSheet;
    $('#vSign').onclick = () => { closeSheet(); openSign(i); };
    // The page image already exists, so sharing can run straight from this tap.
    $('#vShare').onclick = () => shareFile(p.out, `${safeFile(S.doc.name)} - page ${i + 1}.jpg`, 'image/jpeg');
  }

  /* ---------- details: receipt fields + recognised text ---------- */
  const KIND_LABEL = { parking: 'Parking', receipt: 'Receipt' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // The fields form, shared by the details sheet and the expenses list. Returns a getter for the edited values.
  function fieldsForm(f) {
    f = f || {};
    const cur = f.currency || 'IDR';
    const html =
      '<div class="form2">' +
      `<label>Type<select id="fKind"><option value="">—</option><option value="parking"${f.kind === 'parking' ? ' selected' : ''}>Parking</option>` +
        `<option value="receipt"${f.kind === 'receipt' ? ' selected' : ''}>Receipt</option></select></label>` +
      `<label>Amount<input id="fAmount" inputmode="decimal" autocomplete="off" value="${f.amount == null ? '' : esc(f.amount)}"></label>` +
      `<label class="wide">Place<input id="fPlace" autocomplete="off" value="${esc(f.place)}"></label>` +
      `<label>Date<input id="fDate" type="date" value="${esc(f.date)}"></label>` +
      `<label>Time<input id="fTime" type="time" value="${esc(f.time)}"></label>` +
      `<label>Currency<select id="fCur">${['IDR', 'USD', 'SGD', 'EUR'].map(c => `<option${c === cur ? ' selected' : ''}>${c}</option>`).join('')}</select></label>` +
      `<label>Plate<input id="fPlate" autocomplete="off" value="${esc(f.plate)}"></label>` +
      '</div>';
    const get = () => {
      const a = $('#fAmount').value.trim();
      return {
        ...f, kind: $('#fKind').value, place: $('#fPlace').value.trim(), date: $('#fDate').value, time: $('#fTime').value,
        amount: a ? Smart.parseAmount(a) : null, currency: $('#fCur').value, plate: $('#fPlate').value.trim().toUpperCase(),
        manual: true, auto: false,
      };
    };
    return { html, get };
  }

  // target: null = the whole scan, or a page index (scans holding several receipts)
  async function openDetails(target) {
    const d = S.doc; if (!d) return;
    const unread = d.pages.filter(p => !p.ocr || (p.ocr.rev || null) !== (p.rev || null)).length;
    const text = docText(d.pages);
    const multi = pageReceipts(d.pages).length >= 2;
    if (multi && (target == null || !d.pages[target])) target = d.pages.findIndex(p => p.fields && p.fields.amount != null);
    if (!multi) target = null;
    const form = fieldsForm(target == null ? d.fields : d.pages[target].fields);
    const pick = multi ? '<label>Receipt on<select id="dPage">' + d.pages.map((p, i) =>
      `<option value="${i}"${i === target ? ' selected' : ''}>Page ${i + 1}${p.fields && p.fields.amount != null ? ' · ' + esc(Smart.formatAmount(p.fields.amount, p.fields.currency)) : ''}</option>`).join('') + '</select></label>' : '';
    openSheet('<h2>Details</h2>' +
      (unread ? `<div class="banner"><span>${plural(unread, 'page')} not read yet.</span><button id="dRead" class="primary">Read text</button></div>` : '') +
      '<h3>Receipt</h3>' + pick + form.html +
      '<div class="row2"><button id="dClose">Close</button><button id="dSave" class="primary">Save details</button></div>' +
      '<h3>Text</h3>' +
      (text ? '<textarea id="dText" class="ocrtext" readonly></textarea><div class="row2"><button id="dCopy">Copy text</button></div>'
        : '<p class="muted">No text yet. Text is read on the phone, nothing is uploaded.</p>'));
    if (text) $('#dText').value = text;
    $('#dClose').onclick = closeSheet;
    if ($('#dPage')) $('#dPage').onchange = ev => openDetails(Number(ev.target.value));
    $('#dSave').onclick = async () => {
      if (target == null) d.fields = form.get(); else d.pages[target].fields = form.get();
      if (await persist()) { closeSheet(); toast('Details saved'); }
    };
    if ($('#dCopy')) $('#dCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(text); toast('Text copied'); }
      catch { const t = $('#dText'); t.removeAttribute('readonly'); t.select(); document.execCommand('copy'); t.setAttribute('readonly', ''); toast('Text copied'); }
    };
    if ($('#dRead')) $('#dRead').onclick = () => readWithProgress([d.id]).then(() => openDetails());
  }

  // Run OCR on these scans behind the busy overlay, with a Stop button.
  async function readWithProgress(ids) {
    if (S.ocrBusy) { toast('Already reading text, one moment…'); return; }
    S.ocrBusy = true;
    let stop = false;
    busy(true, 'Loading text reader…', () => { stop = true; busy(true, 'Stopping…'); });
    try {
      await sleep(30);
      const n = await ocrDocs(ids, (i, total) => { if (!stop) busy(true, `Reading text… page ${i} of ${total}`); }, () => stop);
      if (n) toast(`Read ${plural(n, 'page')}`);
    } catch (e) {
      toast('Couldn’t read the text: ' + errMsg(e), 6000);
    } finally { S.ocrBusy = false; busy(false); }
  }

  /* ---------- expenses ----------
     An expense entry is one receipt: a whole scan (its doc fields), or one page of a scan that holds several
     receipts (meta.receipts, e.g. a batch of parking tickets scanned in one go). */
  const isExpenseFields = f => !!f && (f.amount != null || !!KIND_LABEL[f.kind]);
  function expenseEntries(docs) {
    const out = [];
    for (const m of docs) {
      if (m.receipts && m.receipts.length >= 2) {
        for (const r of m.receipts) out.push({ key: m.id + ':' + r.id, docId: m.id, pageId: r.id, f: r.f, name: `${m.name} · page ${r.n}`, count: 1, thumb: m.thumb, created: m.created });
      } else if (isExpenseFields(m.fields)) out.push({ key: m.id, docId: m.id, pageId: null, f: m.fields, name: m.name, count: m.count, thumb: m.thumb, created: m.created });
    }
    return out;
  }
  const monthOf = e => { if (e.f.date) return e.f.date.slice(0, 7); const d = new Date(e.created); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`; };
  function monthLabel(ym) {
    const [y, mo] = ym.split('-').map(Number);
    try { return new Date(y, mo - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' }); } catch { return ym; }
  }

  async function openExpenses() {
    show('expenses');
    let docs = [];
    try { docs = (await DB.listDocs()).filter(m => !Smart.isTrashed(m)); } catch (e) { toast(errMsg(e)); }
    S.expDocs = docs;
    S.expEntries = expenseEntries(docs);
    const months = [...new Set(S.expEntries.map(monthOf))].sort().reverse();
    const sel = $('#expMonth'), keep = sel.value;
    sel.innerHTML = '<option value="all">All months</option>' + months.map(m => `<option value="${m}">${esc(monthLabel(m))}</option>`).join('');
    sel.value = months.includes(keep) ? keep : 'all';
    renderExpenses();
  }

  function expenseRows() {
    const month = $('#expMonth').value, kind = $('#expKind').value;
    return (S.expEntries || [])
      .filter(e => month === 'all' || monthOf(e) === month)
      .filter(e => kind === 'all' || e.f.kind === kind)
      .sort((a, b) => ((a.f.date || '') + (a.f.time || '')).localeCompare((b.f.date || '') + (b.f.time || '')) || a.created - b.created);
  }

  function renderExpenses() {
    const rows = expenseRows();
    const list = $('#expList'); list.innerHTML = '';
    for (const e of rows) {
      const f = e.f;
      const r = document.createElement('button'); r.className = 'row exprow'; r.dataset.key = e.key;
      r.innerHTML = '<img alt=""><div class="meta"><div class="name"></div><div class="sub"></div></div><div class="amt"></div>';
      if (e.thumb) r.querySelector('img').src = e.thumb;
      r.querySelector('.name').textContent = f.place || e.name;
      r.querySelector('.sub').textContent = [f.date ? fmtDay(f.date) : 'no date', f.time, KIND_LABEL[f.kind], f.plate].filter(Boolean).join(' · ');
      r.querySelector('.amt').textContent = f.amount != null ? Smart.formatAmount(f.amount, f.currency) : '—';
      if (f.amount == null || !f.date) r.classList.add('warn');
      list.appendChild(r);
    }
    const totals = Smart.totalsByCurrency(rows.map(e => ({ fields: e.f })));
    const tot = Object.keys(totals).map(c => Smart.formatAmount(totals[c], c)).join(' + ') || Smart.formatAmount(0, 'IDR');
    $('#expSummary').textContent = `${plural(rows.length, 'receipt')} · Total ${tot}`;
    const unread = (S.expDocs || []).filter(m => !m.fields);
    $('#expUnread').hidden = !unread.length;
    $('#expUnreadText').textContent = `${plural(unread.length, 'scan')} not read yet.`;
    const others = (S.expDocs || []).filter(m => m.fields && !isExpenseFields(m.fields) && !m.receipts).length;
    $('#expEmpty').hidden = rows.length > 0;
    $('#expEmpty').textContent = (S.expDocs || []).length
      ? 'No receipts here yet.' + (others ? ` ${plural(others, 'scan')} had no receipt details.` : '')
      : 'No scans yet.';
    $('#expExport').disabled = !rows.length;
  }
  function fmtDay(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    try { return new Date(y, m - 1, d).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return iso; }
  }

  // Correct one receipt. Page receipts are saved on the page, whole-scan receipts in the scan's metadata.
  async function editExpense(key) {
    const e = (S.expEntries || []).find(x => x.key === key); if (!e) return;
    const form = fieldsForm(e.f);
    openSheet('<h2></h2>' + form.html +
      '<div class="row2"><button id="eOpen">Open scan</button><button id="eSave" class="primary">Save</button></div>');
    $('#sheet h2').textContent = e.name;
    $('#eOpen').onclick = () => { closeSheet(); openDoc(e.docId); };
    $('#eSave').onclick = async () => {
      const f = form.get();
      try {
        if (e.pageId) {
          let ok = false;
          await DB.update(e.docId, (m, d) => {
            const p = d.pages.find(q => q.id === e.pageId); if (!p) return false;
            p.fields = f; Object.assign(m, metaOf({ ...m, pages: d.pages, updated: Date.now() })); ok = true;
          });
          if (!ok) throw new Error('that page is gone');
        } else await DB.updateMeta(e.docId, x => { x.fields = f; x.updated = Date.now(); });
      } catch (err) { toast('Could not save: ' + errMsg(err)); return; }
      closeSheet(); openExpenses();
    };
  }

  function openExpenseExport() {
    const rows = expenseRows(); if (!rows.length) return;
    const month = $('#expMonth').value;
    const now = new Date();
    const base = 'Expenses ' + (month === 'all' ? `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}` : month);
    const id = openSheet('<h2>Export expenses</h2>' +
      `<p class="muted">${esc($('#expSummary').textContent)}</p>` +
      '<div class="seg" id="eeKind"><button data-k="csv" class="on">Spreadsheet (CSV)</button><button data-k="zip">CSV + receipts PDF</button></div>' +
      '<div id="eeResult" class="result"></div>' +
      '<div class="row2"><button id="eeClose">Close</button><button id="eeMake" class="primary">Create</button></div>');
    let kind = 'csv';
    const reset = () => { $('#eeResult').textContent = ''; $('#eeMake').textContent = 'Create'; $('#eeMake').onclick = make; };
    $('#eeKind').onclick = ev => { const b = ev.target.closest('[data-k]'); if (!b) return; kind = b.dataset.k;
      document.querySelectorAll('#eeKind button').forEach(x => x.classList.toggle('on', x === b)); reset(); };
    $('#eeClose').onclick = closeSheet;
    async function make() {
      busy(true, 'Preparing…');
      try {
        const csv = Smart.expensesCSV(rows.map(e => ({ fields: e.f, name: e.name, count: e.count })));
        let res;
        if (kind === 'csv') res = { blob: new Blob([csv], { type: 'text/csv' }), name: base + '.csv', type: 'text/csv' };
        else {
          // the receipts in the same order as the spreadsheet: one page per page receipt, all pages of a scan receipt
          const pages = [], cache = {};
          for (const e of rows) {
            const d = cache[e.docId] || (cache[e.docId] = await DB.getData(e.docId));
            if (!d || !d.pages) continue;
            if (e.pageId) { const p = d.pages.find(q => q.id === e.pageId); if (p) pages.push(p); } else pages.push(...d.pages);
          }
          const pdf = await buildPdf(pages, 'fit', QUALITY.med, (i, n) => busy(true, `Receipt page ${i} of ${n}…`));
          const zip = Backup.createZipWriter();
          await zip.add(base + '.csv', csv);
          await zip.add(base + ' receipts.pdf', pdf);
          res = { blob: zip.finish(), name: base + '.zip', type: 'application/zip' };
        }
        if (!sheetIs(id)) return;
        $('#eeResult').textContent = `${res.name} · ${fmtSize(res.blob.size)} — ready`;
        $('#eeMake').textContent = 'Share / Save';
        $('#eeMake').onclick = () => shareFile(res.blob, res.name, res.type);
      } catch (e) { toast('Export failed: ' + errMsg(e)); }
      finally { busy(false); }
    }
    reset();
  }

  /* ---------- signatures ----------
     The signature is drawn once with a finger and kept in the `_app` record (PNG data URL, black ink).
     Placing it on a page adds a mark to the page: { kind:'sig', img (tinted PNG), x, y, w, h, rot } with the
     rectangle normalised to the page as it looked then (rotation `rot`). The mark is burned into page.out and
     drawn again whenever the page is re-made from the original photo (re-edit), see drawMarks. */
  function loadImg(src) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('bad image')); i.src = src; });
  }

  // A copy of `canvas` with the marks drawn on it. `rot` is the page rotation the canvas is in.
  async function drawMarks(canvas, marks, rot) {
    const c = document.createElement('canvas'); c.width = canvas.width; c.height = canvas.height;
    const g = c.getContext('2d'); g.drawImage(canvas, 0, 0);
    for (const m of marks || []) {
      if (!Smart.validMark(m)) continue;
      const k = Smart.rotSteps(m.rot || 0, rot || 0), r = Smart.rotateRect(m, k);
      const img = await loadImg(m.img);
      const x = r.x * c.width, y = r.y * c.height, w = r.w * c.width, h = r.h * c.height;
      g.save();
      g.translate(x + w / 2, y + h / 2); g.rotate(k * Math.PI / 2);
      const dw = k % 2 ? h : w, dh = k % 2 ? w : h;
      g.drawImage(img, -dw / 2, -dh / 2, dw, dh);
      g.restore();
    }
    return c;
  }

  async function getSignature() { try { return (await DB.getApp()).signature || null; } catch { return null; } }

  // The drawing pad. Resolves with a trimmed PNG data URL, or null.
  function drawSignature() {
    return new Promise(resolve => {
      openSheet('<h2>Draw your signature</h2><canvas id="pad" class="pad"></canvas>' +
        '<p class="muted">Sign with your finger. It is kept only on this phone (and in your backups).</p>' +
        '<div class="row2"><button id="padClear">Clear</button><button id="padUse" class="primary">Use signature</button></div>');
      const cv = $('#pad'), dpr = window.devicePixelRatio || 1;
      const r = cv.getBoundingClientRect();
      cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
      const g = cv.getContext('2d');
      g.scale(dpr, dpr); g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = '#000';
      let last = null, drawn = false, done = false;
      const pos = ev => { const b = cv.getBoundingClientRect(); return [ev.clientX - b.left, ev.clientY - b.top, ev.pressure || 0.5]; };
      cv.onpointerdown = ev => { cv.setPointerCapture(ev.pointerId); last = pos(ev); ev.preventDefault(); };
      cv.onpointermove = ev => {
        if (!last) return;
        const p = pos(ev);
        g.lineWidth = 2.2 + 1.6 * (ev.pointerType === 'pen' ? p[2] : 0.5);
        g.beginPath(); g.moveTo(last[0], last[1]); g.lineTo(p[0], p[1]); g.stroke();
        last = p; drawn = true;
      };
      cv.onpointerup = cv.onpointercancel = () => { last = null; };
      $('#padClear').onclick = () => { g.clearRect(0, 0, cv.width, cv.height); drawn = false; };
      S.sheetCancel = () => { if (!done) { done = true; resolve(null); } };
      $('#padUse').onclick = () => {
        if (!drawn) { toast('Draw your signature first'); return; }
        // trim to the ink, with a small margin
        const d = g.getImageData(0, 0, cv.width, cv.height).data;
        let x0 = cv.width, y0 = cv.height, x1 = 0, y1 = 0;
        for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) {
          if (d[(y * cv.width + x) * 4 + 3] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        const m = Math.round(6 * dpr);
        x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(cv.width - 1, x1 + m); y1 = Math.min(cv.height - 1, y1 + m);
        const t = document.createElement('canvas'); t.width = x1 - x0 + 1; t.height = y1 - y0 + 1;
        t.getContext('2d').drawImage(cv, x0, y0, t.width, t.height, 0, 0, t.width, t.height);
        done = true; closeSheet(); resolve(t.toDataURL('image/png'));
      };
    });
  }

  function tint(dataUrl, color) {
    return loadImg(dataUrl).then(img => {
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      g.globalCompositeOperation = 'source-in'; g.fillStyle = color; g.fillRect(0, 0, c.width, c.height);
      return c.toDataURL('image/png');
    });
  }

  async function openSign(i) {
    const p = S.doc && S.doc.pages[i]; if (!p) return;
    let sig = await getSignature();
    if (!sig) { sig = await drawSignature(); if (!sig) return; await DB.putApp({ signature: sig }).catch(e => dbg('save signature failed', e)); }
    S.sign = { i, sig, color: getSet('sigColor', '#111111'), url: URL.createObjectURL(p.out), box: null };
    show('sign');
    $('#sigRemove').hidden = !(p.marks && p.marks.length);
    document.querySelectorAll('#sigColors .chip').forEach(b => b.classList.toggle('on', b.dataset.c === S.sign.color));
    const pg = $('#signPage');
    pg.onload = () => layoutSign(true);
    pg.src = S.sign.url;
    $('#sigImg').src = await tint(sig, S.sign.color);
  }

  // Box position in page fractions; placed bottom-right, 35% of the page width, on first layout.
  function layoutSign(initial) {
    const s = S.sign; if (!s) return;
    const pg = $('#signPage'), stage = $('#signStage').getBoundingClientRect();
    const iw = pg.naturalWidth, ih = pg.naturalHeight; if (!iw) return;
    const sc = Math.min((stage.width - 24) / iw, (stage.height - 24) / ih);
    const w = iw * sc, h = ih * sc;
    s.view = { x: (stage.width - w) / 2, y: (stage.height - h) / 2, w, h };
    Object.assign(pg.style, { left: s.view.x + 'px', top: s.view.y + 'px', width: w + 'px', height: h + 'px' });
    if (initial || !s.box) {
      const si = $('#sigImg'), ar = (si.naturalHeight || 1) / (si.naturalWidth || 3);
      const bw = 0.35, bh = bw * w * ar / h;
      s.box = { x: 0.58, y: Math.min(0.8, 0.95 - bh), w: bw, h: bh };
    }
    placeSigBox();
  }
  function placeSigBox() {
    const s = S.sign, v = s.view, b = s.box;
    Object.assign($('#sigBox').style, { left: v.x + b.x * v.w + 'px', top: v.y + b.y * v.h + 'px', width: b.w * v.w + 'px', height: b.h * v.h + 'px' });
  }

  (function wireSignDrag() {
    const box = $('#sigBox');
    let mode = null, start = null;
    box.addEventListener('pointerdown', ev => {
      const s = S.sign; if (!s || !s.view) return;
      mode = ev.target.classList.contains('sighandle') ? 'size' : 'move';
      start = { x: ev.clientX, y: ev.clientY, b: { ...s.box } };
      box.setPointerCapture(ev.pointerId); ev.preventDefault();
    });
    box.addEventListener('pointermove', ev => {
      const s = S.sign; if (!mode || !s) return;
      const dx = (ev.clientX - start.x) / s.view.w, dy = (ev.clientY - start.y) / s.view.h, b = start.b;
      if (mode === 'move') {
        s.box.x = Math.min(1 - b.w * 0.5, Math.max(-b.w * 0.5, b.x + dx));
        s.box.y = Math.min(1 - b.h * 0.5, Math.max(-b.h * 0.5, b.y + dy));
      } else { // keep the signature's proportions
        const nw = Math.min(1, Math.max(0.06, b.w + dx));
        s.box.w = nw; s.box.h = b.h * nw / b.w;
      }
      placeSigBox();
    });
    const end = () => { mode = null; };
    box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
  })();

  function closeSign() {
    if (S.sign) URL.revokeObjectURL(S.sign.url);
    S.sign = null;
    openPages();
  }

  async function applySign() {
    const s = S.sign, p = S.doc && S.doc.pages[s.i]; if (!s || !p) return;
    busy(true, 'Signing…'); await sleep(20);
    try {
      const b = s.box;
      const mark = { kind: 'sig', img: $('#sigImg').src, x: b.x, y: b.y, w: b.w, h: b.h, rot: p.rot || 0 };
      const img = await blobToImage(p.out);
      const base = drawScaled(img, img.naturalWidth, img.naturalHeight, 99999);
      const c = await drawMarks(base, [mark], p.rot || 0);
      p.out = await canvasToBlob(c, 'image/jpeg', 0.88);
      p.thumb = thumbOf(c); p.w = c.width; p.h = c.height;
      p.marks = (p.marks || []).concat(mark);
      p.rev = uid();
      if (p.ocr) p.ocr = { ...p.ocr, rev: p.rev }; // the text didn't move
      if (!await persist()) return;
      toast('Signed');
    } catch (e) { toast('Could not sign: ' + errMsg(e)); return; }
    finally { busy(false); }
    closeSign();
  }

  // Remove every signature from the page by making it again from the original photo.
  async function removeSigns() {
    const s = S.sign, p = S.doc && S.doc.pages[s.i]; if (!s || !p) return;
    if (!confirm('Remove all signatures from this page?')) return;
    busy(true, 'Removing signatures…'); await sleep(20);
    try {
      await loadCV();
      const img = await blobToImage(p.src);
      const sc = drawScaled(img, img.naturalWidth, img.naturalHeight, 2800);
      const id = sc.getContext('2d').getImageData(0, 0, sc.width, sc.height);
      const wp = CVOps.warp(S.cv, id.data, sc.width, sc.height, p.corners || [[0, 0], [1, 0], [1, 1], [0, 1]], 2400);
      let c = document.createElement('canvas'); c.width = wp.width; c.height = wp.height;
      c.getContext('2d').putImageData(new ImageData(wp.data, wp.width, wp.height), 0, 0);
      for (let k = 0; k < ((p.rot || 0) / 90) % 4; k++) c = rotateCanvas(c);
      if (p.filter && p.filter !== 'original') {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height);
        const f = CVOps.filter(S.cv, d.data, c.width, c.height, p.filter);
        c = document.createElement('canvas'); c.width = f.width; c.height = f.height;
        c.getContext('2d').putImageData(new ImageData(f.data, f.width, f.height), 0, 0);
      }
      p.out = await canvasToBlob(c, 'image/jpeg', 0.88);
      p.thumb = thumbOf(c); p.w = c.width; p.h = c.height;
      delete p.marks; p.rev = uid();
      if (p.ocr) p.ocr = { ...p.ocr, rev: p.rev };
      if (!await persist()) return;
      toast('Signatures removed');
    } catch (e) { toast('Could not remove: ' + errMsg(e)); return; }
    finally { busy(false); }
    closeSign();
  }

  /* ---------- sheet ---------- */
  // openSheet returns an id; async work checks sheetIs(id) before touching a sheet that may have closed.
  function endSheet() { const c = S.sheetCancel; S.sheetCancel = null; if (c) c(); }
  function openSheet(html) { endSheet(); S.sheetSeq++; $('#sheet').innerHTML = html; $('#modal').hidden = false; return S.sheetSeq; }
  function closeSheet() { endSheet(); S.sheetSeq++; $('#modal').hidden = true; $('#sheet').innerHTML = ''; }
  const sheetIs = id => S.sheetSeq === id && !$('#modal').hidden;

  // A small question sheet. Resolves with the chosen button id, or null if dismissed.
  function askChoice(title, text, buttons) {
    return new Promise(resolve => {
      openSheet('<h2></h2><p class="muted"></p><div class="row2">' +
        buttons.map(b => `<button data-c="${b.id}"${b.primary ? ' class="primary"' : ''}></button>`).join('') + '</div>');
      $('#sheet h2').textContent = title; $('#sheet p').textContent = text;
      buttons.forEach(b => { $(`#sheet [data-c="${b.id}"]`).textContent = b.label; });
      let done = false;
      S.sheetCancel = () => { if (!done) { done = true; resolve(null); } };
      document.querySelectorAll('#sheet [data-c]').forEach(el => {
        el.onclick = () => { done = true; const c = el.dataset.c; closeSheet(); resolve(c); };
      });
    });
  }

  /* ---------- sharing ---------- */
  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Must be called directly from a tap (iOS rule). Returns true if the file was shared/saved.
  async function shareFile(blob, name, type) {
    const file = new File([blob], name, { type });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: name });
      } else downloadBlob(blob, name);
      return true;
    } catch (e) {
      if (!e || e.name !== 'AbortError') toast('Share failed: ' + errMsg(e));
      return false;
    }
  }

  /* ---------- export (PDF / images) ---------- */
  const QUALITY = { high: { maxDim: 2400, q: 0.85 }, med: { maxDim: 1700, q: 0.7 }, low: { maxDim: 1200, q: 0.55 } };

  // One page as JPEG data URL at a quality level ({maxDim, q}).
  async function pageJpeg(p, Q) {
    const img = await blobToImage(p.out);
    const c = drawScaled(img, img.naturalWidth, img.naturalHeight, Q.maxDim);
    return { url: c.toDataURL('image/jpeg', Q.q), width: c.width, height: c.height };
  }

  // qual: a QUALITY key or a {maxDim, q} level
  async function buildPdf(pages, size, qual, onProgress) {
    const Q = typeof qual === 'object' && qual ? qual : (QUALITY[qual] || QUALITY.high);
    const { jsPDF } = window.jspdf;
    let pdf = null;
    for (let i = 0; i < pages.length; i++) {
      if (onProgress) onProgress(i + 1, pages.length);
      await sleep(20);
      const c = await pageJpeg(pages[i], Q), url = c.url;
      const land = c.width > c.height;
      let pw, ph;
      if (size === 'fit') { const s = 842 / Math.max(c.width, c.height); pw = c.width * s; ph = c.height * s; }
      else {
        const base = size === 'letter' ? [612, 792] : [595.28, 841.89];
        pw = land ? base[1] : base[0]; ph = land ? base[0] : base[1];
      }
      const fmt = [pw, ph], ori = pw > ph ? 'l' : 'p';
      if (!pdf) pdf = new jsPDF({ unit: 'pt', format: fmt, orientation: ori, compress: true });
      else pdf.addPage(fmt, ori);
      const sc = Math.min(pw / c.width, ph / c.height);
      const iw = c.width * sc, ih = c.height * sc;
      pdf.addImage(url, 'JPEG', (pw - iw) / 2, (ph - ih) / 2, iw, ih);
      try { Smart.pdfTextLayer(pdf, pages[i].ocr, (pw - iw) / 2, (ph - ih) / 2, iw, ih); } catch (e) { dbg('text layer failed', e); }
    }
    return pdf.output('blob');
  }

  /* The best-looking PDF that fits under `target` bytes. The size at each level is estimated from the JPEG sizes
     (they are almost all of the PDF), the levels are searched with Smart.fitSearch, then the real PDF is built and,
     if it still came out too big, the next smaller level is tried. Returns {blob, fits, level}. */
  async function buildPdfFit(pages, size, target, onProgress) {
    const L = Smart.SIZE_LEVELS;
    const textBytes = pages.reduce((s, p) => s + (p.ocr && p.ocr.words ? p.ocr.words.length * 40 : 0), 0);
    const overhead = 3000 + pages.length * 1500 + textBytes;
    let step = 0;
    const measure = async lv => {
      let bytes = overhead;
      for (let i = 0; i < pages.length; i++) {
        if (onProgress) onProgress(`Finding the best quality… ${++step}`);
        await sleep(0);
        bytes += Math.round((await pageJpeg(pages[i], lv)).url.length * 0.75);
      }
      return bytes;
    };
    let { index, fits } = await Smart.fitSearch(L, measure, target);
    for (;;) {
      const blob = await buildPdf(pages, size, L[index], (i, n) => onProgress && onProgress(`Page ${i} of ${n}…`));
      if (blob.size <= target || index === L.length - 1) return { blob, fits: blob.size <= target, level: index };
      index++;
    }
  }

  // A PDF with the saved quality setting, which may be "fit under N MB".
  function pdfWithSavedQuality(pages, size, onProgress) {
    if (getSet('pdfqual', 'high') === 'fit') {
      return buildPdfFit(pages, size, fitTarget(), t => onProgress && onProgress(t)).then(r => r.blob);
    }
    return buildPdf(pages, size, getSet('pdfqual', 'high'), (i, n) => onProgress && onProgress(`page ${i} of ${n}`));
  }
  const fitTarget = () => Math.max(0.1, Number(getSet('fitMB', '2')) || 2) * 1e6; // MB as upload forms count them

  // One page as an image Blob. JPG "high" reuses the stored bytes untouched.
  async function pageImage(p, fmt, qual) {
    if (fmt === 'jpg' && qual === 'high') return p.out;
    const img = await blobToImage(p.out);
    if (fmt === 'png') return canvasToBlob(drawScaled(img, img.naturalWidth, img.naturalHeight, 99999), 'image/png');
    const Q = QUALITY[qual] || QUALITY.med;
    return canvasToBlob(drawScaled(img, img.naturalWidth, img.naturalHeight, Q.maxDim), 'image/jpeg', Q.q);
  }

  function openExport() {
    if (!S.doc || !S.doc.pages.length) { toast('Add a page first'); return; }
    const n = S.doc.pages.length;
    const size = getSet('pdfsize', 'a4'), qual = getSet('pdfqual', 'high'), fmt = getSet('imgfmt', 'jpg');
    const sel = (v, cur) => v === cur ? ' selected' : '';
    S.exp = { kind: getSet('xkind', 'pdf') === 'img' ? 'img' : 'pdf', pick: new Set(S.doc.pages.map((_, i) => i)), result: null };
    S.exp.sheet = openSheet(
      '<h2>Export</h2>' +
      '<div class="seg" id="xKind"><button data-k="pdf">PDF</button><button data-k="img">Images</button></div>' +
      '<label id="xSizeL">Page size<select id="xSize">' +
        `<option value="a4"${sel('a4', size)}>A4</option><option value="letter"${sel('letter', size)}>Letter</option>` +
        `<option value="fit"${sel('fit', size)}>Fit to scan</option></select></label>` +
      '<label id="xFmtL">Image format<select id="xFmt">' +
        `<option value="jpg"${sel('jpg', fmt)}>JPG</option><option value="png"${sel('png', fmt)}>PNG (much larger files)</option></select></label>` +
      '<label id="xQualL">Quality<select id="xQual">' +
        `<option value="high"${sel('high', qual)}>High (larger file)</option><option value="med"${sel('med', qual)}>Medium</option>` +
        `<option value="low"${sel('low', qual)}>Small file</option><option value="fit"${sel('fit', qual)}>Fit under a size…</option></select></label>` +
      `<label id="xFitL">Must be under<span class="inrow"><input id="xFit" inputmode="decimal" autocomplete="off" value="${esc(getSet('fitMB', '2'))}"> MB</span></label>` +
      `<label id="xWhichL">Pages<select id="xWhich"><option value="all">All ${n} pages</option><option value="pick">Choose pages…</option></select></label>` +
      '<div id="xPick" class="pick" hidden></div>' +
      '<div id="xResult" class="result"></div>' +
      '<div class="row2"><button id="xClose">Close</button><button id="xMake" class="primary">Create</button></div>'
    );
    $('#xWhichL').hidden = n < 2;
    const pick = $('#xPick');
    S.doc.pages.forEach((p, i) => {
      const b = document.createElement('button');
      b.className = 'on'; b.dataset.i = i;
      b.innerHTML = '<img alt=""><span></span>';
      b.querySelector('img').src = p.thumb; b.querySelector('span').textContent = i + 1;
      pick.appendChild(b);
    });
    pick.onclick = ev => {
      const b = ev.target.closest('button'); if (!b) return;
      const i = Number(b.dataset.i);
      if (S.exp.pick.has(i)) S.exp.pick.delete(i); else S.exp.pick.add(i);
      b.classList.toggle('on', S.exp.pick.has(i));
      resetExport();
    };
    $('#xKind').onclick = ev => { const b = ev.target.closest('[data-k]'); if (b) { S.exp.kind = b.dataset.k; syncExport(); } };
    $('#xWhich').onchange = () => { pick.hidden = $('#xWhich').value !== 'pick'; resetExport(); };
    $('#xSize').onchange = resetExport;
    $('#xQual').onchange = $('#xFmt').onchange = syncExport;
    $('#xFit').oninput = resetExport;
    $('#xClose').onclick = closeSheet;
    syncExport();
  }

  function syncExport() {
    const img = S.exp.kind === 'img';
    document.querySelectorAll('#xKind [data-k]').forEach(b => b.classList.toggle('on', b.dataset.k === S.exp.kind));
    $('#xSizeL').hidden = img; $('#xFmtL').hidden = !img;
    $('#xQualL').hidden = img && $('#xFmt').value === 'png';
    $('#xQual option[value="high"]').textContent = img ? 'High (original image)' : 'High (larger file)';
    // "fit under a size" is for PDFs (upload forms); for images it falls back to Medium
    const fitOpt = $('#xQual option[value="fit"]');
    fitOpt.hidden = fitOpt.disabled = img;
    if (img && $('#xQual').value === 'fit') $('#xQual').value = 'med';
    $('#xFitL').hidden = img || $('#xQual').value !== 'fit';
    resetExport();
  }

  function resetExport() {
    if (!S.exp || !sheetIs(S.exp.sheet)) return;
    S.exp.result = null; $('#xResult').textContent = '';
    const b = $('#xMake'); b.textContent = S.exp.kind === 'img' ? 'Create images' : 'Create PDF'; b.onclick = makeExport;
  }

  function exportIndexes() {
    const all = S.doc.pages.map((_, i) => i);
    return $('#xWhich').value === 'pick' ? all.filter(i => S.exp.pick.has(i)) : all;
  }

  async function makeExport() {
    const idx = exportIndexes();
    if (!idx.length) { toast('Choose at least one page'); return; }
    const total = S.doc.pages.length, pages = idx.map(i => S.doc.pages[i]);
    const base = safeFile(S.doc.name), qual = $('#xQual').value, kind = S.exp.kind;
    setSet('xkind', kind); setSet('pdfqual', qual);
    busy(true, 'Preparing…');
    try {
      let res;
      if (kind === 'pdf' && qual === 'fit') {
        const mb = Smart.parseAmount($('#xFit').value);
        if (!mb || mb <= 0) { toast('Enter a size in MB, for example 2'); return; }
        setSet('fitMB', String(mb));
        const size = $('#xSize').value; setSet('pdfsize', size);
        const r = await buildPdfFit(pages, size, mb * 1e6, t => busy(true, t));
        res = { blob: r.blob, name: base + '.pdf', type: 'application/pdf',
          label: r.fits ? `${plural(pages.length, 'page')} · PDF · fits under ${mb} MB` : `Smallest possible is still over ${mb} MB · PDF` };
        if (!r.fits) toast(`Even at the lowest quality this PDF is ${fmtSize(r.blob.size)}. Try fewer pages.`, 7000);
      } else if (kind === 'pdf') {
        const size = $('#xSize').value; setSet('pdfsize', size);
        const blob = await buildPdf(pages, size, qual, (i, n) => busy(true, `Page ${i} of ${n}…`));
        res = { blob, name: base + '.pdf', type: 'application/pdf', label: `${plural(pages.length, 'page')} · PDF` };
      } else {
        const fmt = $('#xFmt').value; setSet('imgfmt', fmt);
        const type = fmt === 'png' ? 'image/png' : 'image/jpeg';
        if (pages.length === 1) {
          // A single image is shared as-is: a ZIP with one file in it is just an extra step on the phone.
          const blob = await pageImage(pages[0], fmt, qual);
          const suffix = total > 1 ? ` - page ${idx[0] + 1}` : '';
          res = { blob, name: `${base}${suffix}.${fmt}`, type, label: `1 image · ${fmt.toUpperCase()}` };
        } else {
          const zip = Backup.createZipWriter();
          for (let k = 0; k < pages.length; k++) {
            busy(true, `Image ${k + 1} of ${pages.length}…`); await sleep(20);
            await zip.add(Backup.pageFileName(idx[k] + 1, total, fmt), await pageImage(pages[k], fmt, qual));
          }
          res = { blob: zip.finish(), name: base + '.zip', type: 'application/zip', label: `${pages.length} images · ZIP` };
        }
      }
      if (!sheetIs(S.exp.sheet)) return;
      S.exp.result = res;
      $('#xResult').textContent = `${res.label} · ${fmtSize(res.blob.size)} — ready`;
      const b = $('#xMake'); b.textContent = 'Share / Save';
      b.onclick = () => shareFile(res.blob, res.name, res.type);
    } catch (e) {
      toast('Export failed: ' + errMsg(e));
    } finally { busy(false); }
  }

  /* ---------- "save a copy" after a scan session ---------- */
  // The PDF is built in the background while the sheet is open, so the button tap can call share directly.
  async function offerPdfCopy() {
    const doc = S.doc;
    const id = openSheet(
      '<h2>Saved in the app</h2><p class="muted">Save a PDF copy to Files as well?</p>' +
      '<div id="oInfo" class="result">Preparing PDF…</div>' +
      '<label class="check"><input type="checkbox" id="oNever"> Don’t ask after each scan</label>' +
      '<div class="row2"><button id="oNo">Not now</button><button id="oYes" class="primary" disabled>Preparing…</button></div>');
    let pdf = null;
    const remember = () => { if ($('#oNever').checked) setSet('offerCopy', '0'); };
    $('#oNo').onclick = () => { remember(); closeSheet(); };
    $('#oYes').onclick = async () => {
      if (!pdf) return;
      remember();
      if (await shareFile(pdf.blob, pdf.name, 'application/pdf')) { closeSheet(); toast('PDF copy saved'); }
    };
    try {
      const blob = await pdfWithSavedQuality(doc.pages, getSet('pdfsize', 'a4'), t => {
        if (sheetIs(id)) $('#oInfo').textContent = `Preparing PDF… ${t}`;
      });
      if (!sheetIs(id)) return;
      pdf = { blob, name: safeFile(doc.name) + '.pdf' };
      $('#oInfo').textContent = `${plural(doc.pages.length, 'page')} · ${fmtSize(blob.size)}`;
      const b = $('#oYes'); b.disabled = false; b.textContent = 'Save PDF to Files';
    } catch (e) {
      if (sheetIs(id)) $('#oInfo').textContent = 'Could not prepare the PDF: ' + errMsg(e);
    }
  }

  /* ---------- backup ---------- */
  // Backup and restore never run at the same time.
  async function exclusive(fn, arg) {
    if (S.working) return;
    S.working = true;
    try { await fn(arg); } finally { S.working = false; }
  }

  async function makeBackup() {
    busy(true, 'Preparing backup…');
    await sleep(30);
    try {
      // Recently Deleted is left out: those scans are on their way out.
      const metas = (await DB.listDocs()).filter(m => !Smart.isTrashed(m));
      if (!metas.length) { toast('There are no scans to back up yet.'); return; }
      metas.sort((a, b) => a.created - b.created);
      const builtAt = Date.now();
      const entries = [];
      for (const meta of metas) {
        const data = await DB.getData(meta.id);
        if (data) entries.push({ meta, pages: data.pages || [] });
      }
      const plan = Backup.planBackup(entries, { appVersion: APP_VERSION, now: builtAt });
      const zip = Backup.createZipWriter();
      await zip.add('backup.json', JSON.stringify(plan.manifest, null, 1));
      for (let i = 0; i < plan.files.length; i++) {
        const f = plan.files[i];
        if (i % 3 === 0) { busy(true, `Packing ${i + 1} of ${plan.files.length}…`); await sleep(0); }
        await zip.add(f.path, entries[f.doc].pages[f.page][f.kind]);
      }
      const blob = zip.finish();
      const name = Backup.backupFileName(new Date(builtAt));
      const { scans, pages } = plan.manifest.counts;
      busy(false);
      openSheet(
        '<h2>Backup ready</h2><div class="result"></div>' +
        '<p class="muted">Tap “Save to Files” and pick a folder. iCloud Drive is safest: it survives losing or resetting the phone.</p>' +
        '<div class="row2"><button id="bkClose">Close</button><button id="bkSave" class="primary">Save to Files</button></div>');
      $('#sheet .result').textContent = `${plural(scans, 'scan')} · ${plural(pages, 'page')} · ${fmtSize(blob.size)}` +
        (plan.skipped ? ` (${plural(plan.skipped, 'damaged page')} left out)` : '');
      $('#bkClose').onclick = closeSheet;
      $('#bkSave').onclick = async () => {
        if (!await shareFile(blob, name, 'application/zip')) return;
        await saveBackupState(builtAt, scans, pages);
        toast('Backup saved');
        openLibrary();
      };
    } catch (e) {
      dbg('backup failed', e);
      toast('Backup failed: ' + errMsg(e), 6000);
    } finally { busy(false); }
  }

  /* ---------- restore ---------- */
  async function restoreBackup(file) {
    busy(true, 'Reading backup…');
    await sleep(30);
    const summary = { restored: 0, pages: 0, skipped: 0, failed: [] };
    try {
      const index = await Backup.readZip(file);
      const mEntry = index.get('backup.json');
      if (!mEntry) throw new Error('This ZIP is not a KamSkanner backup (backup.json is missing).');
      let manifest;
      try { manifest = JSON.parse(new TextDecoder().decode(await Backup.entryData(file, mEntry))); }
      catch (e) { throw new Error('backup.json is damaged (' + errMsg(e) + ').'); }
      const plan = Backup.parseManifest(manifest, p => index.has(p));
      plan.problems.forEach(p => summary.failed.push(`${p.name}: ${p.reason}`));
      if (!plan.docs.length) throw new Error('The backup contains no scans that can be restored.');

      const allMetas = await DB.listDocs();
      // Only live scans count as "already here"; one sitting in Recently Deleted is restored next to it.
      const existing = new Set(allMetas.filter(m => !Smart.isTrashed(m)).map(d => d.id));
      const trashedIds = new Set(allMetas.filter(Smart.isTrashed).map(d => d.id));
      const wasEmpty = existing.size === 0;
      const conflicts = plan.docs.filter(d => existing.has(d.id)).length;
      let mode = 'skip';
      if (conflicts) {
        busy(false);
        mode = await askChoice('Some scans are already here',
          `${plural(conflicts, 'scan')} in this backup already ${conflicts === 1 ? 'exists' : 'exist'} in the app. Nothing will be overwritten.`,
          [{ id: 'skip', label: 'Skip them', primary: true }, { id: 'both', label: 'Keep both' }]);
        if (!mode) return;
      }

      for (let n = 0; n < plan.docs.length; n++) {
        const d = plan.docs[n];
        busy(true, `Restoring ${n + 1} of ${plan.docs.length}…`);
        await sleep(0);
        const clash = existing.has(d.id);
        if (clash && mode === 'skip') { summary.skipped++; continue; }
        try {
          const pages = [];
          for (const p of d.pages) {
            const out = new Blob([await Backup.entryData(file, index.get(p.out))], { type: 'image/jpeg' });
            const img = await blobToImage(out); // proves the image decodes
            const src = p.src ? new Blob([await Backup.entryData(file, index.get(p.src))], { type: 'image/jpeg' }) : out;
            const page = {
              id: p.id || uid(), src, corners: p.corners, filter: p.filter, rot: p.rot, out,
              w: img.naturalWidth, h: img.naturalHeight,
              thumb: drawScaled(img, img.naturalWidth, img.naturalHeight, 260).toDataURL('image/jpeg', 0.7),
              rev: uid(),
            };
            if (p.ocr) page.ocr = { ...p.ocr, rev: page.rev };
            if (p.marks) page.marks = p.marks;
            if (p.fields) page.fields = p.fields;
            pages.push(page);
          }
          const id = clash || trashedIds.has(d.id) ? uid() : d.id;
          const name = clash ? `${d.name} (restored)` : d.name;
          const meta = metaOf({ id, name, created: d.created, updated: d.updated, pages, fields: d.fields || undefined });
          await DB.save(meta, { id, pages });
          if (!await DB.verify(id, pages.length)) throw new Error('could not be read back after saving');
          existing.add(id);
          summary.restored++; summary.pages += pages.length;
        } catch (e) {
          dbg('restore doc failed', d.name, e);
          if (isQuota(e)) { summary.failed.push(`${d.name}: storage full, restore stopped`); break; }
          summary.failed.push(`${d.name}: ${errMsg(e)}`);
        }
      }
      await noteDocCount();
      // Restoring into an empty app: these scans are, by definition, in a backup already.
      if (wasEmpty && summary.restored && !S.backup.at && plan.created) {
        await saveBackupState(plan.created, summary.restored, summary.pages);
      }
    } catch (e) {
      dbg('restore failed', e);
      busy(false);
      toast('Restore failed: ' + errMsg(e), 8000);
      return;
    } finally { busy(false); }

    await openLibrary();
    openSheet('<h2>Restore finished</h2><div class="result"></div><p class="muted" id="rsFail"></p>' +
      '<div class="row2"><button id="rsOk" class="primary">OK</button></div>');
    $('#sheet .result').textContent = `Restored ${plural(summary.restored, 'scan')} (${plural(summary.pages, 'page')})` +
      (summary.skipped ? `, skipped ${summary.skipped} already in the app` : '') + '.';
    $('#rsFail').textContent = summary.failed.length ? 'Not restored: ' + summary.failed.join('; ') : '';
    $('#rsOk').onclick = closeSheet;
  }

  /* ---------- settings & storage ---------- */
  async function openSettings() {
    const id = openSheet(
      '<h2>Settings</h2>' +
      '<label class="check"><input type="checkbox" id="stOffer"> Offer to save a PDF copy after each scan</label>' +
      '<label class="check"><input type="checkbox" id="stOcr"> Read text of new scans automatically (on the phone)</label>' +
      '<div class="row2"><button id="stSig">Draw a new signature</button></div>' +
      '<h3>Storage</h3><dl class="kv" id="stInfo"><dt>Checking…</dt><dd></dd></dl><p class="muted" id="stAdvice"></p>' +
      '<div class="row2"><button id="stDebug"></button><button id="stClose" class="primary">Close</button></div>');
    $('#stOffer').checked = getSet('offerCopy', '1') === '1';
    $('#stOffer').onchange = ev => setSet('offerCopy', ev.target.checked ? '1' : '0');
    $('#stOcr').checked = getSet('autoOcr', '1') === '1';
    $('#stOcr').onchange = ev => setSet('autoOcr', ev.target.checked ? '1' : '0');
    $('#stSig').onclick = async () => {
      const sig = await drawSignature();
      if (sig) { try { await DB.putApp({ signature: sig }); toast('Signature saved'); } catch (e) { toast('Could not save: ' + errMsg(e)); } }
    };
    $('#stDebug').textContent = window.DBG && window.DBG.on ? 'Hide debug panel' : 'Show debug panel';
    $('#stDebug').onclick = () => { if (window.DBG) window.DBG.toggle(); closeSheet(); };
    $('#stClose').onclick = closeSheet;

    await requestPersist();
    let usage = null, quota = null, docs = [];
    try { const e = await navigator.storage.estimate(); usage = e.usage; quota = e.quota; } catch { /* unsupported */ }
    try { docs = await DB.listDocs(); } catch { /* shown elsewhere */ }
    if (!sheetIs(id)) return;
    const pages = docs.reduce((s, d) => s + (d.count || 0), 0);
    const rows = [
      ['Scans', `${docs.length} (${plural(pages, 'page')})`],
      ['Space used', usage != null ? fmtSize(usage) + (quota ? ` of about ${fmtSize(quota)}` : '') : 'unknown'],
      ['Protected', S.persisted === true ? 'Yes' : S.persisted === false ? 'No' : 'unknown'],
      ['Running as', isStandalone() ? 'Home Screen app' : 'Safari tab'],
      ['Last backup', S.backup.at ? fmtDate(S.backup.at) : 'never'],
      ['App version', APP_VERSION],
    ];
    const dl = $('#stInfo'); dl.innerHTML = '';
    for (const [k, v] of rows) {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k; dd.textContent = v; dl.append(dt, dd);
    }
    const advice = [];
    if (!isStandalone()) advice.push('You are in a Safari tab. Its scans are separate from the Home Screen app; use the Home Screen icon.');
    advice.push(S.persisted
      ? 'iPhone has agreed not to clear this app’s data automatically.'
      : 'iPhone may clear this app’s data if storage runs low or the app isn’t used for a while.');
    advice.push('Removing the app from the Home Screen deletes every scan in it. Keep a backup in Files (iCloud Drive).');
    if (quota && usage / quota > 0.8) advice.push('Storage is nearly full: back up, then delete old scans.');
    $('#stAdvice').textContent = advice.join(' ');
  }

  /* ---------- wiring ---------- */
  $('#btnNew').onclick = () => { S.doc = null; S.queue = []; S.sessionAdded = 0; openCamera(); };
  $('#tipClose').onclick = () => { setSet('tipDismissed', '1'); $('#installTip').hidden = true; };
  $('#docList').addEventListener('click', ev => {
    const row = ev.target.closest('.row'); if (row) openDoc(row.dataset.id);
  });
  $('#btnBackup').onclick = $('#bannerBackup').onclick = () => exclusive(makeBackup);
  $('#btnRestore').onclick = $('#lostRestore').onclick = () => $('#fileRestore').click();
  $('#lostDismiss').onclick = () => { setSet('docCount', '0'); $('#lostPanel').hidden = true; openLibrary(); };
  $('#btnSettings').onclick = openSettings;
  $('#btnExpenses').onclick = openExpenses;
  $('#trashRow').onclick = openTrash;
  $('#libSearch').oninput = renderLibList;
  $('#expBack').onclick = openLibrary;
  $('#expMonth').onchange = $('#expKind').onchange = renderExpenses;
  $('#expList').addEventListener('click', ev => { const r = ev.target.closest('.row'); if (r) editExpense(r.dataset.key); });
  $('#expExport').onclick = openExpenseExport;
  $('#expRead').onclick = async () => {
    const ids = (S.expDocs || []).filter(m => !m.fields).map(m => m.id);
    await readWithProgress(ids);
    openExpenses();
  };
  $('#btnDetails').onclick = () => openDetails();
  $('#signCancel').onclick = closeSign;
  $('#signDone').onclick = applySign;
  $('#sigRemove').onclick = removeSigns;
  $('#sigNew').onclick = async () => {
    const sig = await drawSignature(); if (!sig || !S.sign) return;
    await DB.putApp({ signature: sig }).catch(e => dbg('save signature failed', e));
    S.sign.sig = sig; $('#sigImg').src = await tint(sig, S.sign.color); layoutSign(true);
  };
  $('#sigColors').onclick = async ev => {
    const b = ev.target.closest('[data-c]'); if (!b || !S.sign) return;
    S.sign.color = b.dataset.c; setSet('sigColor', b.dataset.c);
    document.querySelectorAll('#sigColors .chip').forEach(x => x.classList.toggle('on', x === b));
    $('#sigImg').src = await tint(S.sign.sig, S.sign.color);
  };
  $('#fileRestore').onchange = ev => {
    const f = ev.target.files[0]; ev.target.value = '';
    if (f) exclusive(restoreBackup, f);
  };
  (() => { // tap the title 5 times to toggle the debug panel
    let taps = 0, last = 0;
    $('#libTitle').addEventListener('click', () => {
      const now = Date.now(); taps = now - last < 1500 ? taps + 1 : 1; last = now;
      if (taps >= 5 && window.DBG) { taps = 0; window.DBG.toggle(); toast(window.DBG.on ? 'Debug panel on' : 'Debug panel off'); }
    });
  })();

  $('#btnShutter').onclick = shutter;
  $('#camTap').onclick = attachVideo;
  $('#btnTorch').onclick = toggleTorch;
  $('#video').addEventListener('click', onVideoTap);
  $('#btnCamDone').onclick = () => {
    if (!S.doc || !S.doc.pages.length) { openLibrary(); return; }
    const offer = S.sessionAdded > 0 && getSet('offerCopy', '1') === '1';
    S.sessionAdded = 0;
    openPages();
    if (offer) offerPdfCopy();
  };
  $('#btnImport').onclick = () => $('#fileImport').click();
  $('#btnNative').onclick = () => $('#fileNative').click();
  $('#fileImport').onchange = ev => {
    const files = [...ev.target.files]; ev.target.value = '';
    if (!files.length) return;
    S.origin = 'import'; S.queue = files.slice(1);
    startFromFile(files[0]);
  };
  $('#fileNative').onchange = ev => {
    const f = ev.target.files[0]; ev.target.value = '';
    if (!f) return;
    S.origin = 'camera'; S.queue = [];
    startFromFile(f);
  };

  $('#editCancel').onclick = afterEdit;
  $('#editNext').onclick = () => { if (!S.edit) return; if (S.edit.mode === 'crop') toFilter(); else finishEdit(); };
  $('#btnAuto').onclick = autoDetect;
  $('#btnFull').onclick = () => { if (S.edit) { S.edit.corners = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawCrop(); } };
  $('#btnBackCrop').onclick = () => { if (!S.edit) return; setEditMode('crop'); layoutCrop(); drawCrop(); };
  $('#btnEditRotate').onclick = async () => {
    const e = S.edit; if (!e || !e.warped) return;
    e.warped = rotateCanvas(e.warped); e.rot = (e.rot + 90) % 360; e.cache = {};
    await applyFilter(e.filter);
  };
  document.querySelectorAll('.chip').forEach(b => { b.onclick = () => applyFilter(b.dataset.filter); });

  $('#pagesBack').onclick = async () => {
    if (S.doc && S.doc.pages.length === 0) { try { await DB.remove(S.doc.id); await noteDocCount(); } catch { /* ignore */ } }
    openLibrary();
  };
  $('#btnAddPage').onclick = () => { S.queue = []; S.sessionAdded = 0; openCamera(); };
  $('#btnExport').onclick = openExport;
  $('#btnDeleteDoc').onclick = async () => {
    if (!S.doc) return;
    const id = S.doc.id, name = S.doc.name;
    if (!S.doc.pages.length) { try { await DB.remove(id); } catch { /* nothing saved yet */ } openLibrary(); return; }
    try { await trashDoc(id); } catch (e) { toast('Delete failed: ' + errMsg(e)); return; }
    await openLibrary();
    toast(`“${name}” moved to Recently Deleted`, 0, { label: 'Undo', run: async () => { if (await restoreTrashed(id, true)) openLibrary(); } });
  };
  $('#docName').onchange = async ev => {
    const v = ev.target.value.trim();
    S.doc.name = v || defaultName(); ev.target.value = S.doc.name;
    if (S.doc.pages.length) await persist();
  };
  $('#pageGrid').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-a]'); if (!btn) return;
    const card = btn.closest('.card'); pageAction(Number(card.dataset.i), btn.dataset.a);
  });
  $('#modal').addEventListener('click', ev => { if (ev.target.id === 'modal') closeSheet(); });

  window.addEventListener('resize', () => {
    if (S.view === 'sign') { layoutSign(false); return; }
    const e = S.edit; if (!e) return;
    if (e.mode === 'crop') { layoutCrop(); drawCrop(); } else fitPreview();
  });

  // iOS stops or pauses the camera when the app goes to the background; restart it on return.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || S.view !== 'camera') return;
    if (streamLive()) attachVideo(); else openCamera();
  });

  if (window.DBG) window.DBG.setStatus(cameraStatus);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  requestPersist();
  loadBackupState().finally(openLibrary);
})();
