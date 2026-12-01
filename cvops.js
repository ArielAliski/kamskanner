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

  // Order 4 points as top-left, top-right, bottom-right, bottom-left. Sorting by angle around the centre always
  // gives a non-crossing outline; the old x+y / y−x sort could pick the same corner twice for a page tilted near 45°.
  function orderPoints(p) {
    const cx = p.reduce((s, q) => s + q.x, 0) / p.length, cy = p.reduce((s, q) => s + q.y, 0) / p.length;
    const ring = p.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx)); // clockwise on screen
    let start = 0;
    ring.forEach((q, i) => { if (q.x + q.y < ring[start].x + ring[start].y) start = i; });
    return [0, 1, 2, 3].map(k => ring[(start + k) % 4]);
  }

  /* ---------- page detection ----------
     detectQuad runs several strategies, turns every plausible contour into 4-corner candidates and keeps the one
     with the best score. Strategies: Canny with thresholds from the image median plus two fixed pairs (one low,
     for white paper on a light desk), Otsu threshold (bright paper), and a "paper colour" mask (bright, low
     saturation). Score: how much of each side lies on a real edge, brightness contrast across the sides,
     how well the quad fits its contour, size, and penalties for odd angles or hugging the photo border.
     Tuned with tests/edge_bench.js. Every Mat is deleted (WASM memory). */

  function otsuLevel(u8) {
    const hist = new Float64Array(256);
    for (let i = 0; i < u8.length; i++) hist[u8[i]]++;
    const total = u8.length;
    let sum = 0; for (let v = 0; v < 256; v++) sum += v * hist[v];
    let sumB = 0, wB = 0, best = 0, level = 128;
    for (let v = 0; v < 256; v++) {
      wB += hist[v]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += v * hist[v];
      const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; level = v; }
    }
    return level;
  }

  // Is point p inside convex quad q (with a tolerance of `tol` pixels)?
  function insideQuad(p, q, tol) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], len = dist(a, b) || 1;
      const c = ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / len; // signed distance
      if (Math.abs(c) <= tol) continue;
      const s = Math.sign(c);
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }

  const shoelace = q => Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % 4]; return s + p.x * n.y - n.x * p.y; }, 0)) / 2;

  function scoreQuad(q, ctx) {
    const { w, h, mag, gray } = ctx;
    const area = shoelace(q), frac = area / (w * h);
    if (frac < 0.03 || frac > 0.985) return null;
    // interior angles and side lengths
    const sides = [], mins = Math.min(w, h);
    for (let i = 0; i < 4; i++) {
      const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
      const v1 = { x: a.x - b.x, y: a.y - b.y }, v2 = { x: c.x - b.x, y: c.y - b.y };
      const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
      const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
      if (ang < 45 || ang > 135) return null;
      sides.push(dist(b, c));
    }
    if (Math.min(...sides) < mins * 0.08) return null;
    const ratio = Math.max(sides[0] + sides[2], sides[1] + sides[3]) / Math.min(sides[0] + sides[2], sides[1] + sides[3]);
    if (ratio > 5) return null;
    // centre of the quad, to know which side of each edge is "inside"
    const cx = q.reduce((s, p) => s + p.x, 0) / 4, cy = q.reduce((s, p) => s + p.y, 0) / 4;
    const px = (x, y) => { const xi = Math.round(x), yi = Math.round(y); return xi >= 0 && yi >= 0 && xi < w && yi < h ? yi * w + xi : -1; };
    let supSum = 0, supMin = 1, conSum = 0, extSum = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], len = dist(a, b) || 1;
      // Does the edge keep going past the corners? A paper edge stops there; tile grout, table edges and
      // other long lines don't.
      let ext = 0, extN = 0;
      for (const t of [-0.22, -0.16, -0.1, 1.1, 1.16, 1.22]) {
        const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        extN++;
        let m = 0;
        for (let d = -2; d <= 2; d++) { const j = px(x - (b.y - a.y) / len * d, y + (b.x - a.x) / len * d); if (j >= 0 && mag[j] > m) m = mag[j]; }
        if (m >= ctx.edgeT) ext++;
      }
      extSum += extN ? ext / extN : 0;
      let nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;            // unit normal
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny; } // point inwards
      const N = 36, off = Math.max(3, mins * 0.018);
      let strong = 0, inSum = 0, outSum = 0, cnt = 0;
      for (let k = 0; k < N; k++) {
        const t = 0.08 + 0.84 * k / (N - 1), x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
        let m = 0;
        for (let d = -2; d <= 2; d++) { const j = px(x + nx * d, y + ny * d); if (j >= 0 && mag[j] > m) m = mag[j]; }
        if (m >= ctx.edgeT) strong++;
        const ji = px(x + nx * off, y + ny * off), jo = px(x - nx * off, y - ny * off);
        if (ji >= 0 && jo >= 0) { inSum += gray[ji]; outSum += gray[jo]; cnt++; }
      }
      const s = strong / N; supSum += s; supMin = Math.min(supMin, s);
      conSum += cnt ? Math.abs(inSum - outSum) / cnt : 0;
    }
    const support = 0.5 * supSum / 4 + 0.5 * supMin;
    const contrast = Math.min(1, conSum / 4 / 60);
    const fit = ctx.contourArea ? Math.min(ctx.contourArea / area, area / ctx.contourArea) : 0.8;
    const sizeTerm = Math.sqrt(Math.min(1, frac / 0.25));
    const edgeTouch = q.filter(p => p.x < 3 || p.y < 3 || p.x > w - 4 || p.y > h - 4).length;
    let score = 0.42 * support + 0.23 * contrast + 0.15 * fit + 0.2 * sizeTerm - 0.25 * (extSum / 4);
    if (edgeTouch >= 2) score -= 0.25; // the photo frame itself, or a page cut off by it
    if (ratio > 3.5) score -= 0.05;
    return score;
  }

  // How well a side a→b lies on a real edge that stops at its ends (0..1, higher is better).
  function sideFit(a, b, ctx) {
    const { w, h, mag, edgeT } = ctx, len = dist(a, b) || 1;
    const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    const strongAt = (x, y) => {
      for (let d = -1; d <= 1; d++) {
        const xi = Math.round(x + nx * d), yi = Math.round(y + ny * d);
        if (xi >= 0 && yi >= 0 && xi < w && yi < h && mag[yi * w + xi] >= edgeT) return 1;
      }
      return 0;
    };
    let on = 0, ext = 0;
    const N = 30;
    for (let k = 0; k < N; k++) { const t = 0.04 + 0.92 * k / (N - 1); on += strongAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t); }
    for (const t of [-0.12, -0.07, 1.07, 1.12]) ext += strongAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
    return on / N - 0.15 * ext / 4;
  }

  /* Nudge each corner (hill climbing, coarse to fine) so both of its sides sit on edges. Fixes corners pulled off
     by a shadow, a touching line or the dilation used to close the outline. */
  function refineQuad(q, ctx) {
    q = q.map(p => ({ x: p.x, y: p.y }));
    const lim = Math.min(ctx.w, ctx.h) * 0.06;
    const start = q.map(p => ({ x: p.x, y: p.y }));
    const cornerFit = i => sideFit(q[(i + 3) % 4], q[i], ctx) + sideFit(q[i], q[(i + 1) % 4], ctx);
    for (const step of [6, 3, 1.5]) {
      for (let round = 0; round < 4; round++) {
        let moved = false;
        for (let i = 0; i < 4; i++) {
          let bestFit = cornerFit(i), bx = q[i].x, by = q[i].y;
          const ox = q[i].x, oy = q[i].y;
          for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step], [step, step], [-step, -step], [step, -step], [-step, step]]) {
            const nx = ox + dx, ny = oy + dy;
            if (Math.hypot(nx - start[i].x, ny - start[i].y) > lim) continue;
            q[i].x = nx; q[i].y = ny;
            const f = cornerFit(i);
            if (f > bestFit + 1e-6) { bestFit = f; bx = nx; by = ny; }
          }
          q[i].x = bx; q[i].y = by;
          if (bx !== ox || by !== oy) moved = true;
        }
        if (!moved) break;
      }
    }
    return q;
  }

  function detectQuad(cv, rgba, w, h, debug) {
    const src = matFromRGBA(cv, rgba, w, h);
    const gray = new cv.Mat(), blur = new cv.Mat(), work = new cv.Mat(), gx = new cv.Mat(), gy = new cv.Mat();
    const hier = new cv.Mat(), rgb = new cv.Mat(), hsv = new cv.Mat();
    const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    const k7 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
    const mats = [src, gray, blur, work, gx, gy, hier, rgb, hsv, k3, k7];
    try {
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
      // gradient magnitude, for edge support
      cv.Sobel(blur, gx, cv.CV_16S, 1, 0, 3); cv.Sobel(blur, gy, cv.CV_16S, 0, 1, 3);
      const dx = gx.data16S, dy = gy.data16S, n = w * h, mag = new Uint8Array(n);
      for (let i = 0; i < n; i++) mag[i] = Math.min(255, (Math.abs(dx[i]) + Math.abs(dy[i])) >> 2);
      const ctx = { w, h, mag, gray: new Uint8Array(blur.data), edgeT: 24, contourArea: 0 };

      const cands = [];
      const fromContours = (bin, mode, method) => {
        const contours = new cv.MatVector();
        try {
          cv.findContours(bin, contours, hier, mode, cv.CHAIN_APPROX_SIMPLE);
          for (let i = 0; i < contours.size(); i++) {
            const cnt = contours.get(i);
            const hull = new cv.Mat(), approx = new cv.Mat();
            try {
              const area = cv.contourArea(cnt);
              if (area < w * h * 0.03 || area > w * h * 0.99) continue;
              cv.convexHull(cnt, hull, false, true);
              const hullArea = cv.contourArea(hull), peri = cv.arcLength(hull, true);
              let got = false;
              for (const eps of [0.015, 0.03, 0.05, 0.08]) {
                cv.approxPolyDP(hull, approx, eps * peri, true);
                if (approx.rows === 4) {
                  const d = approx.data32S;
                  cands.push({ q: [0, 1, 2, 3].map(k => ({ x: d[k * 2], y: d[k * 2 + 1] })), method, area: hullArea });
                  got = true; break;
                }
              }
              if (!got || hullArea / area > 1.15) { // ragged or curled outline: tightest rotated box as a fallback
                const box = cv.RotatedRect.points(cv.minAreaRect(hull));
                cands.push({ q: box.map(p => ({ x: p.x, y: p.y })), method: method + '-box', area: hullArea, penalty: 0.06 });
              }
            } finally { cnt.delete(); hull.delete(); approx.delete(); }
          }
        } finally { contours.delete(); }
      };

      // 1) Canny at several sensitivities
      const med = percentile(blur.data, 0.5);
      const pairs = [[Math.max(10, 0.66 * med), Math.min(255, Math.max(40, 1.33 * med))], [40, 120], [15, 45]];
      for (const [lo, hi] of pairs) {
        cv.Canny(blur, work, lo, hi);
        cv.dilate(work, work, k3);
        cv.morphologyEx(work, work, cv.MORPH_CLOSE, k7);
        fromContours(work, cv.RETR_LIST, `canny${Math.round(lo)}`);
      }
      // 2) Otsu threshold: bright paper against a darker surface
      cv.threshold(blur, work, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      cv.morphologyEx(work, work, cv.MORPH_OPEN, k7);
      cv.morphologyEx(work, work, cv.MORPH_CLOSE, k7);
      fromContours(work, cv.RETR_EXTERNAL, 'otsu');
      // 3) paper colour: bright and grey/white (low saturation), so coloured or textured surfaces drop out
      cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
      cv.GaussianBlur(rgb, rgb, new cv.Size(5, 5), 0);
      cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      const hd = hsv.data, V = new Uint8Array(n);
      for (let i = 0; i < n; i++) V[i] = hd[i * 3 + 2];
      const vT = Math.max(90, otsuLevel(V));
      const wd = work.data;
      for (let i = 0; i < n; i++) wd[i] = hd[i * 3 + 2] > vT && hd[i * 3 + 1] < 70 ? 255 : 0;
      cv.morphologyEx(work, work, cv.MORPH_OPEN, k7);
      cv.morphologyEx(work, work, cv.MORPH_CLOSE, k7);
      fromContours(work, cv.RETR_EXTERNAL, 'paper');

      const scored = [];
      for (const c of cands) {
        ctx.contourArea = c.area;
        const s = scoreQuad(c.q, ctx);
        if (s != null) scored.push({ q: c.q, score: s - (c.penalty || 0), method: c.method, area: shoelace(c.q), carea: c.area });
      }
      // Refine the most promising candidates (distinct ones only) and score the refined versions too.
      scored.sort((a, b) => b.score - a.score);
      const tops = [];
      for (const c of scored) {
        if (tops.length >= 5) break;
        if (tops.some(t => t.q.every((p, i) => Math.hypot(p.x - c.q[i].x, p.y - c.q[i].y) < 4))) continue;
        tops.push(c);
      }
      for (const c of tops) {
        const rq = refineQuad(c.q, ctx);
        ctx.contourArea = c.carea;
        const s = scoreQuad(rq, ctx);
        if (s != null) scored.push({ q: rq, score: s - (c.method.endsWith('-box') ? 0.03 : 0), method: c.method + '+r', area: shoelace(rq), carea: c.carea });
      }
      let best = null;
      for (const c of scored) if (!best || c.score > best.score) best = c;
      if (debug) debug.push(...scored);
      // A text block or ruled box inside the page can outscore a faint paper edge on a light desk. When a quad
      // that encloses the winner scores almost as well, the enclosing one is the page.
      if (best) {
        let outer = best;
        for (const c of scored) {
          if (c.area > outer.area * 1.15 && c.score >= best.score - 0.12 && best.q.every(p => insideQuad(p, c.q, 4))) outer = c;
        }
        best = outer;
      }
      if (!best || best.score < 0.3) return null;
      return {
        corners: orderPoints(best.q).map(p => [Math.min(1, Math.max(0, p.x / w)), Math.min(1, Math.max(0, p.y / h))]),
        score: Math.round(best.score * 100) / 100, method: best.method,
      };
    } finally { mats.forEach(m => m.delete()); }
  }

  /* Find the page outline. Returns 4 normalised [x,y] corners (TL,TR,BR,BL) or null. */
  function detectCorners(cv, rgba, w, h) {
    const r = detectQuad(cv, rgba, w, h);
    return r ? r.corners : null;
  }

  /* The original single-strategy detector (v1–v3), kept only so tests/edge_bench.js can compare against it. */
  function detectCornersLegacy(cv, rgba, w, h) {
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

  return { detectQuad, detectCorners, detectCornersLegacy, warp, filter, orderPoints, FILTERS };
});
