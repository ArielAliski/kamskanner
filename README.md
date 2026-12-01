# Scanner: Developer Documentation

A personal document scanner that runs as an installable web app (PWA) on an iPhone. Photograph a page, flatten and clean it up, collect pages into a scan, and export a PDF. Everything stays on the device. There is no backend, no account and no build step.

> **Status:** Phases 1 and 2 are done (capture, crop, filters, multi-page, PDF export, local library). v2 work (`INSTRUCTIONS_v2.md`): tasks 1–3 done in release `scanner-v2` (camera preview fix + debug panel, backup/restore + data-loss protection, image export); `scanner-v3` adds the camera light (torch), tap-to-focus and the No Shadow / Clean / Vivid looks. Next: better edge detection, live scanning, rebrand to KamSkanner, then OCR (see [Roadmap](#9-roadmap)).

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
├── app.js                  All app logic (UI, camera, storage, PDF, backup UI)
├── cvops.js                Image operations on OpenCV.js (detect, warp, filters)
├── backup.js               DOM-free: backup format, ZIP writer/reader, backup-nudge rule
├── debug.js                On-screen debug panel (errors + camera status), loaded first
├── sw.js                   Service worker (offline cache)
├── manifest.webmanifest    PWA install metadata
├── icons/                  icon-180.png (Apple), icon-192.png, icon-512.png
├── lib/
│   ├── opencv.js           OpenCV.js 5.0.0 (npm: @techstark/opencv-js), ~13 MB, WASM embedded
│   ├── jspdf.umd.min.js    jsPDF 4.2.1 (npm: jspdf)
│   └── fflate.min.js       fflate 0.8.3 (npm: fflate, umd build); only used to inflate re-compressed backups
├── tests/
│   ├── test_ops.js         Node test for cvops.js (see Testing)
│   ├── test_backup.js      Node test for backup.js (no install needed)
│   └── filter_preview.js   Dev tool: renders every look on a folder of photos into tests/out/ (needs sharp)
├── README.md               This file (developer documentation)
└── CLAUDE.md               Short pointer for Claude Code
```

Script load order in `index.html` matters: `debug.js` → `lib/jspdf.umd.min.js` → `lib/fflate.min.js` → `backup.js` → `cvops.js` → `app.js`. OpenCV is **not** in a script tag; `app.js` loads it lazily (see [OpenCV loading](#51-opencv-loading)).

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
2. In `sw.js`, bump `const CACHE = 'scanner-v3'` to `scanner-v4`, and so on. Also update `APP_VERSION` at the top of `app.js` (it is written into backups and shown in Settings).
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
npm i --no-save @techstark/opencv-js     # node_modules is gitignored
node tests/test_ops.js
```
Expected: corner error under about 3 px, every look prints a size, the shadow test reports white paper on both sides with dark ink, the WASM heap doesn't grow over 105 filter runs (Mat leak check), blank image gives `null`, and `OK` at the end.

To judge looks by eye on real photos: `npm i --no-save sharp`, then `node tests/filter_preview.js examples --shadow` (the optional `--shadow` adds a synthetic shadow and warm tint first). It writes one comparison sheet per photo to `tests/out/` (gitignored). The `examples/` folder holds real scans with personal data and is gitignored too.

`tests/test_backup.js` covers `backup.js` (file names, manifest build/parse and repair, nudge thresholds, CRC32, ZIP write/read including UTF-8 names, deflated ZIPs, truncated/corrupt files, full round trip). It needs nothing installed:
```bash
node tests/test_backup.js
```
There are no automated UI tests; UI changes must be checked on a real iPhone. For quick desktop checks, a canvas `captureStream()` can stand in for the camera by overriding `navigator.mediaDevices.getUserMedia` in the console.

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
| `S.view` | Name of the visible view. |
| `S.camPlay` / `S.camStarting` / `S.camLowRes` | Last `video.play()` result (for the debug panel) / guard against starting the camera twice / full resolution stalled, so 1080p is used this session. |
| `S.sessionAdded` | Pages added since ＋ Scan / ＋ Add page; decides whether **Done** offers a PDF copy. |
| `S.exp` | Export sheet state `{kind:'pdf'/'img', pick:Set, result, sheet}`. |
| `S.sheetSeq` / `S.sheetCancel` | Sheet identity (async work checks `sheetIs(id)` before touching a sheet that may have closed) / cleanup hook run when a sheet closes. |
| `S.working` | A backup or restore is running (they never overlap). |
| `S.persisted` | Result of `navigator.storage.persisted()`. |
| `S.backup` | `{at, scans, pages}` of the last backup that was actually saved. |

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
4. **Edit, filter mode:** `toFilter()` warps the page to a flat rectangle (≤ 2400 px), then the user picks a look (Original, No Shadow, Clean, Vivid, Natural, Gray, B&W; the chip row scrolls sideways), and can rotate with ⟳. The last look used is the default for the next page. **Save page** runs `finishEdit()`.
5. `finishEdit()` encodes the result as JPEG (quality 0.88), builds the page object, pushes it to `S.doc` (creating the doc if needed), and calls `persist()`.
6. `afterEdit()` routes by `S.origin`: next queued import, or back to the camera, or the pages view.
7. **Done** on the camera → pages view (or library if no page was saved). If pages were added in this session and the setting is on, the **"Saved in the app. Save a PDF copy to Files?"** sheet opens. The PDF is built in the background while the sheet is open (last used size/quality); the button stays disabled ("Preparing…") until it is ready, so the tap itself only calls `navigator.share`.

### Import
**Import** on the camera picks photos from the library (multiple allowed). `S.origin='import'`, files go through `fileToSrcBlob()` (downscale to ≤ 2800 px and apply EXIF rotation), then the same edit flow, one at a time.

### Re-edit an existing page
Pages view → ✎ → `startEdit(page.src, {pageIndex, corners, filter, rot, pageId})`. It starts from the **original photo** (`page.src`) with the saved corners, so crop adjustments are lossless.

### Export (PDF or images)
Pages view → **Export** → sheet with **PDF | Images**, then:
- PDF: page size (A4 / Letter / Fit to scan) and quality (High / Medium / Small).
- Images: JPG or PNG; quality for JPG (High = the stored `page.out` bytes untouched, Medium/Small = re-encoded with the PDF presets). PNG is decoded and re-encoded at full size (much larger).
- Pages: all, or **Choose pages…** (thumbnail toggles). Applies to PDF too.

→ **Create** → **Share / Save**. Several images become `<Scan name>.zip` with `page-01.jpg`, … (numbered by their page number in the scan); a single image is shared directly, without a ZIP.
Everything is built first and shared in a **second tap** on purpose: iOS requires `navigator.share()` to run right after a user tap, and building can take longer than iOS allows. Do not merge these into one step. The page viewer (tap a page) also has **Share page**, which shares `page.out` directly (no build step needed).

### Backup
Library → **Backup** (or **Back up now** on the banner) → builds `KamSkanner-backup-YYYY-MM-DD-HHmm.zip` → **Save to Files** (second tap, same iOS rule). Only after the share succeeds is the backup recorded (`lastBackupAt` = the time the build started). ZIP layout:
```
backup.json                         format version, app version, created date, all docs + page metadata + paths
Scans/<Scan name>/page-01.jpg       final images (page.out) in order: readable without the app
_data/<docId>/<pageId>-src.jpg      original photos (page.src), for lossless re-edit after restore
```
`backup.json`: `{format:1, app, appVersion, created, createdISO, counts:{scans,pages}, docs:[{id,name,created,updated, pages:[{id,corners,filter,rot,w,h,out,src}]}]}`. Folder names are made Windows-safe and unique (ignoring case). The original-photo path includes the doc id because page ids are only unique within a doc (a "Keep both" restore duplicates them).
The ZIP is written by `backup.js` itself as *stored* (uncompressed) entries: JPEGs don't compress, and the page Blobs are placed into the output Blob by reference, so the library is never copied into JS memory at once (iOS memory). Each Blob is read once, only to compute its CRC.

### Restore
Library → **Restore** (or the loss screen) → pick the ZIP. `readZip` reads only the central directory; each image is then read with `Blob.slice` and its CRC is checked. Per scan: every page image must exist, decode and pass its CRC, otherwise the whole scan is reported and skipped (never half a doc). A missing original photo only downgrades that page (it re-edits from the final image, with `filter:'original'`, no rotation). If scan ids already exist the user chooses **Skip them** (default) or **Keep both** (new id, name + "(restored)"); nothing is ever overwritten. Progress "Restoring N of M…", then a summary sheet. A quota error stops the restore with a clear message. Deflated ZIPs (e.g. re-zipped on Windows) are inflated with fflate.

### Data-loss protection
- **Verified saves:** `persist()` reads the doc back after every write (`DB.verify`: both records exist, page count matches) and shows an error toast if not; quota errors say "Storage full: back up, then delete old scans." It returns `true/false`.
- **Loss detection:** `scn_hadData` and `scn_docCount` (localStorage) remember that the app held scans. If the DB is empty on startup while both say there were scans, the library shows a red **"Your scans seem to be missing… restore it now"** panel. Deleting scans updates `docCount`, so deleting everything yourself doesn't trigger it ("I deleted them" also dismisses it). Caveat: if iOS wipes localStorage together with IndexedDB, nothing is left to detect with.
- **Backup nudge:** a banner "N scans not backed up" when scans changed since the last backup and (never backed up, or more than `NUDGE_MIN_SCANS` = 3 changed scans, or the last backup is older than `NUDGE_MAX_DAYS` = 7 days). Constants in `backup.js`. The library footer shows "Last backup: <date>".
- `navigator.storage.persist()` is requested at startup (and again when Settings opens). **Settings** shows whether storage is protected, space used, Home Screen app vs Safari tab, last backup, and plain-language advice.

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
  filter,        // 'original' | 'natural' | 'noshadow' | 'clean' | 'vivid' | 'gray' | 'bw' (CVOps.FILTERS; backup.js keeps its own copy)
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
- The app calls `navigator.storage.persist()` at startup to reduce the chance iOS evicts the data.
- App-level values live in a reserved record `{id:'_app', lastBackupAt, lastBackupScans, lastBackupPages}` in the **`data`** store (doc ids are base36 and never start with `_`). This avoided a DB version bump, which would break rolling back to older code (opening a DB with a lower version fails). The same values are mirrored in localStorage (`scn_lastBackupAt`, `scn_lastBackupCounts`); startup uses the newer of the two.
- **Schema changes:** bump the version in `indexedDB.open('scanner', N)` and handle it in `onupgradeneeded`. Adding fields to docs or pages does not need a version bump, but code must tolerate old records missing the field (for example, `p.rot || 0`).

---

## 7. Module reference

### 7.1 `cvops.js`: `window.CVOps` (also `module.exports` for Node)

All functions take OpenCV (`cv`) first, then RGBA bytes (`Uint8ClampedArray`), width, height. They return `{data, width, height}` and free every `cv.Mat` they create. **Any new function here must `delete()` its Mats**, otherwise WASM memory leaks.

| Function | Behaviour |
|---|---|
| `detectCorners(cv, rgba, w, h)` | Grayscale → blur → Canny → dilate → `findContours`. Picks the largest convex 4-point contour covering 15% to 98% of the image. Fallback: `minAreaRect` of the biggest contour (over 20%). Returns 4 normalised corners (TL, TR, BR, BL) or `null`. Intended for a downscaled image (about 600 px). |
| `warp(cv, rgba, w, h, corners, maxDim)` | Perspective-transforms the quad to a rectangle. Output size comes from the longest opposite edges, capped so the longest side ≤ `maxDim` (never upscales). |
| `filter(cv, rgba, w, h, name)` | Shadow removal (`noshadow`, `clean`, `vivid`) is background normalisation: per channel, shrink to ≤ 500 px, dilate with an ellipse of ~1/45 of the size (the paper grows over the ink, so text disappears), median blur, enlarge, then `divide(channel, background, 255)`. `noshadow`: on R, G, B, then levels 0–245 (paper to pure white). `clean`: on gray, then levels from the 0.5th percentile (capped at 120) to 225 with gamma 0.75 (photocopy look, faded thermal print turns dark). `vivid`: `noshadow` + levels 25–240, gamma 0.85, saturation × 1.45. `natural`: `convertScaleAbs(1.15, 6)`. `gray`: grayscale + min/max normalise. `bw`: grayscale → 3×3 blur → adaptive Gaussian threshold (block size ≈ min(w,h)/30, forced odd and ≥ 15; C = 12). Any other name returns a copy. |
| `orderPoints(pts)` | Sorts 4 `{x,y}` points into TL, TR, BR, BL. |

### 7.1b `backup.js`: `window.Backup` (also `module.exports` for Node)
DOM-free; uses only `Blob`, `TextEncoder/Decoder`. Covered by `tests/test_backup.js`.

| Function | Behaviour |
|---|---|
| `planBackup(entries, {now, appVersion})` | `entries = [{meta, pages}]` → `{manifest, files:[{path, doc, page, kind:'out'/'src'}], skipped}`. Pages without `out` are skipped. |
| `parseManifest(obj, hasFile)` | Validates `backup.json`. Throws for an unusable file (not a backup, newer format). Returns `{created, appVersion, docs, problems}`; incomplete scans go to `problems`. Repairs bad corners/filter/rot. |
| `backupNudge(docs, lastBackupAt, now)` | `null` or `{pending, never}` (see Data-loss protection). |
| `createZipWriter()` | `add(path, Uint8Array/string/Blob)`, `finish()` → `Blob`. Stored entries, UTF-8 names. |
| `readZip(blob)` / `entryData(blob, entry)` | Central-directory index (Map name → entry) / one entry's bytes, CRC-checked, inflated if deflated. No ZIP64. |
| `backupFileName`, `safeName`, `pageFileName`, `crc32` | Helpers. |

### 7.1c `debug.js`: `window.DBG`
Always records `error`, `unhandledrejection`, `console.error/warn` (last 150 lines). The panel shows when the URL has `?debug=1`, after tapping the **Scans** title 5 times, or via **Settings → Show debug panel**. The choice is remembered in `scn_debug`, which matters because the installed app can't be opened with a URL parameter. It shows display-mode plus the camera status from `app.js` (`video.readyState`, size, `paused`, `play()` result, `#camError` computed display, track state and `getSettings()`, storage persisted), refreshed every 0.5 s. Taps pass through it; **Copy** puts everything on the clipboard so it can be pasted into a message. `DBG.log()` adds a line.

### 7.2 `app.js`: main functions

| Area | Functions |
|---|---|
| Helpers | `$`, `sleep`, `uid`, `getSet/setSet` (localStorage prefs, prefix `scn_`), `toast`, `busy`, `fmtDate`, `fmtSize`, `safeFile`, `defaultName` |
| Images | `blobToImage`, `drawScaled` (scale to a max dimension), `canvasToBlob`, `thumbOf`, `rotateCanvas` (90° clockwise), `fileToSrcBlob` |
| Storage | `DB.listDocs / countDocs / getData / save / verify / remove / getApp / putApp`, `persist()` (updates metadata, saves, verifies; returns true/false), `noteDocCount`, `requestPersist`, `loadBackupState / saveBackupState` |
| OpenCV | `loadCV()`: lazy, memoised, retried on failure |
| Views | `show(name)` (also stops the camera unless going to camera or edit), `openLibrary` (also banner / loss panel / last backup), `openDoc`, `openCamera`, `openPages` |
| Camera controls | `camTrack`, `camCaps` (`getCapabilities()`), `applyCam(extra, torchOn)` (always sends size + torch + extra, because `applyConstraints` replaces the whole set), `setupCameraControls` (shows 💡 Light only if `torch` is supported, re-applies the saved state), `toggleTorch`, `focusAt`/`onVideoTap` (maps the tap through `object-fit: contain`, ignores the black bars, shows a ring, sends `pointsOfInterest` + `focusMode` single-shot (back to continuous after 4 s) or re-applies continuous) |
| Camera | `openCamera` (guarded) → `startCamera`, `attachVideo` (muted + playsinline, waits for `loadedmetadata`, `play()`, shows "Tap to start camera" if it rejects), `stopCamera`, `camError`, `startLightMeter`, `shutter`, `startFromFile`, `cameraStatus` (debug panel); `visibilitychange` re-attaches or restarts the camera |
| Edit | `startEdit`, `setEditMode`, `autoDetect`, `layoutCrop`, `drawCrop`, `cornerPx`, drag handler (IIFE `wireCropDrag`), `toFilter`, `applyFilter`, `fitPreview`, `finishEdit`, `afterEdit` |
| Pages | `renderGrid`, `pageAction(i, action)` (left, right, rot, edit, del, view), `viewPage` (with Share page) |
| Sheets | `openSheet` (returns an id) / `closeSheet` / `sheetIs(id)`, `askChoice(title, text, buttons)` → Promise of the chosen id or null |
| Sharing | `shareFile(blob, name, type)` (Web Share, download fallback; returns true if done), `downloadBlob` |
| Export | `openExport`, `syncExport`, `resetExport`, `makeExport`, `buildPdf(pages, size, qual, onProgress)`, `pageImage(page, fmt, qual)`, `offerPdfCopy` |
| Backup | `exclusive(fn)`, `makeBackup`, `restoreBackup(file)`, `openSettings` |

### 7.3 Settings in `localStorage`
Preferences (losing them is harmless): `scn_filter` (last filter used, default `natural`), `scn_pdfsize` (`a4`|`letter`|`fit`), `scn_pdfqual` (`high`|`med`|`low`, also used for JPG export), `scn_xkind` (`pdf`|`img`), `scn_imgfmt` (`jpg`|`png`), `scn_offerCopy` (`1` by default: offer a PDF copy after each scan), `scn_tipDismissed`, `scn_debug`, `scn_torch` (`1` = keep the camera light on whenever the camera is open).
Data-safety markers: `scn_hadData`, `scn_docCount` (loss detection), `scn_lastBackupAt`, `scn_lastBackupCounts` (mirror of the `_app` record).

### 7.4 PDF export details (`buildPdf`)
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

0. **Camera preview was black (fixed in v2). Root cause: CSS.** `.camerror { display:flex }` overrode the browser's default `[hidden] { display:none }` (author styles beat the UA rule), and only `.view`, `.modal` and `#busy` had an `!important` override. So `#camError`, an opaque full-screen panel (`inset:0`, dark background), was **always visible** on top of the running video, even though the camera was on. `.tools` had the same bug (the filter toolbar showed in crop mode). Fix: a global `[hidden] { display:none !important }`. **Rule: never rely on `hidden` for an element whose class sets `display` unless that global rule is in place.** Hardening added at the same time: if no video frames arrive within 3 s at the full 4032×3024 request, the camera restarts at 1080p for the rest of the session (debug panel line `requested:`); `muted`/`playsinline` set in JS, wait for `loadedmetadata` before `play()`, a "Tap to start camera" button if `play()` rejects, `play()` again when returning from the edit screen, restart on `visibilitychange`, `object-fit: contain`. Verified on desktop; confirm on the phone with the debug panel (`camError: hidden=true display=none`, `play(): ok`).
1. **Safari tab and the installed Home Screen app have separate storage.** Scans made in a Safari tab will **not** appear in the installed app. Always use the Home Screen icon. Deleting the app also deletes its scans.
2. **iOS may evict storage** for sites that aren't used for a while. Installing to the Home Screen and `storage.persist()` greatly reduce this, but it is not a guarantee. Hence Backup/Restore, the backup banner and the loss-detection screen.
3. **Camera permission** may be requested again each launch of the installed app. The stream is kept alive while moving between camera and edit screens to avoid extra prompts, and is stopped when leaving to the pages or library views.
4. **`navigator.share` needs a fresh user tap**, hence the two-step export and backup, and the pre-built PDF in the post-scan sheet.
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
- (Now planned in `INSTRUCTIONS_v2.md` tasks 4–6: multi-strategy edge detection tuned on real photos, live overlay + auto-capture, KamSkanner rebrand.)
- Page-by-page PDF re-order drag and drop.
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
- Backups are single ZIP files without ZIP64: at most 4 GB / 65,535 files (far beyond what an iPhone can build in memory anyway).
- Edge detection is run after the shot, not live. It works best with a page on a contrasting surface; otherwise drag the corners.
- The "Natural" filter is a simple contrast lift; use No Shadow / Clean for shadow removal. Hard-edged shadows can leave a faint halo.
- Camera light and tap-to-focus depend on what iOS Safari exposes to web apps (`getCapabilities()`): the 💡 Light button is hidden when `torch` isn't available, and a focus tap only shows the ring when neither `focusMode` nor `pointsOfInterest` is. The debug panel's `caps:` line shows what the phone reports.
- No in-app PDF preview; use the pages grid (tap a page to view it full size). iOS can't reliably embed multi-page PDFs in a page.
- Re-edit always restarts from the original photo (`page.src`) using the saved `corners`, `filter` and `rot`, then regenerates `out`.
- Not tested on devices other than the owner's iPhone. First real-device run may reveal small UI or camera bugs.
