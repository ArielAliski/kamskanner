# Scanner: Developer Documentation

A personal document scanner that runs as an installable web app (PWA) on an iPhone. Photograph a page, flatten and clean it up, collect pages into a scan, and export a PDF. Everything stays on the device. There is no backend, no account and no build step.

> **Status:** Phases 1 and 2 are done (capture, crop, filters, multi-page, PDF export, local library). OCR, the searchable PDF text layer, folders and smart naming are planned (see [Roadmap](#9-roadmap)).

---

## 1. Context and constraints

| Item | Value |
|---|---|
| Owner / user | Ariel, single user, personal use only |
| Dev machine | Windows PC (no Mac) |
| Target device | iPhone only (Safari, installed to Home Screen) |
| Why a PWA | No Mac means no Xcode. A PWA needs no Apple Developer account, and installs never expire. |
| Hosting | GitHub Pages (static files, HTTPS, required for camera access) |
| Languages needed for OCR | Indonesian and English |
| Scope | Not published or distributed |

Decisions that should not be changed lightly:
- **No framework, no bundler.** Plain HTML/CSS/JS served as-is, so any file can be edited and pushed directly.
- **Local-first.** No scan data is ever sent anywhere. Do not add analytics, remote OCR or cloud storage without an explicit decision.
- **Libraries are vendored** in `lib/` (not loaded from a CDN), so the app works offline.
- **Relative URLs everywhere**, because GitHub Pages serves the app under `/<repo-name>/`, not `/`.

---

## 2. File map

```
/
├── index.html              All screens (markup only) + script tags
├── style.css               All styling (mobile-first, iPhone safe areas)
├── app.js                  All app logic (UI, camera, storage, PDF)
├── cvops.js                Image operations on OpenCV.js (detect, warp, filters)
├── sw.js                   Service worker (offline cache)
├── manifest.webmanifest    PWA install metadata
├── icons/                  icon-180.png (Apple), icon-192.png, icon-512.png
├── lib/
│   ├── opencv.js           OpenCV.js 5.0.0 (npm: @techstark/opencv-js), ~13 MB, WASM embedded
│   └── jspdf.umd.min.js    jsPDF 4.2.1 (npm: jspdf)
├── tests/
│   └── test_ops.js         Node test for cvops.js (see Testing)
├── DOCUMENTATION.md        This file
└── CLAUDE.md               Short pointer for Claude Code
```

Script load order in `index.html` matters: `lib/jspdf.umd.min.js` → `cvops.js` → `app.js`. OpenCV is **not** in a script tag; `app.js` loads it lazily (see [OpenCV loading](#51-opencv-loading)).

---

## 3. Running, testing and deploying

### Deploy (production)
1. Push all files to a GitHub repo.
2. Settings → Pages → Deploy from branch `main` (root).
3. App URL: `https://<user>.github.io/<repo>/`.
4. On iPhone, open the URL in **Safari** → Share → **Add to Home Screen** → launch from the icon.

### Releasing an update (important)
The service worker caches files **cache-first**, so changed files will not show up on the phone until the cache name changes.

1. Edit files.
2. In `sw.js`, bump `const CACHE = 'scanner-v1'` to `scanner-v2`, and so on.
3. If you add a file the app needs offline, add it to `SHELL` (or `BIG`) in `sw.js`.
4. Commit and push. Wait for the Pages deploy (about 1 minute).
5. On the phone, open the app, close it fully (swipe away) and open it again. The new worker installs and takes over; one more reload may be needed.

If "my change doesn't show up", the cause is almost always step 2.

### Local development (on Windows)
```bash
npx serve .          # or: python -m http.server 8000
```
`http://localhost` counts as a secure context, so the camera works in a desktop browser for quick checks. The iPhone needs the real HTTPS URL (GitHub Pages) to test properly. The service worker also caches on localhost, so bump `CACHE` or use DevTools → Application → "Update on reload" while developing.

### Testing
`tests/test_ops.js` exercises `cvops.js` in Node using a synthetic skewed page (detect corners, warp, all filters, blank image returns null):
```bash
npm i -D @techstark/opencv-js
node tests/test_ops.js
```
Expected: corner error under about 3 px, all filters print a size, blank image gives `null`, and `OK` at the end. There are no automated UI tests; UI changes must be checked on a real iPhone.

---

## 4. Architecture overview

```
┌────────────┐   ┌────────────┐   ┌────────────┐   ┌────────────┐
│  Library   │──▶│   Camera   │──▶│    Edit    │──▶│   Pages    │
│ (list docs)│   │ (live/shot)│   │ crop→filter│   │ grid/export│
└────────────┘   └────────────┘   └────────────┘   └────────────┘
      ▲                                  │               │
      └──────────────────────────────────┴───────────────┘
                 IndexedDB (docs + data stores)
```

- **Single page, four "views"** (`<section class="view">`), shown/hidden by `show(name)`: `library`, `camera`, `edit`, `pages`. There is no router and no URL state.
- **One global state object `S`** in `app.js`.
- **All pixel work** is done with `<canvas>` (display, scaling, rotation, encoding) and **OpenCV.js** (edge detection, perspective warp, filters). `cvops.js` has no DOM access: it takes and returns RGBA byte arrays.
- **Autosave:** a scan is written to IndexedDB every time a page is added, edited, moved, rotated or deleted, or the name changes. There is no Save button.

### 4.1 State object `S` (app.js)

| Field | Meaning |
|---|---|
| `S.doc` | Current scan in memory: `{id, name, created, updated, pages[]}`. `null` until the first page is saved. |
| `S.origin` | Where to go after an edit finishes or is cancelled: `'camera'` (back to the camera), `'import'` or `'pages'`. |
| `S.queue` | Imported `File`s still waiting to be edited, one after another. |
| `S.edit` | Current edit session (see below), or `null`. |
| `S.stream` / `S.meter` | Live camera `MediaStream` and the light-meter interval timer. |
| `S.cv` / `S.cvPromise` | The loaded OpenCV object and the (memoised) loading promise. |
| `S.pdf` | The last generated PDF `{blob, name}`, used by the Share button. |

`S.edit` shape: `{srcBlob, srcCanvas, corners, filter, rot, pageIndex, pageId, mode ('crop'|'filter'), warped, cache, view}`
- `srcCanvas`: the source photo (≤ 2800 px) drawn on a canvas.
- `corners`: 4 normalised `[x,y]` points (0 to 1), ordered TL, TR, BR, BL.
- `warped`: the flattened page canvas (after crop, with rotation applied).
- `cache`: filter name → filtered canvas (avoids recomputing when switching looks).
- `pageIndex`: `null` for a new page, or the index of the page being re-edited.

---

## 5. Core flows

### New scan
1. Library → **＋ Scan** → `openCamera()` (this is the only place camera permission is requested).
2. **Shutter** → frame drawn to canvas (≤ 2800 px) → JPEG blob → `startEdit(blob)`.
3. **Edit, crop mode:** `autoDetect()` runs on a 600 px downscaled copy. The user can drag the corners, tap **Auto-detect** or **Full image**. **Next ›** runs `toFilter()`.
4. **Edit, filter mode:** `toFilter()` warps the page to a flat rectangle (≤ 2400 px), then the user picks Original, Natural, Gray or B&W, and can rotate with ⟳. **Save page** runs `finishEdit()`.
5. `finishEdit()` encodes the result as JPEG (quality 0.88), builds the page object, pushes it to `S.doc` (creating the doc if needed), and calls `persist()`.
6. `afterEdit()` routes by `S.origin`: next queued import, or back to the camera, or the pages view.
7. **Done** on the camera → pages view (or library if no page was saved).

### Import
**Import** on the camera picks photos from the library (multiple allowed). `S.origin='import'`, files go through `fileToSrcBlob()` (downscale to ≤ 2800 px and apply EXIF rotation), then the same edit flow, one at a time.

### Re-edit an existing page
Pages view → ✎ → `startEdit(page.src, {pageIndex, corners, filter, rot, pageId})`. It starts from the **original photo** (`page.src`) with the saved corners, so crop adjustments are lossless.

### Export PDF
Pages view → **PDF** → sheet with page size (A4 / Letter / Fit to scan) and quality (High / Medium / Small) → **Create PDF** → **Share / Save**.
The PDF is built first and shared in a **second tap** on purpose: iOS requires `navigator.share()` to run right after a user tap, and PDF generation can take longer than iOS allows. Do not merge these into one step.

---

## 6. Data model (IndexedDB)

Database `scanner`, version 1, two object stores (both `keyPath: 'id'`):

**`docs`** holds metadata only (fast to list):
```js
{ id, name, created, updated, count, thumb }   // thumb = data URL of page 1 (about 260 px JPEG)
```

**`data`** holds the heavy content, one record per scan:
```js
{ id, pages: [ Page, ... ] }
```

**Page:**
```js
{
  id,            // unique string
  src,           // Blob: original photo, JPEG, <= 2800 px (kept for lossless re-editing)
  corners,       // [[x,y] x4], normalised 0..1, TL,TR,BR,BL
  filter,        // 'original' | 'natural' | 'gray' | 'bw'
  rot,           // 0 | 90 | 180 | 270 (rotation already baked into `out`)
  out,           // Blob: final processed page, JPEG q0.88 (what the PDF is built from)
  w, h,          // pixel size of `out`
  thumb          // data URL, about 260 px JPEG (used in the grid)
}
```

Notes:
- Both `src` and `out` are stored, so each page costs roughly 1 to 2 MB. This is deliberate (non-destructive editing).
- Rotation from the grid (⟳) rotates `out` directly and increments `page.rot`. When re-editing, `rot` is re-applied to the freshly warped page, so rotation survives edits.
- The in-memory `S.doc` has the same shape as the saved data, plus the metadata fields.
- After the first successful save the app calls `navigator.storage.persist()` to reduce the chance iOS evicts the data.
- **Schema changes:** bump the version in `indexedDB.open('scanner', N)` and handle it in `onupgradeneeded`. Adding fields to docs or pages does not need a version bump, but code must tolerate old records missing the field (for example, `p.rot || 0`).

---

## 7. Module reference

### 7.1 `cvops.js`: `window.CVOps` (also `module.exports` for Node)

All functions take OpenCV (`cv`) first, then RGBA bytes (`Uint8ClampedArray`), width, height. They return `{data, width, height}` and free every `cv.Mat` they create. **Any new function here must `delete()` its Mats**, otherwise WASM memory leaks.

| Function | Behaviour |
|---|---|
| `detectCorners(cv, rgba, w, h)` | Grayscale → blur → Canny → dilate → `findContours`. Picks the largest convex 4-point contour covering 15% to 98% of the image. Fallback: `minAreaRect` of the biggest contour (over 20%). Returns 4 normalised corners (TL, TR, BR, BL) or `null`. Intended for a downscaled image (about 600 px). |
| `warp(cv, rgba, w, h, corners, maxDim)` | Perspective-transforms the quad to a rectangle. Output size comes from the longest opposite edges, capped so the longest side ≤ `maxDim` (never upscales). |
| `filter(cv, rgba, w, h, name)` | `natural`: `convertScaleAbs(1.15, 6)`. `gray`: grayscale + min/max normalise. `bw`: grayscale → 3×3 blur → adaptive Gaussian threshold (block size ≈ min(w,h)/30, forced odd and ≥ 15; C = 12). Any other name returns a copy. |
| `orderPoints(pts)` | Sorts 4 `{x,y}` points into TL, TR, BR, BL. |

### 7.2 `app.js`: main functions

| Area | Functions |
|---|---|
| Helpers | `$`, `sleep`, `uid`, `getSet/setSet` (localStorage prefs, prefix `scn_`), `toast`, `busy`, `fmtDate`, `fmtSize`, `safeFile`, `defaultName` |
| Images | `blobToImage`, `drawScaled` (scale to a max dimension), `canvasToBlob`, `thumbOf`, `rotateCanvas` (90° clockwise), `fileToSrcBlob` |
| Storage | `DB.listDocs / getData / save / remove`, `persist()` (updates metadata and saves the doc) |
| OpenCV | `loadCV()`: lazy, memoised, retried on failure |
| Views | `show(name)` (also stops the camera unless going to camera or edit), `openLibrary`, `openDoc`, `openCamera`, `openPages` |
| Camera | `openCamera`, `stopCamera`, `camError`, `startLightMeter`, `shutter`, `startFromFile` |
| Edit | `startEdit`, `setEditMode`, `autoDetect`, `layoutCrop`, `drawCrop`, `cornerPx`, drag handler (IIFE `wireCropDrag`), `toFilter`, `applyFilter`, `fitPreview`, `finishEdit`, `afterEdit` |
| Pages | `renderGrid`, `pageAction(i, action)` (left, right, rot, edit, del, view), `viewPage` |
| Export | `openSheet/closeSheet`, `openExport`, `makePdf`, `sharePdf` |

### 7.3 Settings in `localStorage`
`scn_filter` (last filter used, default `natural`), `scn_pdfsize` (`a4`|`letter`|`fit`), `scn_pdfqual` (`high`|`med`|`low`), `scn_tipDismissed`. These are only conveniences; losing them is harmless.

### 7.4 PDF export details (`makePdf`)
- Each page is decoded from `page.out`, downscaled and re-encoded with `toDataURL('image/jpeg', q)`:
  High = 2400 px at q 0.85, Medium = 1700 px at 0.70, Small = 1200 px at 0.55.
- Page size in points: A4 595.28×841.89, Letter 612×792. Landscape pages are detected per image (width > height) and the page is rotated to match. "Fit to scan" makes each PDF page match the image proportions (longest side 842 pt).
- The image is centred and scaled to fit without distortion. jsPDF is created with `compress: true`.
- Output goes through `navigator.share({files})`; if file sharing isn't supported it falls back to a download link.

### 7.5 Service worker (`sw.js`)
- Install: precaches `SHELL` (must succeed) and `BIG` (OpenCV, best effort).
- Fetch: same-origin GET only, **cache-first**, with the network as fallback (and new files are cached on first fetch). Offline navigation falls back to `index.html`.
- Activate: deletes old caches and claims clients.

### 7.6 OpenCV loading
`loadCV()` injects `<script src="lib/opencv.js">`. The 5.0 build exposes `window.cv` as a Promise (older builds expose an object with `onRuntimeInitialized`); both are handled, per the library README. The result is stored in `S.cv` (not resolved through a promise, because the cv object is thenable-like). It is warmed up when the camera opens and is first needed for auto-detect.

---

## 8. iOS / PWA gotchas (read before debugging)

1. **Safari tab and the installed Home Screen app have separate storage.** Scans made in a Safari tab will **not** appear in the installed app. Always use the Home Screen icon. Deleting the app also deletes its scans.
2. **iOS may evict storage** for sites that aren't used for a while. Installing to the Home Screen and `storage.persist()` greatly reduce this, but it is not a guarantee. A backup/export feature is on the roadmap.
3. **Camera permission** may be requested again each launch of the installed app. The stream is kept alive while moving between camera and edit screens to avoid extra prompts, and is stopped when leaving to the pages or library views.
4. **`navigator.share` needs a fresh user tap**, hence the two-step PDF export.
5. **Canvas size limits** (about 16.7 megapixels on iOS Safari): photos are downscaled to ≤ 2800 px before drawing, and warps are capped at 2400 px. Don't raise these casually.
6. **Downloads in standalone mode** can navigate away from the app with no way back. This is why sharing is preferred and the download link is only a fallback.
7. **`getUserMedia` needs HTTPS** (or localhost).
8. **Service worker caching** (see Releasing an update). Forgetting to bump `CACHE` is the number one "my fix didn't deploy" cause.
9. The code uses optional catch binding (`catch { }`), which iOS Safari supports. Check iOS support before using very new JS APIs.

---

## 9. Roadmap

Planned order (from the original feature list):

### Phase 3: OCR (Indonesian + English)
- Use **Tesseract.js** (vendor it in `lib/ocr/`: worker script, core WASM, and `eng` + `ind` traineddata, preferably the "fast" models) so it works offline. Set `workerPath`, `corePath` and `langPath` explicitly to local files, and add them to `sw.js`.
- Run OCR on `page.out` (downscale to about 2000 px for speed), language `ind+eng`. Show progress in the busy overlay; run per page, on demand ("Run OCR" in the pages view or the export sheet), not automatically during capture.
- Store results on the page: `page.ocr = { text, words: [{text, bbox:{x0,y0,x1,y1}}], lang }`, and clear/redo it when the page is re-edited or rotated (the coordinates change).
- **Text view:** a sheet showing the text in a selectable `<textarea>` with a Copy button. Note `body` has `user-select: none`; the textarea needs `user-select: text` (the `.docname` input already does this).
- **Searchable PDF:** in `makePdf`, after `addImage`, place each word as invisible text. jsPDF supports `renderingMode: 'invisible'` in `pdf.text(word, x, y, { renderingMode: 'invisible' })`. Convert word boxes from image pixels to PDF points using the same scale as the image (`sc`) plus the centring offset, and set font size from the box height. Verify by opening the PDF and selecting or searching text. Non-Latin text isn't needed here (Indonesian and English are Latin script, so jsPDF's standard fonts are fine).

### Phase 4: organisation and naming
- **Smart name:** after OCR, offer the first meaningful line as the name (fallback stays `Scan YYYY-MM-DD HH.mm`).
- **Folders:** add `folder` (string or id) to the `docs` metadata (no DB version bump needed if kept as a plain field), group the library by folder, and add move/rename/create actions. If folders need their own properties, add a `folders` store and bump the DB version.
- **Search** across OCR text (a simple in-memory filter over `docs` plus OCR text is fine at personal scale).

### Later ideas
- Live edge-outline overlay on the camera (run `detectCorners` on a small frame about 5 times per second and draw a polygon). Watch the performance on the iPhone.
- Backup/restore: export all scans as a zip or JSON, and import it back (protects against iOS eviction).
- Better "Natural" filter with real shadow removal (background normalisation).
- Torch toggle, burst/auto-capture when the page is stable, page-by-page PDF re-order drag and drop.
- Multi-select export of several scans into one PDF.

---

## 10. Conventions for changing the code

- Keep it dependency-light and static. If you add a library, vendor it into `lib/` and add it to `sw.js`.
- Keep `cvops.js` DOM-free and covered by `tests/test_ops.js` (add a test when you add an operation).
- After any change to `src` or `out` handling, re-test: new scan, re-edit a page, rotate, reorder, export, reopen the saved scan.
- User-visible text uses `textContent` (not `innerHTML`) when it includes user data such as scan names. Only static markup and data-URL thumbnails go through `innerHTML`.
- Use `busy(true, 'message')` / `busy(false)` around anything longer than about 300 ms, with `await sleep(20..30)` before heavy synchronous work so the spinner can paint.
- Always `try/finally` around `busy(true)` so a failure can't leave the overlay stuck.

## 11. Known limitations (current)

- No OCR or text layer yet (Phase 3).
- No folders, and the library is a flat list sorted by last change (Phase 4).
- Edge detection is run after the shot, not live. It works best with a page on a contrasting surface; otherwise drag the corners.
- The "Natural" filter is a simple contrast lift, not shadow removal.
- No in-app PDF preview; use the pages grid (tap a page to view it full size). iOS can't reliably embed multi-page PDFs in a page.
- Re-edit always restarts from the original photo (`page.src`) using the saved `corners`, `filter` and `rot`, then regenerates `out`.
- Not tested on devices other than the owner's iPhone. First real-device run may reveal small UI or camera bugs.
