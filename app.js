'use strict';
(() => {
  // Shown in backups and the settings sheet. Keep in step with CACHE in sw.js.
  const APP_VERSION = 'v3';

  /* ---------- tiny helpers ---------- */
  const $ = s => document.querySelector(s);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const dbg = (...a) => { if (window.DBG) window.DBG.log(...a); };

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
      async remove(id) {
        const db = await open();
        const t = db.transaction(['docs', 'data'], 'readwrite');
        t.objectStore('docs').delete(id); t.objectStore('data').delete(id);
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

  /* ---------- views ---------- */
  const VIEWS = ['library', 'camera', 'edit', 'pages'];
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
    let docs = [], failed = false;
    try { docs = await DB.listDocs(); } catch (e) { failed = true; toast('Storage unavailable: ' + errMsg(e), 6000); }
    docs.sort((a, b) => b.updated - a.updated);
    const list = $('#docList'); list.innerHTML = '';
    $('#emptyLib').hidden = docs.length > 0;
    for (const d of docs) {
      const row = document.createElement('button');
      row.className = 'row'; row.dataset.id = d.id;
      row.innerHTML = '<img alt=""><div class="meta"><div class="name"></div><div class="sub"></div></div><span class="chev">›</span>';
      if (d.thumb) row.querySelector('img').src = d.thumb;
      row.querySelector('.name').textContent = d.name;
      row.querySelector('.sub').textContent = `${plural(d.count, 'page')} · ${fmtDate(d.updated)}`;
      list.appendChild(row);
    }
    $('#installTip').hidden = isStandalone() || getSet('tipDismissed', '0') === '1';

    // Loss detection: the DB is empty but this app is known to have held scans.
    if (docs.length) { setSet('hadData', '1'); setSet('docCount', String(docs.length)); }
    const lost = !failed && !docs.length && getSet('hadData', '0') === '1' && Number(getSet('docCount', '0')) > 0;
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

  // Save the current doc, then read it back. Returns true when the data is safely stored.
  async function persist() {
    const d = S.doc; if (!d) return false;
    d.updated = Date.now(); d.count = d.pages.length; d.thumb = d.pages[0] ? d.pages[0].thumb : null;
    const meta = { id: d.id, name: d.name, created: d.created, updated: d.updated, count: d.count, thumb: d.thumb };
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
        pageId: opts.pageId || null,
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
      const corners = CVOps.detectCorners(S.cv, id.data, small.width, small.height);
      if (corners) e.corners = corners;
      else { e.corners = DEFAULT_CORNERS(); toast('Couldn’t find the page edges — drag the corners to fit.'); }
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
      const blob = await canvasToBlob(out, 'image/jpeg', 0.88);
      const page = {
        id: e.pageId || uid(), src: e.srcBlob, corners: e.corners, filter: e.filter, rot: e.rot,
        out: blob, w: out.width, h: out.height, thumb: thumbOf(out),
      };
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
      } catch (e) { toast('Rotate failed: ' + errMsg(e)); } finally { busy(false); }
    }
    else if (a === 'edit') {
      S.origin = 'pages';
      await startEdit(p.src, { pageIndex: i, corners: p.corners, filter: p.filter, rot: p.rot || 0, pageId: p.id });
      return;
    }
    else if (a === 'view') { viewPage(p, i); return; }
    else return;
    await persist(); renderGrid();
  }

  function viewPage(p, i) {
    const url = URL.createObjectURL(p.out);
    openSheet('<img class="big" alt=""><div class="row2"><button id="vShare">Share page</button>' +
      '<button id="vClose" class="primary">Close</button></div>');
    $('#sheet img').src = url;
    S.sheetCancel = () => URL.revokeObjectURL(url);
    $('#vClose').onclick = closeSheet;
    // The page image already exists, so sharing can run straight from this tap.
    $('#vShare').onclick = () => shareFile(p.out, `${safeFile(S.doc.name)} - page ${i + 1}.jpg`, 'image/jpeg');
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

  async function buildPdf(pages, size, qual, onProgress) {
    const Q = QUALITY[qual] || QUALITY.high;
    const { jsPDF } = window.jspdf;
    let pdf = null;
    for (let i = 0; i < pages.length; i++) {
      if (onProgress) onProgress(i + 1, pages.length);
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
    return pdf.output('blob');
  }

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
        `<option value="low"${sel('low', qual)}>Small file</option></select></label>` +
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
    $('#xSize').onchange = $('#xQual').onchange = resetExport;
    $('#xFmt').onchange = syncExport;
    $('#xClose').onclick = closeSheet;
    syncExport();
  }

  function syncExport() {
    const img = S.exp.kind === 'img';
    document.querySelectorAll('#xKind [data-k]').forEach(b => b.classList.toggle('on', b.dataset.k === S.exp.kind));
    $('#xSizeL').hidden = img; $('#xFmtL').hidden = !img;
    $('#xQualL').hidden = img && $('#xFmt').value === 'png';
    $('#xQual option[value="high"]').textContent = img ? 'High (original image)' : 'High (larger file)';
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
      if (kind === 'pdf') {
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
      const blob = await buildPdf(doc.pages, getSet('pdfsize', 'a4'), getSet('pdfqual', 'high'), (i, n) => {
        if (sheetIs(id)) $('#oInfo').textContent = `Preparing PDF… page ${i} of ${n}`;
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
      const metas = await DB.listDocs();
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

      const existing = new Set((await DB.listDocs()).map(d => d.id));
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
            pages.push({
              id: p.id || uid(), src, corners: p.corners, filter: p.filter, rot: p.rot, out,
              w: img.naturalWidth, h: img.naturalHeight,
              thumb: drawScaled(img, img.naturalWidth, img.naturalHeight, 260).toDataURL('image/jpeg', 0.7),
            });
          }
          const id = clash ? uid() : d.id;
          const name = clash ? `${d.name} (restored)` : d.name;
          const meta = { id, name, created: d.created, updated: d.updated, count: pages.length, thumb: pages[0].thumb };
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
      '<h3>Storage</h3><dl class="kv" id="stInfo"><dt>Checking…</dt><dd></dd></dl><p class="muted" id="stAdvice"></p>' +
      '<div class="row2"><button id="stDebug"></button><button id="stClose" class="primary">Close</button></div>');
    $('#stOffer').checked = getSet('offerCopy', '1') === '1';
    $('#stOffer').onchange = ev => setSet('offerCopy', ev.target.checked ? '1' : '0');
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
    if (!S.doc || !confirm('Delete this whole scan? This can’t be undone.')) return;
    try { await DB.remove(S.doc.id); await noteDocCount(); } catch (e) { toast('Delete failed: ' + errMsg(e)); return; }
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
