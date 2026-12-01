const path = '@techstark/opencv-js'; // run: npm i -D @techstark/opencv-js
const CVOps = require('../cvops.js');
(async () => {
  let m = require(path);
  if (m instanceof Promise) m = await m;
  else if (!m.Mat) await new Promise(r => { m.onRuntimeInitialized = r; });
  const cv = m;
  console.log('cv ready, Mat?', typeof cv.Mat);
  const W = 600, H = 450;
  const buf = new Uint8ClampedArray(W * H * 4);
  // dark brown "table"
  for (let i = 0; i < W * H; i++) { buf[i*4]=70; buf[i*4+1]=55; buf[i*4+2]=40; buf[i*4+3]=255; }
  // white skewed quad
  const quad = [[110,60],[470,90],[500,380],[80,340]];
  function inside(x,y){ // convex polygon test
    let s=0; for(let i=0;i<4;i++){ const a=quad[i], b=quad[(i+1)%4]; const c=(b[0]-a[0])*(y-a[1])-(b[1]-a[1])*(x-a[0]); if(c===0) continue; if(s===0) s=Math.sign(c); else if(Math.sign(c)!==s) return false;} return true; }
  for (let y=0;y<H;y++) for (let x=0;x<W;x++) if (inside(x,y)) { const k=(y*W+x)*4; const line=(y%24<4)&&x>150&&x<430; const v=line?30:235; buf[k]=v;buf[k+1]=v;buf[k+2]=v; }
  const t0=Date.now();
  const corners = CVOps.detectCorners(cv, buf, W, H);
  console.log('corners (px):', corners && corners.map(c=>[Math.round(c[0]*W),Math.round(c[1]*H)]), 'expected', JSON.stringify(quad), (Date.now()-t0)+'ms');
  if (!corners) process.exit(1);
  const maxErr = Math.max(...corners.map((c,i)=>Math.hypot(c[0]*W-quad[i][0], c[1]*H-quad[i][1])));
  console.log('max corner error px:', maxErr.toFixed(1));
  const out = CVOps.warp(cv, buf, W, H, corners, 2400);
  console.log('warp size', out.width, out.height, 'bytes', out.data.length === out.width*out.height*4);
  for (const f of CVOps.FILTERS) {
    const r = CVOps.filter(cv, out.data, out.width, out.height, f);
    let sum=0, dark=0; for(let i=0;i<r.data.length;i+=4){sum+=r.data[i]; if(r.data[i]<100)dark++;}
    console.log(f, r.width+'x'+r.height, 'mean', (sum/(r.data.length/4)).toFixed(1), 'dark px', dark, 'alpha', r.data[3]);
    if (r.width !== out.width || r.height !== out.height || r.data[3] !== 255) throw new Error(f + ': bad output');
  }

  // Shadow removal: a white page with text lines, darkened by a strong left-to-right shadow and a warm tint.
  // After 'noshadow'/'clean' the paper must be near-uniform white and the text must still be dark.
  const PW = 800, PH = 1000, page = new Uint8ClampedArray(PW * PH * 4), isText = new Uint8Array(PW * PH);
  for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) {
    const k = y * PW + x, txt = (y % 40 < 6) && x > 80 && x < 720 && (x % 50 < 38);
    isText[k] = txt ? 1 : 0;
    const shade = 0.35 + 0.65 * (x / PW), v = (txt ? 60 : 245) * shade;
    page[k*4] = v; page[k*4+1] = v * 0.93; page[k*4+2] = v * 0.8; page[k*4+3] = 255;
  }
  for (const f of ['noshadow', 'clean', 'vivid']) {
    const t1 = Date.now();
    const r = CVOps.filter(cv, page, PW, PH, f);
    const ms = Date.now() - t1;
    // paper pixels well away from text: sample left (deep shadow) and right (lit) columns
    const paper = side => { let s = 0, n = 0; for (let y = 20; y < PH; y += 40) for (let x = side; x < side + 40; x++) { const k=(y*PW+x)*4; s += (r.data[k]+r.data[k+1]+r.data[k+2])/3; n++; } return s / n; };
    let ink = 0, inkN = 0; for (let k = 0; k < PW * PH; k++) if (isText[k]) { ink += r.data[k*4]; inkN++; }
    const L = paper(10), R = paper(PW - 50), I = ink / inkN;
    console.log(f, `paper left ${L.toFixed(0)} right ${R.toFixed(0)} ink ${I.toFixed(0)} ${ms}ms`);
    if (L < 225 || R < 225 || Math.abs(L - R) > 15) throw new Error(f + ': shadow not removed');
    if (I > 140) throw new Error(f + ': text lost');
  }
  // WASM leak check: repeated filtering must not keep growing the heap.
  const heap = () => { const m = new cv.Mat(1, 1, cv.CV_8UC1); const n = m.data.buffer.byteLength; m.delete(); return n; };
  for (let i = 0; i < 3; i++) for (const f of CVOps.FILTERS) CVOps.filter(cv, page, PW, PH, f); // warm up
  const h0 = heap();
  for (let i = 0; i < 15; i++) for (const f of CVOps.FILTERS) CVOps.filter(cv, page, PW, PH, f);
  console.log('heap before/after 105 filter runs (MB):', (h0/1048576).toFixed(0), (heap()/1048576).toFixed(0));
  if (heap() > h0) throw new Error('WASM heap grew: probable Mat leak');

  // detectQuad returns a score and the strategy that won
  const dq = CVOps.detectQuad(cv, buf, W, H);
  console.log('detectQuad score', dq && dq.score, 'method', dq && dq.method);
  if (!dq || dq.score < 0.5) throw new Error('detectQuad: weak result on a clean synthetic page');

  // corner order must never cross, also for a page turned by ~45° (the old x+y / y−x sort failed here)
  const diamond = [{ x: 300, y: 40 }, { x: 560, y: 220 }, { x: 310, y: 420 }, { x: 40, y: 230 }];
  const ord = CVOps.orderPoints(diamond.slice().reverse());
  const cross = (a, b, c, d) => { const o = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)); return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b); };
  if (new Set(ord).size !== 4 || cross(ord[0], ord[1], ord[2], ord[3]) || cross(ord[1], ord[2], ord[3], ord[0])) throw new Error('orderPoints: crossed outline');
  console.log('orderPoints 45°:', ord.map(p => p.x + ',' + p.y).join(' '));

  // detection leak check: repeated detectQuad must not grow the WASM heap
  for (let i = 0; i < 3; i++) CVOps.detectQuad(cv, buf, W, H);
  const hd0 = heap();
  for (let i = 0; i < 25; i++) CVOps.detectQuad(cv, buf, W, H);
  console.log('heap before/after 25 detections (MB):', (hd0/1048576).toFixed(0), (heap()/1048576).toFixed(0));
  if (heap() > hd0) throw new Error('WASM heap grew in detectQuad: probable Mat leak');

  // blank image => should not crash, expect null
  const blank = new Uint8ClampedArray(W*H*4).fill(128);
  console.log('blank ->', CVOps.detectCorners(cv, blank, W, H));
  if (CVOps.detectCorners(cv, blank, W, H) !== null) throw new Error('blank image should give null');
  console.log('OK');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
