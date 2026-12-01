/* Backup format, ZIP writing/reading and backup-nudge logic.
   DOM-free (uses only Blob, TextEncoder/TextDecoder), so it can be tested in Node.

   ZIP strategy: we write "stored" (uncompressed) entries ourselves. JPEGs don't compress, and keeping the
   original page Blobs as parts of the output Blob means the photos are never all copied into JS memory at
   once (important on iOS). Reading uses the central directory and Blob.slice, so restoring a large backup
   only loads one image at a time. Deflated entries (e.g. a backup re-zipped on Windows) are inflated with
   fflate if it is loaded. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./lib/fflate.min.js'));
  else root.Backup = factory(root.fflate);
})(typeof self !== 'undefined' ? self : this, function (fflate) {
  'use strict';

  const FORMAT = 1;              // bump when backup.json changes incompatibly
  const NUDGE_MIN_SCANS = 3;     // banner when more than this many scans are not backed up…
  const NUDGE_MAX_DAYS = 7;      // …or the last backup is older than this (with at least one change)
  const FILTERS = ['original', 'natural', 'noshadow', 'clean', 'vivid', 'gray', 'bw']; // keep in step with CVOps.FILTERS

  /* ---------- names ---------- */
  const pad2 = n => String(n).padStart(2, '0');
  function stamp(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  }
  function backupFileName(d) { return `KamSkanner-backup-${stamp(d || new Date())}.zip`; }

  // A folder/file name that is valid on Windows, iOS Files and inside a ZIP.
  function safeName(n, fallback) {
    let s = String(n == null ? '' : n).replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim();
    s = s.replace(/[. ]+$/, '');                 // Windows rejects trailing dots/spaces
    if (s.length > 80) s = s.slice(0, 80).trim();
    return s || fallback || 'Scan';
  }
  function pageFileName(n, total, ext) {
    const width = Math.max(2, String(total).length);
    return `page-${String(n).padStart(width, '0')}.${ext}`;
  }

  /* ---------- manifest ---------- */
  /* entries: [{ meta:{id,name,created,updated}, pages:[{id,corners,filter,rot,w,h,src,out}] }]
     Returns { manifest, files:[{path, doc, page, kind:'out'|'src'}], skipped } where doc/page are indexes
     into `entries` and kind says which Blob to write. Pages without an `out` image are skipped. */
  function planBackup(entries, opts) {
    opts = opts || {};
    const now = opts.now || Date.now();
    const used = new Set();
    const files = [];
    let pageCount = 0, skipped = 0;
    const docs = entries.map((e, di) => {
      const m = e.meta;
      let folder = safeName(m.name, 'Scan'), k = 2;
      while (used.has(folder.toLowerCase())) folder = `${safeName(m.name, 'Scan')} (${k++})`;
      used.add(folder.toLowerCase());
      const good = (e.pages || []).map((p, pi) => ({ p, pi })).filter(x => x.p && x.p.out);
      skipped += (e.pages || []).length - good.length;
      const pages = good.map(({ p, pi }, n) => {
        const out = `Scans/${folder}/${pageFileName(n + 1, good.length, 'jpg')}`;
        files.push({ path: out, doc: di, page: pi, kind: 'out' });
        let src = null;
        if (p.src) {
          src = `_data/${safeName(m.id, 'doc')}/${safeName(p.id, 'p' + n)}-src.jpg`;
          files.push({ path: src, doc: di, page: pi, kind: 'src' });
        }
        pageCount++;
        const entry = { id: p.id, corners: p.corners || null, filter: p.filter || 'original', rot: p.rot || 0,
          w: p.w || 0, h: p.h || 0, out, src };
        // Optional extras (v4): recognised text and signature marks. Older apps ignore them.
        if (p.ocr && typeof p.ocr.text === 'string') entry.ocr = { text: p.ocr.text, words: p.ocr.words || [], at: p.ocr.at || 0 };
        if (Array.isArray(p.marks) && p.marks.length) entry.marks = p.marks;
        if (p.fields) entry.fields = p.fields;
        return entry;
      });
      const doc = { id: m.id, name: m.name, created: m.created, updated: m.updated, pages };
      if (m.fields) doc.fields = m.fields;
      return doc;
    });
    const manifest = {
      format: FORMAT, app: 'KamSkanner', appVersion: opts.appVersion || '',
      created: now, createdISO: new Date(now).toISOString(),
      counts: { scans: docs.length, pages: pageCount },
      docs,
    };
    return { manifest, files, skipped };
  }

  function validCorners(c) {
    return Array.isArray(c) && c.length === 4 && c.every(p => Array.isArray(p) && p.length === 2 &&
      p.every(v => typeof v === 'number' && isFinite(v) && v >= 0 && v <= 1));
  }

  // Recognised text of a page: keep only well-formed words; anything odd drops the extra, never the page.
  function cleanOcr(o) {
    if (!o || typeof o !== 'object' || typeof o.text !== 'string') return null;
    const words = Array.isArray(o.words) ? o.words.filter(w => w && typeof w.t === 'string' && Array.isArray(w.b) && w.b.length === 4 &&
      w.b.every(v => typeof v === 'number' && isFinite(v) && v >= -0.01 && v <= 1.01)).slice(0, 20000) : [];
    return { text: o.text.slice(0, 200000), words, at: Number(o.at) || 0 };
  }
  // A signature placed on a page (see app.js): a PNG data URL plus a normalised rectangle.
  function validMark(m) {
    return !!m && m.kind === 'sig' && typeof m.img === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(m.img) &&
      m.img.length < 3e6 && ['x', 'y', 'w', 'h'].every(k => typeof m[k] === 'number' && isFinite(m[k]) && m[k] >= -0.5 && m[k] <= 1.5) &&
      m.w > 0 && m.h > 0 && [0, 90, 180, 270].includes(m.rot || 0);
  }
  // Receipt fields of a scan: only known keys with the right types.
  function cleanFields(f) {
    if (!f || typeof f !== 'object') return null;
    const out = {};
    for (const k of ['kind', 'place', 'date', 'time', 'currency', 'plate', 'vehicle', 'duration']) out[k] = typeof f[k] === 'string' ? f[k].slice(0, 200) : '';
    out.amount = typeof f.amount === 'number' && isFinite(f.amount) ? f.amount : null;
    if (f.manual === true) out.manual = true;
    if (f.auto === true) out.auto = true;
    return out;
  }

  /* Validate a parsed backup.json. `hasFile(path)` says whether the ZIP contains a path.
     Throws for a file that isn't a usable backup at all. Otherwise returns
     { created, appVersion, docs, problems:[{name, reason}] }: docs that can't be restored completely are
     left out of `docs` and listed in `problems` (we never restore half a scan). */
  function parseManifest(obj, hasFile) {
    hasFile = hasFile || (() => true);
    if (!obj || typeof obj !== 'object') throw new Error('backup.json is not valid.');
    if (typeof obj.format !== 'number' || !Array.isArray(obj.docs)) throw new Error('This file is not a KamSkanner backup.');
    if (obj.format > FORMAT) throw new Error('This backup was made by a newer version of the app. Update the app first.');
    if (obj.format < 1) throw new Error('Unknown backup format.');
    const docs = [], problems = [];
    for (const d of obj.docs) {
      const name = d && typeof d.name === 'string' && d.name.trim() ? d.name : 'Untitled scan';
      if (!d || typeof d.id !== 'string' || !d.id || !Array.isArray(d.pages)) { problems.push({ name, reason: 'damaged entry' }); continue; }
      if (!d.pages.length) { problems.push({ name, reason: 'no pages' }); continue; }
      const pages = [];
      let bad = null;
      for (const p of d.pages) {
        if (!p || typeof p.out !== 'string' || !hasFile(p.out)) { bad = 'missing page image'; break; }
        const src = typeof p.src === 'string' && hasFile(p.src) ? p.src : null;
        const page = {
          id: typeof p.id === 'string' && p.id ? p.id : null,
          corners: src && validCorners(p.corners) ? p.corners : [[0, 0], [1, 0], [1, 1], [0, 1]],
          filter: src && FILTERS.includes(p.filter) ? p.filter : 'original',
          rot: src && [0, 90, 180, 270].includes(p.rot) ? p.rot : 0,
          w: Number(p.w) || 0, h: Number(p.h) || 0,
          out: p.out, src,
        };
        const ocr = cleanOcr(p.ocr);
        if (ocr) page.ocr = ocr;
        const marks = Array.isArray(p.marks) ? p.marks.filter(validMark) : [];
        if (marks.length) page.marks = marks;
        const pf = cleanFields(p.fields);
        if (pf) page.fields = pf;
        pages.push(page);
      }
      if (bad) { problems.push({ name, reason: bad }); continue; }
      const now = Date.now();
      const doc = {
        id: d.id, name,
        created: Number(d.created) || now, updated: Number(d.updated) || Number(d.created) || now,
        pages,
      };
      const fields = cleanFields(d.fields);
      if (fields) doc.fields = fields;
      docs.push(doc);
    }
    return { created: Number(obj.created) || 0, appVersion: obj.appVersion || '', docs, problems };
  }

  /* ---------- backup nudge ---------- */
  /* docs: [{updated}], lastBackupAt: ms or 0. Returns null, or {pending, never} when the banner should show. */
  function backupNudge(docs, lastBackupAt, now) {
    now = now || Date.now();
    const pending = docs.filter(d => !lastBackupAt || (d.updated || 0) > lastBackupAt).length;
    if (!pending) return null;
    if (!lastBackupAt) return { pending, never: true };
    const days = (now - lastBackupAt) / 864e5;
    if (pending > NUDGE_MIN_SCANS || days > NUDGE_MAX_DAYS) return { pending, never: false };
    return null;
  }

  /* ---------- CRC32 ---------- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8, prev) {
    let c = (prev === undefined ? 0 : prev) ^ 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /* ---------- ZIP writer (stored entries, UTF-8 names) ---------- */
  const enc = new TextEncoder();
  function dosTime(d) {
    const year = Math.max(1980, d.getFullYear());
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }
  async function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (typeof data === 'string') return enc.encode(data);
    if (data && typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
    throw new Error('Unsupported data for ZIP entry');
  }

  function createZipWriter() {
    const parts = [], central = [];
    let offset = 0, count = 0;
    return {
      get count() { return count; },
      get size() { return offset; },
      /* data: Uint8Array | string | Blob. A Blob is kept by reference in the output (only read for its CRC). */
      async add(path, data, mtime) {
        const bytes = await toBytes(data);
        const size = bytes.length, crc = crc32(bytes);
        const name = enc.encode(path);
        const { time, date } = dosTime(mtime || new Date());
        if (offset + 30 + name.length + size > 0xFFFFFFFF || count >= 0xFFFF) throw new Error('Backup too large for one ZIP file');
        const h = new DataView(new ArrayBuffer(30));
        h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
        h.setUint16(8, 0, true); h.setUint16(10, time, true); h.setUint16(12, date, true);
        h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true);
        h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
        const c = new DataView(new ArrayBuffer(46));
        c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
        c.setUint16(10, 0, true); c.setUint16(12, time, true); c.setUint16(14, date, true);
        c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true);
        c.setUint16(28, name.length, true); c.setUint16(30, 0, true); c.setUint16(32, 0, true);
        c.setUint16(34, 0, true); c.setUint16(36, 0, true); c.setUint32(38, 0, true); c.setUint32(42, offset, true);
        // Keep Blobs as Blobs so the browser can reference them instead of copying.
        parts.push(new Uint8Array(h.buffer), name, (data instanceof Uint8Array || typeof data === 'string') ? bytes : data);
        central.push(new Uint8Array(c.buffer), name);
        offset += 30 + name.length + size;
        count++;
      },
      finish(type) {
        const cdSize = central.reduce((s, p) => s + p.length, 0);
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(4, 0, true); e.setUint16(6, 0, true);
        e.setUint16(8, count, true); e.setUint16(10, count, true);
        e.setUint32(12, cdSize, true); e.setUint32(16, offset, true); e.setUint16(20, 0, true);
        return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: type || 'application/zip' });
      },
    };
  }

  /* ---------- ZIP reader ---------- */
  const dec = new TextDecoder();
  async function sliceBytes(blob, start, end) { return new Uint8Array(await blob.slice(start, end).arrayBuffer()); }

  /* Returns Map(name -> {name, method, crc, csize, size, offset}). Throws a friendly error if it isn't a ZIP. */
  async function readZip(blob) {
    const size = blob.size;
    if (size < 22) throw new Error('This file is not a ZIP backup.');
    const tailLen = Math.min(size, 22 + 65535);
    const tail = await sliceBytes(blob, size - tailLen, size);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { e = i; break; }
    }
    if (e < 0) throw new Error('This file is not a ZIP backup, or it is incomplete.');
    const ev = new DataView(tail.buffer, tail.byteOffset + e, 22);
    const total = ev.getUint16(10, true), cdSize = ev.getUint32(12, true), cdOff = ev.getUint32(16, true);
    if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) throw new Error('This ZIP format (ZIP64) is not supported.');
    if (cdOff + cdSize > size) throw new Error('The backup file is incomplete (it may not have finished copying).');
    const cd = await sliceBytes(blob, cdOff, cdOff + cdSize);
    const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    const map = new Map();
    let p = 0;
    for (let n = 0; n < total; n++) {
      if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw new Error('The backup file is damaged (bad directory).');
      const method = v.getUint16(p + 10, true), crc = v.getUint32(p + 16, true);
      const csize = v.getUint32(p + 20, true), usize = v.getUint32(p + 24, true);
      const nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
      const offset = v.getUint32(p + 42, true);
      const name = dec.decode(cd.subarray(p + 46, p + 46 + nlen)).replace(/\\/g, '/');
      if (!name.endsWith('/')) map.set(name, { name, method, crc, csize, size: usize, offset });
      p += 46 + nlen + elen + clen;
    }
    return map;
  }

  /* Read one entry's bytes and verify its CRC. */
  async function entryData(blob, entry) {
    const lh = await sliceBytes(blob, entry.offset, entry.offset + 30);
    const lv = new DataView(lh.buffer, lh.byteOffset, 30);
    if (lh.length < 30 || lv.getUint32(0, true) !== 0x04034b50) throw new Error(`Damaged entry: ${entry.name}`);
    const start = entry.offset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
    if (start + entry.csize > blob.size) throw new Error(`Incomplete entry: ${entry.name}`);
    let bytes = await sliceBytes(blob, start, start + entry.csize);
    if (entry.method === 8) {
      if (!fflate) throw new Error('Compressed backups are not supported here');
      bytes = fflate.inflateSync(bytes, { out: new Uint8Array(entry.size) });
    } else if (entry.method !== 0) throw new Error(`Unsupported compression in ${entry.name}`);
    if (bytes.length !== entry.size || crc32(bytes) !== entry.crc) throw new Error(`Damaged data in ${entry.name}`);
    return bytes;
  }

  return {
    FORMAT, NUDGE_MIN_SCANS, NUDGE_MAX_DAYS,
    backupFileName, safeName, pageFileName, planBackup, parseManifest, backupNudge,
    crc32, createZipWriter, readZip, entryData,
  };
});
