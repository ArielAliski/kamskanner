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
  for (const f of ['natural','gray','bw','original']) {
    const r = CVOps.filter(cv, out.data, out.width, out.height, f);
    let sum=0, dark=0; for(let i=0;i<r.data.length;i+=4){sum+=r.data[i]; if(r.data[i]<100)dark++;}
    console.log(f, r.width+'x'+r.height, 'mean', (sum/(r.data.length/4)).toFixed(1), 'dark px', dark, 'alpha', r.data[3]);
  }
  // blank image => should not crash, expect null
  const blank = new Uint8ClampedArray(W*H*4).fill(128);
  console.log('blank ->', CVOps.detectCorners(cv, blank, W, H));
  console.log('OK');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
