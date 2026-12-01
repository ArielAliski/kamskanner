'use strict';
(() => {
  /* ---------- tiny helpers ---------- */
  const $ = s => document.querySelector(s);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  function getSet(k, d) { try { const v = localStorage.getItem('scn_' + k); return v == null ? d : v; } catch { return d; } }
  function setSet(k, v) { try { localStorage.setItem('scn_' + k, v); } catch { /* ignore */ } }

  let toastTimer;
  function toast(msg, ms = 3800) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), ms);
  }
  function busy(on, text) { $('#busy').hidden = !on; if (text) $('#busyText').textContent = text; }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function defaultName() {
    const d = new Date();
    return `Scan ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}.${pad2(d.getMinutes())}`;
  }
  function fmtDate(ts) {
    try { return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
    catch { return new Date(ts).toString(); }
  }
  function fmtSize(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
  function safeFile(n) { return (n || 'scan').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'scan'; }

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
  const DB = (() => {
    let dbp;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('scanner', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('docs', { keyPath: 'id' });
        r.result.createObjectStore('data', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const txDone = t => new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
    return {
      async listDocs() { const db = await open(); return p(db.transaction('docs').objectStore('docs').getAll()); },
      async getData(id) { const db = await open(); return p(db.transaction('data').objectStore('data').get(id)); },
      async save(meta, data) {
        const db = await open();
        const t = db.transaction(['docs', 'data'], 'readwrite');
        t.objectStore('docs').put(meta); t.objectStore('data').put(data);
        return txDone(t);
      },
      async remove(id) {
        const db = await open();
        const t = db.transaction(['docs', 'data'], 'readwrite');
        t.objectStore('docs').delete(id); t.objectStore('data').delete(id);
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
    cv: null,
    cvPromise: null,
    pdf: null,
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

  /* ---------- views ---------- */
  const VIEWS = ['library', 'camera', 'edit', 'pages'];
  function show(name) {
    VIEWS.forEach(v => { $('#view-' + v).hidden = v !== name; });
    if (name !== 'camera' && name !== 'edit') stopCamera();
    closeSheet();
  }

  /* ---------- library ---------- */
  async function openLibrary() {
    S.doc = null; S.queue = [];
    show('library');
    let docs = [];
    try { docs = await DB.listDocs(); } catch (e) { toast('Storage unavailable: ' + (e.message || e)); }
    docs.sort((a, b) => b.updated - a.updated);
    const list = $('#docList'); list.innerHTML = '';
    $('#emptyLib').hidden = docs.length > 0;
    for (const d of docs) {
      const row = document.createElement('button');
      row.className = 'row'; row.dataset.id = d.id;
      row.innerHTML = '<img alt=""><div class="meta"><div class="name"></div><div class="sub"></div></div><span class="chev">›</span>';
      if (d.thumb) row.querySelector('img').src = d.thumb;
      row.querySelector('.name').textContent = d.name;
      row.querySelector('.sub').textContent = `${d.count} page${d.count === 1 ? '' : 's'} · ${fmtDate(d.updated)}`;
      list.appendChild(row);
    }
    const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    $('#installTip').hidden = standalone || getSet('tipDismissed', '0') === '1';
  }

  async function openDoc(id) {
    busy(true, 'Opening…');
    try {
      const metas = await DB.listDocs();
      const meta = metas.find(m => m.id === id);
      const data = await DB.getData(id);
      if (!meta || !data) throw new Error('Scan not found');
      S.doc = { ...meta, pages: data.pages || [] };
      openPages();
    } catch (e) { toast('Could not open: ' + (e.message || e)); }
    finally { busy(false); }
  }

  async function persist() {
    const d = S.doc; if (!d) return;
    d.updated = Date.now(); d.count = d.pages.length; d.thumb = d.pages[0] ? d.pages[0].thumb : null;
    const meta = { id: d.id, name: d.name, created: d.created, updated: d.updated, count: d.count, thumb: d.thumb };
    try {
      await DB.save(meta, { id: d.id, pages: d.pages });
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    } catch (e) { toast('Could not save: ' + (e.message || e)); }
  }

  /* ---------- camera ---------- */
  function stopCamera() {
    clearInterval(S.meter); S.meter = null;
    if (S.stream) { S.stream.getTracks().forEach(t => t.stop()); S.stream = null; }
    const v = $('#video'); if (v) v.srcObject = null;
  }

  async function openCamera() {
    S.origin = 'camera';
    show('camera');
    $('#camError').hidden = true; $('#camHint').hidden = true;
    const live = S.stream && S.stream.getVideoTracks().some(t => t.readyState === 'live');
    if (!live) {
      stopCamera();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return camError('This browser can’t open the camera here.');
      }
      try {
        S.stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
          audio: false,
        });
      } catch (err) {
        const msg = err && err.name === 'NotAllowedError'
          ? 'Camera access is blocked. Allow it in iPhone Settings → Safari → Camera, then try again.'
          : err && err.name === 'NotFoundError' ? 'No camera was found on this device.'
          : 'Couldn’t start the camera (' + ((err && err.name) || 'error') + ').';
        return camError(msg);
      }
    }
    const v = $('#video');
    v.srcObject = S.stream;
    try { await v.play(); } catch { /* autoplay quirks */ }
    startLightMeter();
    loadCV().catch(() => {}); // warm up the engine while the user lines up the page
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
      if (avg < 45) { hint.textContent = 'Too dark — find more light'; hint.hidden = false; }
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
    } catch (e) { busy(false); toast('Capture failed: ' + (e.message || e)); }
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
        pageId: opts.pageId || null,
        mode: 'crop', warped: null, cache: {}, view: null,
      };
      setEditMode('crop');
      layoutCrop();
      if (!S.edit.corners) await autoDetect();
      else drawCrop();
    } catch (e) {
      toast('Could not open photo: ' + (e.message || e));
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
      const corners = CVOps.detectCorners(S.cv, id.data, small.width, small.height);
      if (corners) e.corners = corners;
      else { e.corners = DEFAULT_CORNERS(); toast('Couldn’t find the page edges — drag the corners to fit.'); }
    } catch (err) {
      e.corners = DEFAULT_CORNERS();
      toast('Auto-detect unavailable (' + (err.message || err) + '). Drag the corners.');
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
      toast('Could not process the page: ' + (err.message || err));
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
      const blob = await canvasToBlob(out, 'image/jpeg', 0.88);
      const page = {
        id: e.pageId || uid(), src: e.srcBlob, corners: e.corners, filter: e.filter, rot: e.rot,
        out: blob, w: out.width, h: out.height, thumb: thumbOf(out),
      };
      setSet('filter', e.filter);
      if (!S.doc) S.doc = { id: uid(), name: defaultName(), created: Date.now(), pages: [] };
      if (e.pageIndex != null && S.doc.pages[e.pageIndex]) S.doc.pages[e.pageIndex] = page;
      else S.doc.pages.push(page);
      await persist();
    } catch (err) {
      busy(false); toast('Could not save the page: ' + (err.message || err)); return;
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
    else if (a === 'del') { if (!confirm('Delete page ' + (i + 1) + '?')) return; pages.splice(i, 1); }
    else if (a === 'rot') {
      busy(true, 'Rotating…');
      try {
        const img = await blobToImage(p.out);
        const c = rotateCanvas(drawScaled(img, img.naturalWidth, img.naturalHeight, 99999));
        p.out = await canvasToBlob(c, 'image/jpeg', 0.88);
        p.w = c.width; p.h = c.height; p.thumb = thumbOf(c); p.rot = ((p.rot || 0) + 90) % 360;
      } catch (e) { toast('Rotate failed: ' + (e.message || e)); } finally { busy(false); }
    }
    else if (a === 'edit') {
      S.origin = 'pages';
      await startEdit(p.src, { pageIndex: i, corners: p.corners, filter: p.filter, rot: p.rot || 0, pageId: p.id });
      return;
    }
    else if (a === 'view') { viewPage(p); return; }
    else return;
    await persist(); renderGrid();
  }

  function viewPage(p) {
    const url = URL.createObjectURL(p.out);
    openSheet('<img class="big" alt=""><div class="row2"><button id="vClose" class="primary">Close</button></div>');
    $('#sheet img').src = url;
    const done = () => { URL.revokeObjectURL(url); closeSheet(); };
    $('#vClose').onclick = done;
  }

  /* ---------- sheet / export ---------- */
  function openSheet(html) { $('#sheet').innerHTML = html; $('#modal').hidden = false; }
  function closeSheet() { $('#modal').hidden = true; $('#sheet').innerHTML = ''; }

  function openExport() {
    if (!S.doc || !S.doc.pages.length) { toast('Add a page first'); return; }
    S.pdf = null;
    const size = getSet('pdfsize', 'a4'), qual = getSet('pdfqual', 'high');
    const sel = (v, cur) => v === cur ? ' selected' : '';
    openSheet(
      '<h2>Export PDF</h2>' +
      '<label>Page size<select id="xSize">' +
        `<option value="a4"${sel('a4', size)}>A4</option><option value="letter"${sel('letter', size)}>Letter</option>` +
        `<option value="fit"${sel('fit', size)}>Fit to scan</option></select></label>` +
      '<label>Quality<select id="xQual">' +
        `<option value="high"${sel('high', qual)}>High (larger file)</option><option value="med"${sel('med', qual)}>Medium</option>` +
        `<option value="low"${sel('low', qual)}>Small file</option></select></label>` +
      '<div id="xResult" class="result"></div>' +
      '<div class="row2"><button id="xClose">Close</button><button id="xMake" class="primary">Create PDF</button></div>'
    );
    $('#xClose').onclick = closeSheet;
    $('#xMake').onclick = makePdf;
    $('#xSize').onchange = $('#xQual').onchange = () => { S.pdf = null; $('#xResult').textContent = ''; resetMakeButton(); };
  }

  function resetMakeButton() {
    const b = $('#xMake'); b.textContent = 'Create PDF'; b.onclick = makePdf;
  }

  async function makePdf() {
    const size = $('#xSize').value, qual = $('#xQual').value;
    setSet('pdfsize', size); setSet('pdfqual', qual);
    const Q = { high: { maxDim: 2400, q: 0.85 }, med: { maxDim: 1700, q: 0.7 }, low: { maxDim: 1200, q: 0.55 } }[qual];
    const pages = S.doc.pages;
    busy(true, 'Building PDF…');
    try {
      const { jsPDF } = window.jspdf;
      let pdf = null;
      for (let i = 0; i < pages.length; i++) {
        $('#busyText').textContent = `Page ${i + 1} of ${pages.length}…`;
        await sleep(20);
        const img = await blobToImage(pages[i].out);
        const c = drawScaled(img, img.naturalWidth, img.naturalHeight, Q.maxDim);
        const url = c.toDataURL('image/jpeg', Q.q);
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
      }
      const blob = pdf.output('blob');
      S.pdf = { blob, name: safeFile(S.doc.name) + '.pdf' };
      $('#xResult').textContent = `${pages.length} page${pages.length === 1 ? '' : 's'} · ${fmtSize(blob.size)} — ready`;
      const b = $('#xMake'); b.textContent = 'Share / Save'; b.onclick = sharePdf;
    } catch (e) {
      toast('PDF failed: ' + (e.message || e));
    } finally { busy(false); }
  }

  async function sharePdf() {
    if (!S.pdf) return;
    const file = new File([S.pdf.blob], S.pdf.name, { type: 'application/pdf' });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: S.pdf.name });
      } else {
        const url = URL.createObjectURL(S.pdf.blob);
        const a = document.createElement('a'); a.href = url; a.download = S.pdf.name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    } catch (e) {
      if (e && e.name !== 'AbortError') toast('Share failed: ' + (e.message || e));
    }
  }

  /* ---------- wiring ---------- */
  $('#btnNew').onclick = () => { S.doc = null; S.queue = []; openCamera(); };
  $('#tipClose').onclick = () => { setSet('tipDismissed', '1'); $('#installTip').hidden = true; };
  $('#docList').addEventListener('click', ev => {
    const row = ev.target.closest('.row'); if (row) openDoc(row.dataset.id);
  });

  $('#btnShutter').onclick = shutter;
  $('#btnCamDone').onclick = () => { if (S.doc && S.doc.pages.length) openPages(); else openLibrary(); };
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
    if (S.doc && S.doc.pages.length === 0) { try { await DB.remove(S.doc.id); } catch { /* ignore */ } }
    openLibrary();
  };
  $('#btnAddPage').onclick = () => { S.queue = []; openCamera(); };
  $('#btnExport').onclick = openExport;
  $('#btnDeleteDoc').onclick = async () => {
    if (!S.doc || !confirm('Delete this whole scan? This can’t be undone.')) return;
    try { await DB.remove(S.doc.id); } catch (e) { toast('Delete failed: ' + (e.message || e)); return; }
    openLibrary();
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
    const e = S.edit; if (!e) return;
    if (e.mode === 'crop') { layoutCrop(); drawCrop(); } else fitPreview();
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  openLibrary();
})();
