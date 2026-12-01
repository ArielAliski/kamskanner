/* Image operations on top of OpenCV.js. Pure functions: RGBA bytes in, RGBA bytes out.
   Kept separate from the UI so they can be tested in Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CVOps = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function matFromRGBA(cv, rgba, w, h) {
    const m = new cv.Mat(h, w, cv.CV_8UC4);
    m.data.set(rgba);
    return m;
  }

  function result(mat) {
    return { data: new Uint8ClampedArray(mat.data), width: mat.cols, height: mat.rows };
  }

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  // Order 4 points as top-left, top-right, bottom-right, bottom-left.
  function orderPoints(p) {
    const bySum = p.slice().sort((a, b) => (a.x + a.y) - (b.x + b.y));
    const byDiff = p.slice().sort((a, b) => (a.y - a.x) - (b.y - b.x));
    return [bySum[0], byDiff[0], bySum[3], byDiff[3]];
  }

  /* Find the page outline. Returns 4 normalised [x,y] corners (TL,TR,BR,BL) or null. */
  function detectCorners(cv, rgba, w, h) {
    const src = matFromRGBA(cv, rgba, w, h);
    const gray = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat();
    const contours = new cv.MatVector(), hier = new cv.Mat();
    let kernel = null;
    try {
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
      cv.Canny(blur, edges, 40, 120);
      kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
      cv.dilate(edges, edges, kernel); // close small gaps in the outline
      cv.findContours(edges, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

      const imgArea = w * h;
      let bestQuad = null, bestQuadArea = 0;
      let bigRect = null, bigArea = 0;

      for (let i = 0; i < contours.size(); i++) {
        const cnt = contours.get(i);
        const area = cv.contourArea(cnt);
        if (area > imgArea * 0.15 && area < imgArea * 0.98) {
          const peri = cv.arcLength(cnt, true);
          const approx = new cv.Mat();
          cv.approxPolyDP(cnt, approx, 0.02 * peri, true);
          if (approx.rows === 4 && cv.isContourConvex(approx) && area > bestQuadArea) {
            bestQuadArea = area;
            const d = approx.data32S;
            bestQuad = [0, 1, 2, 3].map(k => ({ x: d[k * 2], y: d[k * 2 + 1] }));
          }
          approx.delete();
          if (area > bigArea) {
            bigArea = area;
            if (bigRect) bigRect.delete();
            bigRect = cnt.clone();
          }
        }
        cnt.delete();
      }

      let pts = bestQuad;
      if (!pts && bigRect && bigArea > imgArea * 0.2) {
        // No clean 4-corner shape: fall back to the tightest rotated box around the biggest outline.
        const box = cv.RotatedRect.points(cv.minAreaRect(bigRect));
        pts = box.map(p => ({ x: p.x, y: p.y }));
      }
      if (bigRect) bigRect.delete();
      if (!pts) return null;

      return orderPoints(pts).map(p => [
        Math.min(1, Math.max(0, p.x / w)),
        Math.min(1, Math.max(0, p.y / h)),
      ]);
    } finally {
      [src, gray, blur, edges, hier, contours, kernel].forEach(m => { if (m) m.delete(); });
    }
  }

  /* Flatten the page: perspective-warp the quad given by normalised corners into a rectangle. */
  function warp(cv, rgba, w, h, corners, maxDim) {
    const [tl, tr, br, bl] = corners.map(c => ({ x: c[0] * w, y: c[1] * h }));
    let outW = Math.max(dist(tl, tr), dist(bl, br));
    let outH = Math.max(dist(tl, bl), dist(tr, br));
    const s = Math.min(1, (maxDim || 2400) / Math.max(outW, outH, 1));
    outW = Math.max(16, Math.round(outW * s));
    outH = Math.max(16, Math.round(outH * s));

    const src = matFromRGBA(cv, rgba, w, h);
    const dst = new cv.Mat();
    const from = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
    const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW, 0, outW, outH, 0, outH]);
    let M = null;
    try {
      M = cv.getPerspectiveTransform(from, to);
      cv.warpPerspective(src, dst, M, new cv.Size(outW, outH), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      return result(dst);
    } finally {
      [src, dst, from, to, M].forEach(m => { if (m) m.delete(); });
    }
  }

  const odd = n => (n % 2 ? n : n + 1);

  /* Estimate the paper's lighting for one 8-bit channel: shrink, dilate (bright paper grows over dark ink, so
     text disappears), median blur, enlarge. What remains is shadows, gradients and paper tint. */
  function background(cv, ch, bg) {
    const w = ch.cols, h = ch.rows;
    const s = Math.min(1, 500 / Math.max(w, h));
    const small = new cv.Mat();
    const k = odd(Math.max(5, Math.round(Math.max(w, h) * s / 45)));
    const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
    try {
      cv.resize(ch, small, new cv.Size(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))), 0, 0, cv.INTER_AREA);
      cv.dilate(small, small, kernel);
      cv.medianBlur(small, small, odd(k * 2 + 1));
      cv.resize(small, bg, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
    } finally { small.delete(); kernel.delete(); }
  }

  // channel / background * 255: evens out lighting and turns the paper white, ink keeps its relative darkness.
  function flatten(cv, ch, out) {
    const bg = new cv.Mat();
    try { background(cv, ch, bg); cv.divide(ch, bg, out, 255); } finally { bg.delete(); }
  }

  // Map [lo, hi] to [0, 255] with a gamma (<1 darkens mid-tones, i.e. bolder ink). Works in place on 8-bit data.
  function levels(u8, lo, hi, gamma, stride) {
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      const t = Math.min(1, Math.max(0, (v - lo) / Math.max(1, hi - lo)));
      lut[v] = Math.round(255 * Math.pow(t, 1 / gamma));
    }
    if (stride === 4) { // RGBA: leave alpha alone
      for (let i = 0; i < u8.length; i += 4) { u8[i] = lut[u8[i]]; u8[i + 1] = lut[u8[i + 1]]; u8[i + 2] = lut[u8[i + 2]]; }
    } else for (let i = 0; i < u8.length; i++) u8[i] = lut[u8[i]];
  }

  // Value below which `p` (0..1) of the pixels of an 8-bit single-channel image fall.
  function percentile(u8, p) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < u8.length; i++) hist[u8[i]]++;
    let acc = 0; const target = u8.length * p;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v; }
    return 255;
  }

  // Shadow-free colour page (RGBA out). Shared by 'noshadow' and 'vivid'.
  function noShadowColor(cv, src, dst) {
    const ch = new cv.MatVector(), outCh = new cv.MatVector();
    try {
      cv.split(src, ch);
      for (let i = 0; i < 3; i++) {
        const c = ch.get(i), o = new cv.Mat(); // get() returns a new header: must be deleted too
        try { flatten(cv, c, o); outCh.push_back(o); } finally { c.delete(); o.delete(); }
      }
      const a = new cv.Mat(src.rows, src.cols, cv.CV_8UC1, new cv.Scalar(255));
      outCh.push_back(a); a.delete();
      cv.merge(outCh, dst);
    } finally { ch.delete(); outCh.delete(); }
  }

  /* Document looks (anything else returns the input unchanged):
     'natural'  gentle contrast + brightness lift
     'noshadow' colour kept; shadows, uneven light and paper tint removed (white paper)
     'clean'    grayscale "photocopy": no shadows, white paper, dark crisp text
     'vivid'    like noshadow, with stronger colours and contrast (stamps, highlighter, colour forms)
     'gray'     grayscale, min/max stretched
     'bw'       adaptive threshold, pure black and white */
  function filter(cv, rgba, w, h, name) {
    const src = matFromRGBA(cv, rgba, w, h);
    const dst = new cv.Mat();
    const gray = new cv.Mat();
    try {
      if (name === 'noshadow') {
        noShadowColor(cv, src, dst);
        levels(dst.data, 0, 245, 1, 4);       // push near-white paper to pure white
      } else if (name === 'vivid') {
        noShadowColor(cv, src, dst);
        levels(dst.data, 25, 240, 0.85, 4);
        const rgb = new cv.Mat(), hsv = new cv.Mat();
        try {
          cv.cvtColor(dst, rgb, cv.COLOR_RGBA2RGB);
          cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
          const d = hsv.data;
          for (let i = 1; i < d.length; i += 3) d[i] = Math.min(255, d[i] * 1.45);
          cv.cvtColor(hsv, rgb, cv.COLOR_HSV2RGB);
          cv.cvtColor(rgb, dst, cv.COLOR_RGB2RGBA);
        } finally { rgb.delete(); hsv.delete(); }
      } else if (name === 'clean') {
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
        const flat = new cv.Mat();
        try {
          flatten(cv, gray, flat);
          // Ink sits in the darkest few percent; faded thermal print gets pulled down to near black.
          const lo = Math.min(120, percentile(flat.data, 0.005));
          levels(flat.data, lo, 225, 0.75);
          cv.cvtColor(flat, dst, cv.COLOR_GRAY2RGBA);
        } finally { flat.delete(); }
      } else if (name === 'natural') {
        cv.convertScaleAbs(src, dst, 1.15, 6); // gentle contrast + brightness lift
      } else if (name === 'gray') {
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
        cv.normalize(gray, gray, 0, 255, cv.NORM_MINMAX);
        cv.cvtColor(gray, dst, cv.COLOR_GRAY2RGBA);
      } else if (name === 'bw') {
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
        cv.GaussianBlur(gray, gray, new cv.Size(3, 3), 0);
        let block = Math.round(Math.min(w, h) / 30);
        if (block % 2 === 0) block += 1;
        block = Math.max(15, block);
        const bw = new cv.Mat();
        cv.adaptiveThreshold(gray, bw, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, 12);
        cv.cvtColor(bw, dst, cv.COLOR_GRAY2RGBA);
        bw.delete();
      } else {
        src.copyTo(dst);
      }
      return result(dst);
    } finally {
      [src, dst, gray].forEach(m => m.delete());
    }
  }

  const FILTERS = ['original', 'natural', 'noshadow', 'clean', 'vivid', 'gray', 'bw'];

  return { detectCorners, warp, filter, orderPoints, FILTERS };
});
