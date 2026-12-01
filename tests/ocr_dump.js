// Dev tool: OCR every photo in a folder with the vendored language data (ind+eng) and print the receipt fields
// found by smart.js. Writes the raw text to tests/out/ocr/ (gitignored) so it can be inspected.
// Dev-only deps (not shipped): npm i --no-save tesseract.js@7.0.0 sharp
// run: node tests/ocr_dump.js [folder=examples]
const fs = require('fs'), path = require('path');
const sharp = require('sharp');
const { createWorker } = require('tesseract.js');
const Smart = require('../smart.js');

const dir = process.argv[2] || 'examples';
const outDir = path.join(__dirname, 'out', 'ocr');

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const worker = await createWorker('ind+eng', 1, {
    langPath: path.join(__dirname, '..', 'lib', 'ocr'), cacheMethod: 'none', gzip: true,
  });
  // Same settings as the app (see ocrPage in app.js).
  await worker.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' });
  const files = fs.readdirSync(dir).filter(f => /\.(jpe?g|png)$/i.test(f));
  let found = 0;
  for (const f of files) {
    // The app OCRs page.out downscaled to at most 2000 px, so do the same here.
    const buf = await sharp(path.join(dir, f)).rotate().resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const t0 = Date.now();
    const { data } = await worker.recognize(buf, {}, { text: true, blocks: true });
    const ms = Date.now() - t0;
    fs.writeFileSync(path.join(outDir, f.replace(/\.\w+$/, '.txt')), data.text);
    const fields = Smart.extractFields(data.text);
    const words = Smart.wordsFromBlocks(data.blocks).length;
    if (fields.amount && fields.date) found++;
    console.log(`${f} (${ms} ms, ${words} words):`, JSON.stringify(fields));
  }
  console.log(`amount+date found on ${found} of ${files.length}`);
  await worker.terminate();
})().catch(e => { console.error('FAIL', e); process.exit(1); });
