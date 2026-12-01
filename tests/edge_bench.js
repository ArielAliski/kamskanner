// Edge-detection benchmark. Builds realistic test photos with known corners by placing cropped ticket scans
// onto generated surfaces (wood, grey/white desk, dashboard, cloth, hand) with rotation, perspective, shadows,
// blur and noise, then scores CVOps.detectQuad against the true corners.
// Dev-only deps (not shipped): npm i --no-save @techstark/opencv-js sharp
// run: node tests/edge_bench.js [folder=examples] [--legacy] [--save]
//   --legacy  also score the old single-strategy detector (detectCornersLegacy) for comparison
//   --save    write annotated failures to tests/out/edges/ (gitignored)
// Without a photo folder it uses synthetic tickets, so it also runs on a fresh checkout.
const fs = require('fs'), path = require('path');
const CVOps = require('../cvops.js');

const args = process.argv.slice(2);
const dir = args.find(a => !a.startsWith('--')) || 'examples';
const SAVE = args.includes('--save'), LEGACY = args.includes('--legacy');
const W = 600, H = 800; // portrait phone photo at the app's detection size (~600 px)
const OK_ERR = 0.03;    // a detection counts when every corner is within 3% of the image diagonal

let seed = Number(process.env.SEED) || 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const between = (a, b) => a + (b - a) * rnd();

function noise2(x, y, s) { // cheap value noise
  const n = Math.sin(x * 12.9898 * s + y * 78.233 * s) * 43758.5453;
  return n - Math.floor(n);
}

const SURFACES = {
  wood(x, y) { const g = 0.5 + 0.5 * Math.sin(y * 0.09 + Math.sin(x * 0.01) * 4) ; const v = 70 + 50 * g + 10 * noise2(x, y, 1); return [v * 1.25, v * 0.9, v * 0.6]; },
  greyDesk(x, y) { const v = 175 + 12 * noise2(x >> 2, y >> 2, 1); return [v, v, v + 4]; },
  whiteDesk(x, y) { const v = 205 + 10 * noise2(x >> 1, y >> 1, 1); return [v, v - 2, v - 6]; },
  dashboard(x, y) { const v = 38 + 22 * noise2(x, y, 1); return [v, v, v + 2]; },
  cloth(x, y) { const c = ((x >> 4) + (y >> 4)) & 1; return c ? [40, 70, 140] : [90, 120, 190]; },
  denim(x, y) { const v = 60 + 30 * noise2(x, y, 1) + 15 * Math.sin((x + y) * 0.8); return [v * 0.6, v * 0.8, v * 1.4]; },
  hand(x, y) { // skin-coloured palm on a dark floor
    const dx = (x - W * 0.5) / (W * 0.42), dy = (y - H * 0.55) / (H * 0.38);
    if (dx * dx + dy * dy < 1) { const v = 0.85 + 0.15 * noise2(x >> 3, y >> 3, 1); return [224 * v, 172 * v, 140 * v]; }
    return [30, 28, 26];
  },
  tiles(x, y) { const line = x % 120 < 3 || y % 120 < 3; return line ? [120, 120, 120] : [225, 225, 220]; },
};

async function loadTickets(cv) {
  const out = [];
  if (fs.existsSync(dir)) {
    const sharp = require('sharp');
    for (const f of fs.readdirSync(dir).filter(f => /\.(jpe?g|png)$/i.test(f))) {
      const { data, info } = await sharp(path.join(dir, f)).rotate().resize(500, 500, { fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      out.push({ name: f, w: info.width, h: info.height, data: new Uint8ClampedArray(data) });
    }
  }
  if (!out.length) { // synthetic tickets: off-white paper with text rows
    for (let k = 0; k < 6; k++) {
      const w = 260 + k * 30, h = 330 + k * 40, d = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, txt = y % 28 < 6 && x > 20 && x < w - 20 && (x % 37) < 29 && y > 30 && y < h - 30;
        const v = txt ? 40 : 240 - (k % 3) * 6; d[i] = v; d[i + 1] = v; d[i + 2] = v - 4; d[i + 3] = 255;
      }
      out.push({ name: 'synthetic-' + k, w, h, data: d });
    }
  }
  return out;
}

function makeScene(cv, t, surfaceName) {
  const surf = SURFACES[surfaceName];
  const img = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const c = surf(x, y), i = (y * W + x) * 4;
    img[i] = c[0]; img[i + 1] = c[1]; img[i + 2] = c[2]; img[i + 3] = 255;
  }
  // ticket size: 6% to 45% of the frame, any rotation up to ±35°, perspective tilt, off-centre
  const frac = between(0.06, 0.45), aspect = t.w / t.h;
  const th = Math.sqrt(frac * W * H / aspect), tw = th * aspect;
  const ang = between(-35, 35) * Math.PI / 180;
  const cx = W / 2 + between(-0.15, 0.15) * W, cy = H / 2 + between(-0.12, 0.12) * H;
  const persp = between(0, 0.12);
  const base = [[-tw / 2, -th / 2], [tw / 2, -th / 2], [tw / 2, th / 2], [-tw / 2, th / 2]];
  const shrinkTop = rnd() < 0.5;
  const quad = base.map(([x, y], k) => {
    const top = k < 2;
    const s = (top === shrinkTop) ? 1 - persp : 1;
    x *= s;
    const jx = between(-0.03, 0.03) * tw, jy = between(-0.03, 0.03) * th;
    const rx = x * Math.cos(ang) - y * Math.sin(ang) + jx, ry = x * Math.sin(ang) + y * Math.cos(ang) + jy;
    return [cx + rx, cy + ry];
  });
  // keep the whole ticket in frame
  const minX = Math.min(...quad.map(p => p[0])), maxX = Math.max(...quad.map(p => p[0]));
  const minY = Math.min(...quad.map(p => p[1])), maxY = Math.max(...quad.map(p => p[1]));
  const sx = minX < 8 ? 8 - minX : maxX > W - 8 ? W - 8 - maxX : 0;
  const sy = minY < 8 ? 8 - minY : maxY > H - 8 ? H - 8 - maxY : 0;
  quad.forEach(p => { p[0] += sx; p[1] += sy; });

  const src = new cv.Mat(t.h, t.w, cv.CV_8UC4); src.data.set(t.data);
  const dst = new cv.Mat();
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, t.w, 0, t.w, t.h, 0, t.h]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(src, dst, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0, 0));
  const d = dst.data;
  for (let i = 0; i < W * H * 4; i += 4) {
    const a = d[i + 3] / 255; if (!a) continue;
    for (let c = 0; c < 3; c++) img[i + c] = img[i + c] * (1 - a) + d[i + c] * a;
  }
  [src, dst, from, to, M].forEach(m => m.delete());

  // lighting: a soft shadow/gradient across the frame, warm tint, optional glare, noise
  const shadow = rnd() < 0.6, gx = between(-1, 1), gy = between(-1, 1), depth = between(0.25, 0.55);
  const warm = rnd() < 0.5, glare = rnd() < 0.25, gcx = between(0.2, 0.8) * W, gcy = between(0.2, 0.8) * H;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    let f = 1;
    if (shadow) { const t2 = ((x / W - 0.5) * gx + (y / H - 0.5) * gy) + 0.5; f *= 1 - depth * Math.min(1, Math.max(0, t2 * 1.4 - 0.2)); }
    for (let c = 0; c < 3; c++) {
      let v = img[i + c] * f * (warm ? [1, 0.94, 0.82][c] : 1);
      if (glare) { const r = Math.hypot(x - gcx, y - gcy) / 90; v += 90 * Math.exp(-r * r); }
      v += (rnd() - 0.5) * 14;
      img[i + c] = v;
    }
  }
  // camera blur
  const blur = between(0, 1.6);
  if (blur > 0.4) {
    const m = new cv.Mat(H, W, cv.CV_8UC4); m.data.set(img);
    cv.GaussianBlur(m, m, new cv.Size(0, 0), blur);
    img.set(m.data); m.delete();
  }
  return { img, truth: quad.map(([x, y]) => [x / W, y / H]), frac };
}

// Worst corner distance as a fraction of the diagonal, for the best matching of found corners to true corners
// (any starting corner, either direction), so the score doesn't depend on which corner is called "top-left".
function cornerError(found, truth) {
  const diag = Math.hypot(W, H);
  let best = Infinity;
  for (const dir of [1, -1]) for (let s = 0; s < 4; s++) {
    const e = Math.max(...found.map((c, i) => { const t = truth[(s + dir * i + 8) % 4]; return Math.hypot((c[0] - t[0]) * W, (c[1] - t[1]) * H); }));
    best = Math.min(best, e);
  }
  return best / diag;
}
function orderTruth(q) { // the same TL,TR,BR,BL ordering the detector uses
  return CVOps.orderPoints(q.map(([x, y]) => ({ x, y }))).map(p => [p.x, p.y]);
}

(async () => {
  let cv = require('@techstark/opencv-js');
  if (cv instanceof Promise) cv = await cv;
  else if (!cv.Mat) await new Promise(r => { cv.onRuntimeInitialized = r; });
  const tickets = await loadTickets(cv);
  const sharp = SAVE ? require('sharp') : null;
  const outDir = path.join(__dirname, 'out', 'edges');
  if (SAVE) fs.mkdirSync(outDir, { recursive: true });

  const detectors = [['multi', (img, no) => { const dbg = process.env.SCENE == no ? [] : null; const r = CVOps.detectQuad(cv, img, W, H, dbg); if (dbg) { dbg.sort((a, b) => b.score - a.score).slice(0, 8).forEach(c => console.log(c.score.toFixed(3), c.method, Math.round(c.area), c.q.map(p => Math.round(p.x) + ',' + Math.round(p.y)).join(' '))); console.log('chosen', r && r.method, r && r.corners.map(c => [Math.round(c[0] * W), Math.round(c[1] * H)].join(',')).join(' ')); } return r && r.corners; }]];
  if (LEGACY) detectors.unshift(['legacy', (img) => CVOps.detectCornersLegacy(cv, img, W, H)]);
  const stats = {};
  for (const [name] of detectors) stats[name] = { ok: 0, n: 0, ms: 0, bySurface: {} };
  let sceneNo = 0;
  for (const surface of Object.keys(SURFACES)) {
    for (const t of tickets) {
      const sc = makeScene(cv, t, surface);
      const truth = orderTruth(sc.truth);
      if (process.env.SCENE == sceneNo + 1) console.log('truth', truth.map(c => [Math.round(c[0] * W), Math.round(c[1] * H)].join(',')).join(' '));
      sceneNo++;
      for (const [name, fn] of detectors) {
        const st = stats[name];
        const t0 = Date.now();
        const found = fn(sc.img, sceneNo);
        st.ms += Date.now() - t0;
        const err = found ? cornerError(found, truth) : 1;
        const good = err < OK_ERR;
        st.n++; if (good) st.ok++;
        const bs = st.bySurface[surface] || (st.bySurface[surface] = { ok: 0, n: 0 });
        bs.n++; if (good) bs.ok++;
        if (SAVE && !good && name === 'multi') {
          const ann = new Uint8ClampedArray(sc.img);
          const draw = (q, col) => { for (let k = 0; k < 4; k++) { const a = q[k], b = q[(k + 1) % 4]; for (let s = 0; s <= 1; s += 0.002) {
            const x = Math.round((a[0] + (b[0] - a[0]) * s) * W), y = Math.round((a[1] + (b[1] - a[1]) * s) * H);
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const i = (yy * W + xx) * 4; ann[i] = col[0]; ann[i + 1] = col[1]; ann[i + 2] = col[2]; } } } };
          draw(truth, [0, 255, 0]); if (found) draw(found, [255, 0, 0]);
          await sharp(Buffer.from(ann.buffer), { raw: { width: W, height: H, channels: 4 } }).jpeg().toFile(path.join(outDir, `${String(sceneNo).padStart(3, '0')}-${surface}.jpg`));
        }
      }
    }
  }
  for (const [name] of detectors) {
    const st = stats[name];
    console.log(`\n${name}: ${st.ok}/${st.n} = ${(100 * st.ok / st.n).toFixed(0)}% within ${OK_ERR * 100}% of the diagonal, avg ${(st.ms / st.n).toFixed(0)} ms`);
    for (const [s, b] of Object.entries(st.bySurface)) console.log(`  ${s.padEnd(10)} ${b.ok}/${b.n}`);
  }
  // Regression guard (used by the release checklist): the multi-strategy detector must stay at or above 85%.
  const m = stats.multi;
  if (m.ok / m.n < 0.85) { console.log('\nFAIL: detection rate below 85%'); process.exit(1); }
  console.log('\nOK');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
