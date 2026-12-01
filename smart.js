/* Receipt/ticket understanding and other pure helpers. DOM-free, so it can be tested in Node
   (tests/test_smart.js). Nothing here touches the network: all of it runs on the phone.

   - extractFields(text): date, time, amount, place, plate… from OCR text of a parking ticket or receipt
     (Indonesian and English). OCR makes mistakes ("lasuk" for "Masuk", "155,500" for "155.500"), so labels are
     matched fuzzily and numbers are parsed leniently.
   - expensesCSV(rows): the expense export.
   - fitSearch(): find the best PDF quality level that fits under a size limit.
   - Trash rules, smart names and signature geometry. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Smart = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const pad2 = n => String(n).padStart(2, '0');

  /* ---------- fuzzy text helpers ---------- */
  function lev(a, b) { // Levenshtein distance (short strings only)
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[n];
  }
  const letters = s => String(s || '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Does an OCR'd label match one of the keys? Exact words, or within a small edit distance.
  function labelIs(label, keys) {
    const l = letters(label);
    if (!l) return false;
    for (const k of keys) {
      if (l === k || (' ' + l + ' ').includes(' ' + k + ' ')) return true;
      const tol = k.length >= 9 ? 2 : k.length >= 4 ? 1 : 0;
      if (tol && Math.abs(l.length - k.length) <= tol + 1 && lev(l, k) <= tol) return true;
      // OCR often drops the first one or two letters of a line ("luar" for "keluar")
      if (k.length >= 5 && !k.includes(' ') && l.length >= 4 && l.length < k.length && k.length - l.length <= 2 &&
        !l.includes(' ') && lev(l, k.slice(k.length - l.length)) <= 1) return true;
    }
    return false;
  }

  // Strip OCR junk at the start of a line: "~~ ", "| ", ": ", or a 1-3 character fragment followed by a big gap.
  function cleanLine(s) {
    let t = String(s || '').replace(/\t/g, '    ');
    t = t.replace(/^\s*\S{1,3}\s{3,}(?=\S)/, '');
    t = t.replace(/^[\s~|:;.,'"`_\-=+*»«]+/, '');
    t = t.replace(/[\s|~_]+$/, '');
    return t.replace(/\s{2,}/g, ' ').trim();
  }

  // Split "Label : value" (also "Label + value" when OCR misreads the colon, or "LABEL    value").
  function splitLabel(line) {
    let m = line.match(/^([^:]{2,30}?)\s*[:;]\s*(.*)$/);
    if (m) return { label: m[1], value: m[2] };
    m = line.match(/^([A-Za-z][A-Za-z .]{1,28}?)\s+\+\s+(.*)$/);
    if (m) return { label: m[1], value: m[2] };
    m = line.match(/^([A-Za-z][A-Za-z .]{1,28}?)\s+((?:rp\.?|idr|usd|s\$|\$|€)?\s*[\d.,]+\S*.*)$/i);
    if (m) return { label: m[1], value: m[2] };
    return { label: '', value: line };
  }

  /* ---------- amounts ---------- */
  /* "16.000" → 16000, "16,000" → 16000, "Rp 5.000,00" → 5000, "1.250.000" → 1250000, "12.50" → 12.5.
     Returns a number or null. */
  function parseAmount(s) {
    let t = String(s == null ? '' : s).replace(/(rp\.?|idr|usd|\$)/ig, '').replace(/[,.]-$/, '').trim();
    t = t.replace(/(\d)\s(?=\d{3}\b)/g, '$1'); // "16 000"
    const m = t.match(/\d[\d.,]*/);
    if (!m) return null;
    let n = m[0].replace(/[.,]+$/, '');
    const grouped = n.match(/^(\d{1,3}(?:[.,]\d{3})+)(?:[.,](\d{1,2}))?$/);
    if (grouped) {
      const whole = Number(grouped[1].replace(/[.,]/g, ''));
      return grouped[2] ? whole + Number('0.' + grouped[2]) : whole;
    }
    const dec = n.match(/^(\d+)[.,](\d{1,2})$/);
    if (dec) return Number(dec[1] + '.' + dec[2]);
    n = n.replace(/[.,]/g, '');
    return /^\d+$/.test(n) ? Number(n) : null;
  }

  const MONEY = /(?:rp\.?\s*|idr\s*)?\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?(?:[,.]-)?|(?:rp\.?\s*|idr\s*)\d+(?:[.,]\d{1,2})?|\b\d+(?:[.,]\d{1,2})?\b/ig;

  function moneyIn(value) {
    const found = String(value).match(MONEY) || [];
    const nums = found.map(parseAmount).filter(v => v != null && v > 0);
    return nums.length ? nums[nums.length - 1] : null;
  }

  // Ordered by preference: the first matching label wins.
  const AMOUNT_KEYS = [
    ['biaya parkir', 'tarif parkir', 'parking fee'],
    ['grand total', 'total bayar', 'total pembayaran', 'total tagihan', 'amount due', 'total amount', 'total due', 'jumlah bayar', 'jumlah tagihan'],
    ['total', 'jumlah', 'tagihan', 'amount'],
    ['biaya', 'tarif', 'harga', 'fee', 'bayar', 'charge'],
  ];
  const NOT_AMOUNT = ['saldo', 'saldo awal', 'sisa saldo', 'sisa', 'kembali', 'kembalian', 'change', 'tunai', 'cash', 'diskon',
    'discount', 'ppn', 'pajak', 'tax', 'dpp', 'tip', 'subtotal', 'sub total', 'balance', 'card', 'kartu', 'nomor kartu', 'mid', 'tid'];

  /* ---------- dates ---------- */
  const MONTHS = {
    jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, peb: 2, mar: 3, maret: 3, march: 3, apr: 4, april: 4,
    mei: 5, may: 5, jun: 6, juni: 6, june: 6, jul: 7, juli: 7, july: 7, agu: 8, agt: 8, ags: 8, agustus: 8, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, okt: 10, oktober: 10, oct: 10, october: 10, nov: 11, nop: 11, november: 11, nopember: 11,
    des: 12, desember: 12, dec: 12, december: 12,
  };
  function mkDate(y, m, d) {
    y = Number(y); m = Number(m); d = Number(d);
    if (y < 100) y += 2000;
    if (!(y >= 2000 && y <= 2099 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCDate() !== d) return null; // 31 Feb etc.
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }
  // All dates on a line, in order: [{date:'YYYY-MM-DD', end:index after the date}]
  function datesIn(line) {
    const out = [], s = String(line);
    let m;
    const iso = /\b(20\d{2})\s?[-/.]\s?(\d{1,2})\s?[-/.]\s?(\d{1,2})\b/g;
    while ((m = iso.exec(s))) { const d = mkDate(m[1], m[2], m[3]); if (d) out.push({ date: d, at: m.index, end: m.index + m[0].length }); }
    const dmy = /\b(\d{1,2})\s?[-/.]\s?(\d{1,2})\s?[-/.]\s?(20\d{2}|\d{2})\b/g; // Indonesian order: day first
    while ((m = dmy.exec(s))) {
      if (out.some(o => m.index >= o.at && m.index < o.end)) continue;
      const d = mkDate(m[3], m[2], m[1]); if (d) out.push({ date: d, at: m.index, end: m.index + m[0].length });
    }
    const named = /\b(\d{1,2})\s*[-/ ]?\s*([A-Za-z]{3,9})\.?\s*[-/ ,]?\s*(20\d{2}|\d{2})\b/g;
    while ((m = named.exec(s))) {
      const mo = MONTHS[m[2].toLowerCase()]; if (!mo) continue;
      const d = mkDate(m[3], mo, m[1]); if (d) out.push({ date: d, at: m.index, end: m.index + m[0].length });
    }
    const us = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(20\d{2})\b/g;
    while ((m = us.exec(s))) {
      const mo = MONTHS[m[1].toLowerCase()]; if (!mo) continue;
      const d = mkDate(m[3], mo, m[2]); if (d) out.push({ date: d, at: m.index, end: m.index + m[0].length });
    }
    return out.sort((a, b) => a.at - b.at);
  }
  function timeAfter(line, from) {
    const m = String(line).slice(from || 0).match(/\b([01]?\d|2[0-3])\s?[:.]\s?([0-5]\d)(?:\s?[:.]\s?([0-5]\d))?\b/);
    return m ? `${pad2(m[1])}:${m[2]}` : '';
  }
  const DATE_PREF = ['keluar', 'exit', 'out', 'tanggal', 'tgl', 'date', 'waktu', 'time', 'tanggal transaksi', 'trx date'];
  const DATE_ENTRY = ['masuk', 'entry', 'in'];

  /* ---------- place / title ---------- */
  const GENERIC_TITLES = ['struk parkir', 'struk', 'parkir', 'karcis parkir', 'tiket parkir', 'bukti parkir', 'receipt', 'parking receipt',
    'parking ticket', 'tanda terima', 'bukti pembayaran', 'bukti transaksi', 'nota', 'invoice', 'kwitansi', 'kuitansi', 'faktur',
    'selamat datang', 'welcome', 'terima kasih', 'thank you', 'payment receipt', 'struk pembayaran', 'tax invoice', 'copy', 'customer copy'];

  function junky(line) {
    const toks = line.split(/\s+/).filter(Boolean);
    if (!toks.length) return true;
    const letterCount = (line.match(/[A-Za-z]/g) || []).length;
    if (letterCount < 3) return true;
    if (letterCount / line.replace(/\s/g, '').length < 0.6) return true;
    if (toks.length > 3 && toks.filter(t => t.replace(/[^A-Za-z0-9]/g, '').length <= 2).length > toks.length / 2) return true;
    return false;
  }
  function titleCase(s) {
    if (s !== s.toUpperCase()) return s;
    return s.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\b(Pt|Cv|Tbk|Spbu|Rs|Atm|Bca|Bri|Bni|Ii|Iii)\b/g, w => w.toUpperCase());
  }

  /* ---------- the main extractor ---------- */
  /* Returns {kind, place, date, time, amount, currency, plate, vehicle, duration}; fields that weren't found are
     '' (strings) or null (amount). `kind` is 'parking' or 'receipt' (or '' for text that looks like neither). */
  function extractFields(text) {
    const raw = String(text || '').split(/\r?\n/);
    const lines = raw.map(cleanLine).filter(l => l.length > 0);
    const lower = lines.join('\n').toLowerCase();
    const f = { kind: '', place: '', date: '', time: '', amount: null, currency: '', plate: '', vehicle: '', duration: '' };

    const parking = /\bparkir|\bparking|\bkarcis|\bdurasi|plat nomor|\bnopol/.test(lower);

    // amount: best-ranked label first; within a rank, the last line wins (grand totals sit at the bottom)
    let best = null;
    lines.forEach((line, i) => {
      const { label, value } = splitLabel(line);
      if (!label || labelIs(label, NOT_AMOUNT)) return;
      const rank = AMOUNT_KEYS.findIndex(keys => labelIs(label, keys));
      if (rank < 0) return;
      const v = moneyIn(value);
      if (v == null) return;
      if (!best || rank < best.rank || (rank === best.rank && i > best.i)) best = { rank, i, v };
    });
    if (!best) { // fallback: the largest "Rp …" figure that isn't a balance/change line
      lines.forEach((line, i) => {
        if (!/\b(rp|idr)\b/i.test(line) || labelIs(splitLabel(line).label, NOT_AMOUNT)) return;
        const v = moneyIn(line);
        if (v != null && (!best || v > best.v)) best = { rank: 9, i, v };
      });
    }
    if (best) f.amount = best.v;
    if (/[$]|\busd\b/i.test(lower) && !/\b(rp|idr)\b/i.test(lower)) f.currency = 'USD';
    else if (/€|\beur\b/i.test(lower)) f.currency = 'EUR';
    else if (/\bsgd\b|s\$/i.test(lower)) f.currency = 'SGD';
    else if (f.amount != null) f.currency = 'IDR';

    // date + time: prefer the exit/payment line, then any non-entry line, then the entry line
    let pick = null;
    lines.forEach((line, i) => {
      const ds = datesIn(line); if (!ds.length) return;
      const { label } = splitLabel(line);
      const score = labelIs(label, DATE_PREF) ? 0 : labelIs(label, DATE_ENTRY) ? 2 : 1;
      if (!pick || score < pick.score) pick = { score, line, d: ds[0], i };
    });
    if (pick) { f.date = pick.d.date; f.time = timeAfter(pick.line, pick.d.end); }

    // plate + vehicle (Indonesian plates like "B 1635 SAR"; OCR may drop the region letter)
    for (const line of lines) {
      const { label, value } = splitLabel(line);
      if (!labelIs(label, ['plat nomor', 'plat', 'nopol', 'no pol', 'nomor polisi', 'no polisi', 'license plate', 'plate'])) continue;
      const v = value.toUpperCase();
      const pm = v.match(/\b([A-Z]{0,2})\s?(\d{1,4})\s?([A-Z]{1,3})\b/);
      if (pm) f.plate = [pm[1], pm[2], pm[3]].filter(Boolean).join(' ');
      const vm = value.match(/\b(motor|mobil|car|motorcycle|truk|truck|bus)\b/i);
      if (vm) f.vehicle = vm[1][0].toUpperCase() + vm[1].slice(1).toLowerCase();
      break;
    }
    for (const line of lines) {
      const { label, value } = splitLabel(line);
      if (labelIs(label, ['durasi', 'duration', 'lama parkir', 'lama'])) { f.duration = value.replace(/\s+/g, ' ').trim(); break; }
    }

    // place: first meaningful line near the top that isn't a generic title or a "label : value" line
    for (const line of lines.slice(0, 6)) {
      if (junky(line) || /[:]/.test(line) || /^\W/.test(line)) continue;
      const l = letters(line);
      if (GENERIC_TITLES.includes(l) || datesIn(line).length) continue;
      if (/^(jl|jalan|telp|tel|phone|npwp|www|http)\b/i.test(line)) continue;
      f.place = titleCase(line.replace(/[|~_]+/g, '').trim()).slice(0, 60);
      break;
    }

    if (parking) f.kind = 'parking';
    else if (f.amount != null || /\btotal\b|\breceipt\b|\bstruk\b|\binvoice\b|\bnota\b/.test(lower)) f.kind = 'receipt';
    return f;
  }

  // Compact word list for the searchable-PDF text layer: [{t, b:[x0,y0,x1,y1]}] in image pixels.
  function wordsFromBlocks(blocks) {
    const out = [];
    for (const b of blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) {
      const t = String(w.text || '').trim();
      if (!t || !w.bbox || (w.confidence != null && w.confidence < 30)) continue;
      out.push({ t, b: [w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1] });
    }
    return out;
  }

  /* ---------- names, money formatting, CSV ---------- */
  const isDefaultName = n => /^Scan \d{4}-\d{2}-\d{2} \d{2}\.\d{2}$/.test(String(n || ''));

  function smartName(f) {
    if (!f) return '';
    const what = f.kind === 'parking' ? 'Parking' : f.kind === 'receipt' ? 'Receipt' : '';
    const parts = [what, f.place, f.date].filter(Boolean);
    return parts.length >= 2 ? parts.join(' ').replace(/\s+/g, ' ').slice(0, 80) : '';
  }

  // Name for a scan holding several receipts: "Parking 2026-08-13 – 2026-11-05 (11)".
  function smartNameMulti(list) {
    const fs = (list || []).filter(Boolean);
    if (fs.length < 2) return smartName(fs[0]);
    const kinds = new Set(fs.map(f => f.kind));
    const what = kinds.size === 1 && fs[0].kind === 'parking' ? 'Parking' : 'Receipts';
    const dates = fs.map(f => f.date).filter(Boolean).sort();
    if (!dates.length) return '';
    const span = dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} – ${dates[dates.length - 1]}`;
    return `${what} ${span} (${fs.length})`;
  }

  function formatAmount(n, cur) {
    if (n == null || !isFinite(n)) return '';
    const c = cur || 'IDR';
    if (c === 'IDR') return 'Rp ' + Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    const sym = { USD: '$', EUR: '€', SGD: 'S$' }[c] || c + ' ';
    return sym + n.toFixed(2);
  }

  function csvCell(v) {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const CSV_COLUMNS = ['Date', 'Time', 'Type', 'Place', 'Amount', 'Currency', 'Plate', 'Vehicle', 'Duration', 'Scan', 'Pages'];
  /* rows: [{fields, name, count}] → CSV text with a BOM (so Excel reads UTF-8) and a TOTAL line per currency. */
  function expensesCSV(rows) {
    const lines = [CSV_COLUMNS.join(',')];
    const totals = {};
    for (const r of rows) {
      const f = r.fields || {};
      const type = f.kind === 'parking' ? 'Parking' : f.kind === 'receipt' ? 'Receipt' : '';
      lines.push([f.date, f.time, type, f.place, f.amount == null ? '' : f.amount, f.currency, f.plate, f.vehicle, f.duration,
        r.name, r.count].map(csvCell).join(','));
      if (f.amount != null) totals[f.currency || 'IDR'] = (totals[f.currency || 'IDR'] || 0) + f.amount;
    }
    for (const c of Object.keys(totals)) lines.push(['TOTAL', '', '', '', Math.round(totals[c] * 100) / 100, c, '', '', '', '', ''].map(csvCell).join(','));
    return '﻿' + lines.join('\r\n') + '\r\n';
  }
  function totalsByCurrency(rows) {
    const t = {};
    for (const r of rows) { const f = r.fields || {}; if (f.amount != null) t[f.currency || 'IDR'] = (t[f.currency || 'IDR'] || 0) + f.amount; }
    return t;
  }

  /* ---------- fit a PDF under a size limit ----------
     LEVELS go from best to smallest. measure(level) resolves to bytes. Binary search for the best level that fits;
     returns {index, bytes, fits}. When even the smallest doesn't fit, returns the smallest with fits=false. */
  const SIZE_LEVELS = [
    { maxDim: 2400, q: 0.85 }, { maxDim: 2200, q: 0.8 }, { maxDim: 2000, q: 0.75 }, { maxDim: 1800, q: 0.7 },
    { maxDim: 1600, q: 0.65 }, { maxDim: 1400, q: 0.6 }, { maxDim: 1250, q: 0.55 }, { maxDim: 1100, q: 0.5 },
    { maxDim: 950, q: 0.45 }, { maxDim: 820, q: 0.4 }, { maxDim: 700, q: 0.35 }, { maxDim: 600, q: 0.3 },
  ];
  async function fitSearch(levels, measure, target) {
    let lo = 0, hi = levels.length - 1, found = null;
    const sizes = {};
    const size = async i => (sizes[i] != null ? sizes[i] : (sizes[i] = await measure(levels[i], i)));
    if (await size(0) <= target) return { index: 0, bytes: sizes[0], fits: true };
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (await size(mid) <= target) { found = mid; hi = mid - 1; } else lo = mid + 1;
    }
    if (found != null) return { index: found, bytes: sizes[found], fits: true };
    const last = levels.length - 1;
    return { index: last, bytes: await size(last), fits: false };
  }

  /* ---------- searchable PDF ----------
     Recognised words go into the PDF (a jsPDF document) as invisible text over the page image, so the PDF can be
     searched and its text selected and copied. Word boxes are normalised to the image, which is drawn at
     (x0, y0) with size iw x ih. Only characters the standard PDF fonts can show are kept (enough for Indonesian
     and English). Returns the number of words written. */
  function pdfTextLayer(pdf, ocr, x0, y0, iw, ih) {
    if (!ocr || !ocr.words || !ocr.words.length) return 0;
    pdf.setFont('helvetica', 'normal');
    let n = 0;
    for (const w of ocr.words) {
      const t = String(w.t).replace(/[^\x20-\x7e\xa0-\xff]/g, '');
      if (!t || !Array.isArray(w.b)) continue;
      const bx = x0 + w.b[0] * iw, by = y0 + w.b[1] * ih, bw = (w.b[2] - w.b[0]) * iw, bh = (w.b[3] - w.b[1]) * ih;
      if (!(bw > 0 && bh > 0)) continue;
      const fs = Math.max(2, bh * 0.92);
      pdf.setFontSize(fs);
      const natural = pdf.getTextWidth(t);
      const opts = { renderingMode: 'invisible', baseline: 'alphabetic' };
      if (t.length > 1 && natural > 0) opts.charSpace = Math.max(-fs * 0.3, Math.min(fs, (bw - natural) / (t.length - 1)));
      pdf.text(t, bx, by + bh * 0.8, opts);
      n++;
    }
    return n;
  }

  /* ---------- recently deleted ---------- */
  const TRASH_DAYS = 30;
  const isTrashed = m => !!(m && m.deletedAt);
  const trashExpired = (m, now) => isTrashed(m) && (now || Date.now()) - m.deletedAt > TRASH_DAYS * 864e5;
  const trashDaysLeft = (m, now) => Math.max(0, Math.ceil((m.deletedAt + TRASH_DAYS * 864e5 - (now || Date.now())) / 864e5));

  /* ---------- signature geometry ----------
     A mark's rectangle {x,y,w,h} is normalised (0..1) to the page as it looked when it was placed (rotation `rot`).
     After the page is rotated by 90° clockwise k times, the same spot is rotateRect(rect, k). */
  function rotateRect(r, k) {
    let o = { x: r.x, y: r.y, w: r.w, h: r.h };
    for (let i = 0; i < (((k % 4) + 4) % 4); i++) o = { x: 1 - (o.y + o.h), y: o.x, w: o.h, h: o.w };
    return o;
  }
  const rotSteps = (from, to) => ((((to || 0) - (from || 0)) / 90) % 4 + 4) % 4;

  function validMark(m) {
    return !!m && m.kind === 'sig' && typeof m.img === 'string' && /^data:image\/png;base64,/.test(m.img) &&
      ['x', 'y', 'w', 'h'].every(k => typeof m[k] === 'number' && isFinite(m[k]) && m[k] >= -0.5 && m[k] <= 1.5) &&
      m.w > 0 && m.h > 0 && [0, 90, 180, 270].includes(m.rot || 0);
  }

  return {
    lev, labelIs, cleanLine, splitLabel, parseAmount, datesIn, extractFields, wordsFromBlocks,
    isDefaultName, smartName, smartNameMulti, formatAmount, expensesCSV, totalsByCurrency, CSV_COLUMNS,
    SIZE_LEVELS, fitSearch, pdfTextLayer, TRASH_DAYS, isTrashed, trashExpired, trashDaysLeft, rotateRect, rotSteps, validMark,
  };
});
