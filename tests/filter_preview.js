// Dev tool: render every filter on real photos and write side-by-side sheets to tests/out/ for eyeballing.
// Optionally adds a synthetic shadow + warm tint first (--shadow), because cleaned-up scans are already flat.
// Dev-only deps (not shipped): npm i --no-save @techstark/opencv-js sharp
// run: node tests/filter_preview.js [folder=examples] [--shadow]
const fs = require('fs'), path = require('path');
const sharp = require('sharp');
const CVOps = require('../cvops.js');

const args = process.argv.slice(2);
const dir = args.find(a => !a.startsWith('--')) || 'examples';
const shadow = args.includes('--shadow');
const outDir = path.join(__dirname, 'out');

(async () => {
  let cv = require('@techstark/opencv-js');
  if (cv instanceof Promise) cv = await cv;
  else if (!cv.Mat) await new Promise(r => { cv.onRuntimeInitialized = r; });
  fs.mkdirSync(outDir, { recursive: true });
  const files = fs.readdirSync(dir).filter(f => /\.(jpe?g|png)$/i.test(f));
  for (const f of files) {
    const { data, info } = await sharp(path.join(dir, f)).rotate().resize(900, 900, { fit: 'inside' })
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const w = info.width, h = info.height, px = new Uint8ClampedArray(data);
    if (shadow) { // diagonal shadow band + warm paper tint
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 4;
        const t = (x / w + y / h) / 2;
        const f2 = 0.45 + 0.55 * Math.min(1, Math.max(0, (t - 0.25) * 3));
        px[k] *= f2 * 0.97; px[k + 1] *= f2 * 0.92; px[k + 2] *= f2 * 0.8;
      }
    }
    const tiles = [];
    for (const name of CVOps.FILTERS) {
      const t0 = Date.now();
      const r = name === 'original' ? { data: px, width: w, height: h } : CVOps.filter(cv, px, w, h, name);
      const ms = Date.now() - t0;
      const label = Buffer.from(`<svg width="${w}" height="40"><rect width="100%" height="100%" fill="#000"/>` +
        `<text x="10" y="28" font-size="24" fill="#fff" font-family="sans-serif">${name} ${ms}ms</text></svg>`);
      tiles.push(await sharp(Buffer.from(r.data.buffer, r.data.byteOffset, r.data.length), { raw: { width: w, height: h, channels: 4 } })
        .extend({ top: 40, background: '#000' }).composite([{ input: label, top: 0, left: 0 }]).png().toBuffer());
    }
    const sheet = sharp({ create: { width: w * tiles.length, height: h + 40, channels: 4, background: '#000' } })
      .composite(tiles.map((input, i) => ({ input, left: i * w, top: 0 })));
    const out = path.join(outDir, path.parse(f).name + (shadow ? '-shadow' : '') + '.jpg');
    await sheet.jpeg({ quality: 80 }).toFile(out);
    console.log('wrote', out);
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
