// Tests for smart.js (receipt fields, CSV, fit-to-size search, trash rules, signature geometry). No install needed.
// run: node tests/test_smart.js
const S = require('../smart.js');
let fails = 0;
function ok(name, cond, extra) { console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || extra === undefined ? '' : '  ' + JSON.stringify(extra))); if (!cond) fails++; }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- amounts
const amounts = [['16.000', 16000], ['16,000', 16000], ['Rp 5.000,00', 5000], ['Rp5.000', 5000], ['1.250.000', 1250000],
  ['20.000,-', 20000], ['Rp. 125.500', 125500], ['12.50', 12.5], ['$4.99', 4.99], ['7000', 7000], ['16 000', 16000], ['abc', null]];
for (const [s, v] of amounts) ok(`parseAmount ${s}`, S.parseAmount(s) === v, S.parseAmount(s));

// --- dates
ok('dates iso', eq(S.datesIn('Keluar : 2026-08-13 17:40:28/X').map(d => d.date), ['2026-08-13']));
ok('dates dmy', eq(S.datesIn('Tgl 05/11/2026 15:25').map(d => d.date), ['2026-11-05']));
ok('dates dmy short year', eq(S.datesIn('13-08-26').map(d => d.date), ['2026-08-13']));
ok('dates named id', eq(S.datesIn('13 Agu 2026').map(d => d.date), ['2026-08-13']));
ok('dates named en', eq(S.datesIn('Aug 13, 2026').map(d => d.date), ['2026-08-13']));
ok('dates invalid', S.datesIn('31/02/2026 99/99/2026').length === 0);

// --- fuzzy labels (real OCR slips)
ok('label masuk/lasuk', S.labelIs('lasuk', ['masuk']));
ok('label keluar/luar', S.labelIs('luar', ['keluar']));
ok('label sisa saldo/Sab Saldo is not an amount label', S.labelIs('Sab Saldo', ['saldo', 'sisa saldo']));
ok('label total != subtotal', !S.labelIs('Subtotal', ['total']));

// --- parking ticket in the format of the real ones (numbers made up)
const ticket = `Struk Parkir
CITY PLAZA
Jenis Trx. : PREPAID/CPPM1111111111111
Nomor Kartu : 6000000000000000/eMoney
MID/TID      : 0084/13010200
: Masuk        : 2026-08-13 09:54 :28/CPPM2
Keluar       : 2026-08-13 17:40:28/CPPK2
Plat Nomor : B1234XYZ/MOBIL
Durasi       : 7 Jam 46 Mnt
Saldo Awal : 155,500
Biaya Parkir : 16.000
Sisa Saldo : 139.500
System by : parkOur v4.24.2-4`;
let f = S.extractFields(ticket);
ok('ticket kind', f.kind === 'parking', f);
ok('ticket place', f.place === 'City Plaza', f.place);
ok('ticket amount (not the balances)', f.amount === 16000 && f.currency === 'IDR', f.amount);
ok('ticket date = exit date', f.date === '2026-08-13' && f.time === '17:40', [f.date, f.time]);
ok('ticket plate', f.plate === 'B 1234 XYZ' && f.vehicle === 'Mobil', [f.plate, f.vehicle]);
ok('ticket duration', f.duration === '7 Jam 46 Mnt', f.duration);
ok('smart name', S.smartName(f) === 'Parking City Plaza 2026-08-13', S.smartName(f));

// OCR damage: junk first line, leading junk, "+" for ":", lost letters
const damaged = `.               ay EE ee    Es RRC a,      prec ama      ~N
fo             Struk Parkir
i           WISMA MULIA 1
~~ Jenis Trx.  : PREPAID/WSMPM2222
lasuk        : 2026-09-17 10:05:39/CPPM1
luar       + 2026-09-17 11:27:33/CPPK1
Saldo Awal : 227.200
Biaya Parkir : 9.000      |
Sab Saldo : 218.200`;
f = S.extractFields(damaged);
ok('damaged place', f.place === 'Wisma Mulia 1', f.place);
ok('damaged amount', f.amount === 9000, f.amount);
ok('damaged exit time', f.date === '2026-09-17' && f.time === '11:27', [f.date, f.time]);

// shop receipt (English labels, subtotal/tax/cash/change must not win)
const shop = `INDOMARET
Jl. Sudirman No. 1
Tgl 05/11/2026 15:25
AQUA 600ML      2 x 4.000    8.000
ROTI TAWAR                  15.500
SUBTOTAL                    23.500
PPN                          2.350
TOTAL                       25.850
TUNAI                       50.000
KEMBALI                     24.150`;
f = S.extractFields(shop);
ok('shop kind', f.kind === 'receipt', f.kind);
ok('shop amount = TOTAL', f.amount === 25850, f.amount);
ok('shop date', f.date === '2026-11-05' && f.time === '15:25', [f.date, f.time]);
ok('shop place', f.place === 'Indomaret', f.place);

const restaurant = `THE COFFEE HOUSE
Receipt #123
Aug 13, 2026 08:15 PM
Latte 2  $9.00
Total  $9.00
Tip    $1.00`;
f = S.extractFields(restaurant);
ok('usd receipt', f.amount === 9 && f.currency === 'USD' && f.date === '2026-08-13', f);

const fallback = `TOKO MAJU\nBelanja Rp 12.000\nSaldo Rp 100.000`;
f = S.extractFields(fallback);
ok('Rp fallback ignores balances', f.amount === 12000, f.amount);

ok('empty text', eq(S.extractFields(''), { kind: '', place: '', date: '', time: '', amount: null, currency: '', plate: '', vehicle: '', duration: '' }));

// --- words
const blocks = [{ paragraphs: [{ lines: [{ words: [{ text: 'Struk', bbox: { x0: 1, y0: 2, x1: 3, y1: 4 }, confidence: 96 },
  { text: '~', bbox: { x0: 1, y0: 2, x1: 3, y1: 4 }, confidence: 10 }] }] }] }];
ok('wordsFromBlocks', eq(S.wordsFromBlocks(blocks), [{ t: 'Struk', b: [1, 2, 3, 4] }]));

// --- names and money
ok('multi name', S.smartNameMulti([{ kind: 'parking', date: '2026-11-05' }, { kind: 'parking', date: '2026-08-13' }]) === 'Parking 2026-08-13 – 2026-11-05 (2)');
ok('multi name mixed', S.smartNameMulti([{ kind: 'parking', date: '2026-08-13' }, { kind: 'receipt', date: '2026-08-13' }]) === 'Receipts 2026-08-13 (2)');
ok('multi name of one = single', S.smartNameMulti([{ kind: 'parking', place: 'X', date: '2026-08-13' }]) === 'Parking X 2026-08-13');
ok('default name',S.isDefaultName('Scan 2026-12-02 14.05') && !S.isDefaultName('Parking X'));
ok('format IDR', S.formatAmount(1250000, 'IDR') === 'Rp 1.250.000');
ok('format USD', S.formatAmount(9, 'USD') === '$9.00');

// --- CSV
const csv = S.expensesCSV([
  { fields: { kind: 'parking', date: '2026-08-13', time: '17:40', place: 'City Plaza', amount: 16000, currency: 'IDR' }, name: 'A, "quoted"', count: 1 },
  { fields: { kind: 'receipt', place: '=cmd', amount: 4000, currency: 'IDR' }, name: 'B', count: 2 },
  { fields: {}, name: 'C', count: 1 },
]);
const rows = csv.replace(/^﻿/, '').trim().split('\r\n');
ok('csv BOM + header', csv.startsWith('﻿Date,Time,Type'));
ok('csv quoting', rows[1].includes('"A, ""quoted"""'), rows[1]);
ok('csv formula injection guarded', rows[2].includes('"=cmd"'), rows[2]);
ok('csv total', rows[rows.length - 1] === 'TOTAL,,,,20000,IDR,,,,,', rows[rows.length - 1]);
ok('totals', eq(S.totalsByCurrency([{ fields: { amount: 5, currency: 'USD' } }, { fields: { amount: 7 } }]), { USD: 5, IDR: 7 }));

// --- fit search
(async () => {
  const sizes = [900, 800, 700, 600, 500, 400, 300, 250, 200, 150, 120, 100];
  let calls = 0;
  const measure = (_, i) => { calls++; return Promise.resolve(sizes[i]); };
  let r = await S.fitSearch(S.SIZE_LEVELS, measure, 450);
  ok('fit picks best level under target', r.index === 5 && r.fits && r.bytes === 400, r);
  ok('fit uses few measurements', calls <= 5, calls);
  r = await S.fitSearch(S.SIZE_LEVELS, measure, 5000);
  ok('fit: already small enough', r.index === 0 && r.fits);
  r = await S.fitSearch(S.SIZE_LEVELS, measure, 50);
  ok('fit: impossible returns smallest', r.index === 11 && !r.fits && r.bytes === 100, r);

  // --- trash
  const now = Date.UTC(2026, 11, 2);
  ok('trash not expired', !S.trashExpired({ deletedAt: now - 29 * 864e5 }, now));
  ok('trash expired', S.trashExpired({ deletedAt: now - 31 * 864e5 }, now));
  ok('live doc never expires', !S.trashExpired({}, now));
  ok('days left', S.trashDaysLeft({ deletedAt: now - 10 * 864e5 }, now) === 20);

  // --- signature geometry
  const r0 = { x: 0.1, y: 0.7, w: 0.3, h: 0.1 };
  const r1 = S.rotateRect(r0, 1);
  ok('rotate 90', Math.abs(r1.x - 0.2) < 1e-9 && r1.y === 0.1 && r1.w === 0.1 && r1.h === 0.3, r1);
  const r4 = S.rotateRect(r0, 4);
  ok('rotate 360 = same', Math.abs(r4.x - r0.x) < 1e-9 && Math.abs(r4.y - r0.y) < 1e-9 && r4.w === r0.w);
  const r2 = S.rotateRect(r0, 2);
  ok('rotate 180', Math.abs(r2.x - 0.6) < 1e-9 && Math.abs(r2.y - 0.2) < 1e-9, r2);
  ok('rotSteps', S.rotSteps(270, 90) === 2 && S.rotSteps(90, 0) === 3 && S.rotSteps(0, 0) === 0);
  ok('validMark', S.validMark({ kind: 'sig', img: 'data:image/png;base64,AAA', x: 0.1, y: 0.1, w: 0.2, h: 0.1, rot: 0 }) &&
    !S.validMark({ kind: 'sig', img: 'javascript:1', x: 0, y: 0, w: 1, h: 1 }));

  // --- searchable PDF text layer, with the vendored jsPDF the app ships
  const { jsPDF } = require('../lib/jspdf.umd.min.js');
  const fflate = require('../lib/fflate.min.js');
  const pdf = new jsPDF({ unit: 'pt', format: [595.28, 841.89], compress: true });
  const written = S.pdfTextLayer(pdf, { words: [{ t: 'Struk', b: [0.37, 0.19, 0.47, 0.22] }, { t: '16.000', b: [0.35, 0.77, 0.47, 0.8] },
    { t: '✓', b: [0.1, 0.9, 0.2, 0.92] }, { t: 'x', b: [0.5, 0.5, 0.5, 0.6] }] }, 20, 40, 555, 760);
  const buf = new Uint8Array(pdf.output('arraybuffer')), str = Buffer.from(buf).toString('latin1');
  let content = '';
  for (let at = str.indexOf('stream\n'); at >= 0; at = str.indexOf('stream\n', at + 1)) {
    const end = str.indexOf('endstream', at); if (end < 0) break;
    try { content += Buffer.from(fflate.unzlibSync(buf.slice(at + 7, end))).toString('latin1'); } catch { /* not a deflated stream */ }
    at = end + 9;
  }
  const words = [...content.matchAll(/\(([^)]*)\) Tj/g)].map(m => m[1]);
  ok('pdf text layer: invisible words written', written === 2 && /3 Tr/.test(content) && words.includes('Struk') && words.includes('16.000'), { written, words });
  ok('pdf text layer: nothing without OCR', S.pdfTextLayer(pdf, null, 0, 0, 1, 1) === 0);

  console.log(fails ? `${fails} FAILED` : 'OK');
  process.exit(fails ? 1 : 0);
})();
