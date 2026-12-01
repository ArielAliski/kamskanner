// Tests for backup.js (manifest build/parse, ZIP write/read, nudge logic). No dependencies beyond Node 18+.
// run: node tests/test_backup.js
const assert = require('assert');
const fflate = require('../lib/fflate.min.js');
const B = require('../backup.js');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok  ', name); }
  catch (e) { failed++; console.log('FAIL', name, '\n     ', e && e.stack || e); }
}

const jpeg = n => new Blob([new Uint8Array(1000 + n).map((_, i) => (i * 7 + n) & 255)], { type: 'image/jpeg' });
const sampleEntries = () => [
  { meta: { id: 'd1', name: 'Parking: 12/05', created: 1, updated: 5 },
    pages: [
      { id: 'p1', corners: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]], filter: 'natural', rot: 90, w: 10, h: 20, out: jpeg(1), src: jpeg(2) },
      { id: 'p2', corners: null, filter: 'bw', rot: 0, w: 10, h: 20, out: jpeg(3), src: null },
    ] },
  { meta: { id: 'd2', name: 'parking: 12/05', created: 2, updated: 6 }, // same folder name, different case
    pages: [{ id: 'p1', corners: [[0, 0], [1, 0], [1, 1], [0, 1]], filter: 'gray', rot: 0, w: 5, h: 5, out: jpeg(4), src: jpeg(5) }] },
  { meta: { id: 'd3', name: '...', created: 3, updated: 7 }, pages: [{ id: 'x', out: null }] }, // no usable page
];

(async () => {
  await test('file names', () => {
    const d = new Date(2026, 11, 2, 9, 5);
    assert.strictEqual(B.backupFileName(d), 'KamSkanner-backup-2026-12-02-0905.zip');
    assert.strictEqual(B.safeName('a/b:c*?'), 'a-b-c-');
    assert.strictEqual(B.safeName('name. '), 'name');
    assert.strictEqual(B.safeName('   '), 'Scan');
    assert.strictEqual(B.pageFileName(3, 9, 'jpg'), 'page-03.jpg');
    assert.strictEqual(B.pageFileName(7, 120, 'png'), 'page-007.png');
  });

  await test('planBackup layout', () => {
    const { manifest, files, skipped } = B.planBackup(sampleEntries(), { now: 1000, appVersion: 'test' });
    assert.strictEqual(manifest.format, B.FORMAT);
    assert.strictEqual(manifest.counts.scans, 3);
    assert.strictEqual(manifest.counts.pages, 3);
    assert.strictEqual(skipped, 1);
    const d1 = manifest.docs[0], d2 = manifest.docs[1];
    assert.strictEqual(d1.pages[0].out, 'Scans/Parking- 12-05/page-01.jpg');
    assert.strictEqual(d1.pages[1].out, 'Scans/Parking- 12-05/page-02.jpg');
    assert.strictEqual(d1.pages[0].src, '_data/d1/p1-src.jpg');
    assert.strictEqual(d1.pages[1].src, null);
    assert.strictEqual(d2.pages[0].out, 'Scans/parking- 12-05 (2)/page-01.jpg', 'folders unique ignoring case');
    assert.strictEqual(d2.pages[0].src, '_data/d2/p1-src.jpg', 'same page id in two docs gets distinct src paths');
    assert.strictEqual(new Set(files.map(f => f.path)).size, files.length, 'no duplicate paths');
    assert.deepStrictEqual(files.map(f => f.kind), ['out', 'src', 'out', 'out', 'src']);
  });

  await test('parseManifest round trip and repair', () => {
    const { manifest } = B.planBackup(sampleEntries(), { now: 1000 });
    const json = JSON.parse(JSON.stringify(manifest));
    const r = B.parseManifest(json, () => true);
    assert.strictEqual(r.docs.length, 2);
    assert.deepStrictEqual(r.problems.map(p => p.reason), ['no pages']);
    assert.strictEqual(r.docs[0].pages[0].rot, 90);
    assert.strictEqual(r.docs[0].pages[0].filter, 'natural');
    // page without original photo: re-edit must start from the final image, unfiltered and unrotated
    assert.strictEqual(r.docs[0].pages[1].src, null);
    assert.strictEqual(r.docs[0].pages[1].filter, 'original');
    assert.deepStrictEqual(r.docs[0].pages[1].corners, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  });

  await test('parseManifest rejects or isolates bad input', () => {
    assert.throws(() => B.parseManifest(null), /not valid/);
    assert.throws(() => B.parseManifest({ hello: 1 }), /not a KamSkanner backup/);
    assert.throws(() => B.parseManifest({ format: B.FORMAT + 1, docs: [] }), /newer version/);
    const { manifest } = B.planBackup(sampleEntries(), { now: 1000 });
    // a missing page image drops that whole scan (never half a doc)
    const r = B.parseManifest(manifest, p => p !== 'Scans/Parking- 12-05/page-02.jpg');
    assert.deepStrictEqual(r.docs.map(d => d.id), ['d2']);
    assert.ok(r.problems.some(p => p.reason === 'missing page image'));
    // a missing original only downgrades that page
    const r2 = B.parseManifest(manifest, p => p !== '_data/d1/p1-src.jpg');
    assert.strictEqual(r2.docs[0].pages[0].src, null);
    assert.strictEqual(r2.docs[0].pages[0].rot, 0);
    // bad corners are replaced
    const m = JSON.parse(JSON.stringify(manifest)); m.docs[1].pages[0].corners = [[0, 0], [2, 0]];
    assert.deepStrictEqual(B.parseManifest(m).docs[1].pages[0].corners, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  });

  await test('backupNudge thresholds', () => {
    const day = 864e5, now = 100 * day;
    assert.strictEqual(B.backupNudge([], 0, now), null);
    assert.deepStrictEqual(B.backupNudge([{ updated: 1 }], 0, now), { pending: 1, never: true });
    const last = now - day;
    const docs = n => Array.from({ length: n }, () => ({ updated: last + 1 }));
    assert.strictEqual(B.backupNudge(docs(B.NUDGE_MIN_SCANS), last, now), null);
    assert.deepStrictEqual(B.backupNudge(docs(B.NUDGE_MIN_SCANS + 1), last, now), { pending: B.NUDGE_MIN_SCANS + 1, never: false });
    const old = now - (B.NUDGE_MAX_DAYS + 1) * day;
    assert.deepStrictEqual(B.backupNudge([{ updated: old + 1 }, { updated: old - 1 }], old, now), { pending: 1, never: false });
    assert.strictEqual(B.backupNudge([{ updated: old - 1 }], old, now), null, 'nothing changed since backup');
  });

  await test('crc32 known value', () => {
    assert.strictEqual(B.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  });

  await test('zip write -> own reader, with UTF-8 names and Blob parts', async () => {
    const z = B.createZipWriter();
    const a = jpeg(9), name = 'Scans/Tiket parkir é ü 漢/page-01.jpg';
    await z.add('backup.json', JSON.stringify({ hi: 1 }));
    await z.add(name, a);
    await z.add('empty.bin', new Uint8Array(0));
    const blob = z.finish();
    assert.strictEqual(z.count, 3);
    const idx = await B.readZip(blob);
    assert.deepStrictEqual([...idx.keys()], ['backup.json', name, 'empty.bin']);
    assert.deepStrictEqual(JSON.parse(new TextDecoder().decode(await B.entryData(blob, idx.get('backup.json')))), { hi: 1 });
    const got = await B.entryData(blob, idx.get(name));
    assert.deepStrictEqual(Buffer.from(got), Buffer.from(await a.arrayBuffer()));
    assert.strictEqual((await B.entryData(blob, idx.get('empty.bin'))).length, 0);
  });

  await test('zip readable by a standard unzipper (fflate)', async () => {
    const z = B.createZipWriter();
    await z.add('a.txt', 'hello');
    await z.add('dir/b.jpg', jpeg(1));
    const u8 = new Uint8Array(await z.finish().arrayBuffer());
    const files = fflate.unzipSync(u8);
    assert.strictEqual(new TextDecoder().decode(files['a.txt']), 'hello');
    assert.strictEqual(files['dir/b.jpg'].length, 1001);
  });

  await test('reader handles deflated zips (e.g. re-zipped on Windows)', async () => {
    const data = fflate.zipSync({ 'backup.json': [new TextEncoder().encode('{"x":"' + 'y'.repeat(5000) + '"}'), { level: 9 }] });
    const blob = new Blob([data]);
    const idx = await B.readZip(blob);
    const e = idx.get('backup.json');
    assert.strictEqual(e.method, 8);
    assert.strictEqual(JSON.parse(new TextDecoder().decode(await B.entryData(blob, e))).x.length, 5000);
  });

  await test('reader detects truncated and corrupt files', async () => {
    const z = B.createZipWriter();
    await z.add('backup.json', '{}');
    await z.add('x.jpg', jpeg(2));
    const u8 = new Uint8Array(await z.finish().arrayBuffer());
    await assert.rejects(B.readZip(new Blob([u8.slice(0, u8.length - 40)])), /not a ZIP|incomplete|damaged/);
    await assert.rejects(B.readZip(new Blob([new Uint8Array(10)])), /not a ZIP/);
    const bad = u8.slice(); bad[30 + 'backup.json'.length + 1] ^= 0xFF; // flip a byte inside backup.json data
    const blob = new Blob([bad]);
    const idx = await B.readZip(blob);
    await assert.rejects(B.entryData(blob, idx.get('backup.json')), /Damaged data/);
    assert.ok(await B.entryData(blob, idx.get('x.jpg')));
  });

  await test('full backup -> restore plan round trip', async () => {
    const entries = sampleEntries();
    const { manifest, files } = B.planBackup(entries, { now: 5 });
    const z = B.createZipWriter();
    await z.add('backup.json', JSON.stringify(manifest));
    for (const f of files) await z.add(f.path, entries[f.doc].pages[f.page][f.kind]);
    const blob = z.finish();
    const idx = await B.readZip(blob);
    const m = JSON.parse(new TextDecoder().decode(await B.entryData(blob, idx.get('backup.json'))));
    const plan = B.parseManifest(m, p => idx.has(p));
    assert.strictEqual(plan.docs.length, 2);
    const p0 = plan.docs[0].pages[0];
    const out = await B.entryData(blob, idx.get(p0.out)), src = await B.entryData(blob, idx.get(p0.src));
    assert.deepStrictEqual(Buffer.from(out), Buffer.from(await entries[0].pages[0].out.arrayBuffer()));
    assert.deepStrictEqual(Buffer.from(src), Buffer.from(await entries[0].pages[0].src.arrayBuffer()));
  });

  await test('OCR text, signatures and receipt fields survive a backup; bad ones are dropped', () => {
    const entries = sampleEntries();
    const sig = { kind: 'sig', img: 'data:image/png;base64,iVBORw0KGgo=', x: 0.5, y: 0.8, w: 0.3, h: 0.1, rot: 90 };
    entries[0].meta.fields = { kind: 'parking', place: 'City Plaza', date: '2026-08-13', time: '17:40', amount: 16000, currency: 'IDR', manual: true, evil: '<x>' };
    entries[0].pages[0].ocr = { text: 'Struk Parkir', words: [{ t: 'Struk', b: [0.1, 0.1, 0.3, 0.15] }, { t: 'bad', b: [0, 0, 9, 1] }], rev: 'r1', at: 7 };
    entries[0].pages[0].marks = [sig, { kind: 'sig', img: 'javascript:alert(1)', x: 0, y: 0, w: 1, h: 1 }];
    entries[0].pages[0].fields = { kind: 'parking', amount: 9000, currency: 'IDR', date: '2026-09-17' };
    const { manifest } = B.planBackup(entries, { now: 5 });
    const plan = B.parseManifest(JSON.parse(JSON.stringify(manifest)));
    const d = plan.docs[0], p = d.pages[0];
    assert.strictEqual(d.fields.amount, 16000);
    assert.strictEqual(d.fields.place, 'City Plaza');
    assert.strictEqual(d.fields.manual, true);
    assert.ok(!('evil' in d.fields));
    assert.strictEqual(p.ocr.text, 'Struk Parkir');
    assert.deepStrictEqual(p.ocr.words, [{ t: 'Struk', b: [0.1, 0.1, 0.3, 0.15] }]);
    assert.deepStrictEqual(p.marks, [sig]);
    assert.strictEqual(p.fields.amount, 9000);
    assert.strictEqual(p.fields.date, '2026-09-17');
    assert.ok(!plan.docs[1].fields && !plan.docs[1].pages[0].ocr && !plan.docs[1].pages[0].marks);
  });

  console.log(failed ? `${failed} FAILED` : 'OK');
  process.exit(failed ? 1 : 0);
})();
