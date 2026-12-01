# Instructions for Claude Code: Scanner v2 (KamSkanner)

**Read first:** `DOCUMENTATION.md` (architecture, data model, iOS gotchas, release steps) and `CLAUDE.md`. This file lists the next batch of work, in the order it should be done.

**Who this is for:** Ariel, on a Windows PC with an iPhone only (no Mac, so no Safari Web Inspector). The app is a static PWA on GitHub Pages, installed to the iPhone Home Screen. Ariel will use it mainly to **scan parking tickets** (small, often thermal paper, often curved or crumpled) and is **worried about losing scans**. Data safety is therefore the top priority, then scan speed.

**Ground rules (unchanged):** no framework and no build step, local-first (nothing leaves the device), vendor any new library into `lib/` and add it to `sw.js`, bump `CACHE` in `sw.js` on every release, update `DOCUMENTATION.md` and `tests/` as you go. Since Ariel can't debug on a Mac, every release must be verifiable on the phone with simple steps, and you should say what to test after each one.

---

## Work order

| # | Task | Why this position |
|---|---|---|
| 1 | Fix camera preview | Blocking: the live camera shows nothing |
| 2 | Backup / restore + data-loss protection + save-to-Files prompt | Data safety, before anything else gets built |
| 3 | Export pages as images (ZIP of JPG/PNG) | Shares the ZIP code with the backup feature |
| 4 | Better edge detection | Needed by task 5 |
| 5 | Live scanning (edge overlay, auto-capture, auto-process) | The main UX upgrade |
| 6 | Rebrand to KamSkanner | Last, because the Home Screen icon/name only updates on re-install, which wipes data (see task 6) |

Ship each task (or small group) as its own release with a `CACHE` bump, and tell Ariel what to check on the phone.

---

## 1. Fix the camera preview

**Symptom (reported):** tapping ＋ Scan turns the camera on (permission granted, camera indicator on) but the app shows no video preview.

**Not yet diagnosed. Do not guess; add visibility first.**

1. Add a small **on-screen debug panel** (enabled with `?debug=1` in the URL, or by tapping the title 5 times). It should show: `window.onerror` and `unhandledrejection` messages, `console.error` output, and for the camera: `video.readyState`, `video.videoWidth/Height`, `video.paused`, the track's `getSettings()` (width, height, frameRate, facingMode), the `play()` result or error, and `display-mode` (standalone or browser). Ariel can read this on the phone and report it back. (A vendored in-page console such as eruda is an alternative.)
2. Check these suspects in this order:
   - **Over-large constraints.** `getUserMedia` currently asks for `width ideal 4032, height ideal 3024`. Try `ideal 1920×1080` (or no size constraints) and see if the preview appears. If it does, keep 1080p for live preview.
   - **Playback not starting.** In `openCamera()` the code sets `srcObject` and calls `play()` once. Set `video.muted = true` and `setAttribute('playsinline','')` in JS too, wait for `loadedmetadata`, then `play()`, and surface a "Tap to start camera" overlay if `play()` rejects.
   - **CSS/layering.** `#video` is `position:absolute; inset:0; object-fit:cover` inside `.view.dark` (a fixed flex column). Temporarily give `#video` a visible outline and a high `z-index` to see whether it renders at all; check for a 0-size element. Check that `.camctl` or `#camError` isn't covering it (`hidden` attribute vs `display` rules).
   - **Stream kept alive across views.** `show()` keeps the stream for `camera` and `edit`. If the video was hidden (`display:none`) when a stream resumed, call `play()` again when returning to the camera view, and check `track.readyState`.
   - **Standalone-mode quirks** (installed app vs Safari tab). Test both and note differences.
3. Use `object-fit: contain` (not `cover`) for the live preview. `cover` crops the edges, so a page can be in frame but invisible to the user, and it makes the overlay in task 5 harder to map correctly.

**Done when:** opening ＋ Scan in the installed Home Screen app shows a live, sharp preview within about 1 s of permission being granted, the shutter works, and returning from the edit screen shows the preview again. Document the root cause in `DOCUMENTATION.md` §8.

---

## 2. Backup / restore and data-loss protection

**Goal:** make losing scans very unlikely, and make recovery easy when something goes wrong. Everything stays local; the backup is a file the user saves to Files/iCloud.

### 2a. Backup (export everything)
- Library screen gets a **Backup** button (header or a visible footer bar). One tap builds a **single ZIP** and opens the share sheet so Ariel can **Save to Files**.
- File name: `KamSkanner-backup-YYYY-MM-DD-HHmm.zip`.
- ZIP layout (human-readable and machine-restorable):
  ```
  backup.json                        // format version, app version, created date, all docs + pages metadata
  Scans/<Scan name>/page-01.jpg      // final images (page.out) in order, readable without the app
  _data/<pageId>-src.jpg             // original photos (page.src), for lossless re-edit after restore
  ```
  `backup.json` holds, per doc: `id, name, created, updated`, and per page: `id, corners, filter, rot, w, h`, plus file paths. Thumbnails are regenerated on restore.
- Use a ZIP library vendored into `lib/` (recommended: **fflate**, small and fast) or a minimal store-only ZIP writer (JPEGs don't compress, so no compression is needed). **Stream/chunk** the zip into a `Blob` so a large library doesn't blow iOS memory (use `fflate`'s `Zip` + `ZipPassThrough`, collect chunks, `new Blob(chunks)`).
- Share with `navigator.share({files:[zipFile]})`. Because iOS needs a fresh tap, build the zip first and show a ready state with a second **Save to Files** button (same pattern as the PDF export). Fallback: download link.
- Record `lastBackupAt` and the count of scans/pages at that time (store in IndexedDB, with a copy in `localStorage`).

### 2b. Restore
- **Restore** button in the library: file input `accept=".zip"`. Read `backup.json`, validate `format` version, recreate docs and pages (re-generate `thumb` from `out`).
- Conflict handling: if a doc `id` already exists, ask **Skip** or **Keep both** (new id). Default is Skip. Never silently overwrite.
- Show progress ("Restoring 12 of 40…"), and a summary at the end ("Restored 38 scans, skipped 2").
- Make it robust to partial or corrupt files: report the problem and don't write half a doc.

### 2c. Backup nudges
- Show a banner on the library screen when the library has unbacked-up changes: "**N scans not backed up. Back up now**". Trigger when more than 3 scans or 7 days have passed since `lastBackupAt` (or never backed up). Make the thresholds constants.
- Show "Last backup: <date>" in the library footer.

### 2d. Loss detection and storage health
- On first successful save, remember in `localStorage` that the app has held scans (`scn_hadData=1`) and keep the highest scan count seen. On startup, if the DB is **empty but `scn_hadData` is set**, show a prominent screen: "Your scans seem to be missing. If you have a backup, restore it now" with a Restore button. This catches iOS eviction.
- Call `navigator.storage.persist()` at startup (not only on save) and show the result (`persisted()`) plus `storage.estimate()` usage in a small "Storage" info sheet, with plain-language advice.
- After every write, verify it (read back the record count or key) and show an error toast if it failed; handle quota errors explicitly with a clear message ("Storage full: back up and delete old scans").

### 2e. Save to Files made easy (after each scan session)
- When the user taps **Done** on the camera (finishing a batch), show a sheet: "Saved in the app. **Save a PDF copy to Files?**" with a primary button.
- To respect iOS's user-gesture rule, **pre-build the PDF in the background** (last used size/quality) while the sheet is open. Disable the button ("Preparing…") until it's ready, then one tap calls `navigator.share`. Don't build the PDF inside the tap handler.
- Add a setting "Offer to save a copy after each scan" (default **on**) and a "Not now" option.
- Default PDF file name = scan name.

**Done when:** backup then wipe (delete the app data) then restore reproduces every scan, including re-editable originals; the banner and loss-detection screens appear in the right situations; a one-tap flow after each scan puts a PDF in Files. Add tests for the backup JSON build/parse logic (pure functions, Node-testable).

---

## 3. Export pages as images (ZIP of JPG/PNG)

- In the **Export** sheet (and on the pages view), add an **Images** option next to PDF: format **JPG or PNG**, and the choice of **all pages** or **selected pages** (add simple selection if cheap; otherwise all).
- Output: a ZIP named `<Scan name>.zip` containing `page-01.jpg`, `page-02.jpg`, … (or `.png`). Reuse the ZIP code from task 2.
- JPG: reuse `page.out` bytes directly, with a quality option consistent with the PDF presets (High/Medium/Small). PNG: decode `out` to a canvas and `toBlob('image/png')`. Warn that PNG files are much larger.
- Also offer **Share single page** (one image, no ZIP) from the page viewer.
- Share with `navigator.share({files})` using the same two-step pattern (build, then tap Share/Save), with a download fallback.

**Done when:** a 5-page scan exports as a ZIP that opens on the phone and on Windows with correct page order and names.

---

## 4. Better edge detection

**Problem (reported):** the app often fails to find the page edges. The current `cvops.detectCorners` is a single strategy (blur, Canny 40/120, 5×5 dilate, largest convex 4-point contour covering 15% to 98% of the image) and was only tested on a clean synthetic page. Real parking tickets are small, low contrast, on busy surfaces, often curved.

**Requirements**
1. **Get real test data first.** Ask Ariel for 15 to 20 photos of parking tickets and receipts in realistic conditions (on a table, in a hand, dim light, glare, crumpled, on a car dashboard, dark and light backgrounds). Put them in `tests/fixtures/`. Do not commit anything private; Ariel decides. Build a Node script (dev-only deps like `jimp` or `sharp` are fine, not shipped) that runs detection on every fixture and writes annotated PNGs so success can be judged visually, and reports a success rate. Use this to tune and to prevent regressions. Keep the synthetic test too.
2. **Multi-strategy detection with candidate scoring.** Generate candidates from several methods, then pick the best by score:
   - Canny with **auto thresholds** (from the image median), and a couple of fixed pairs.
   - **Adaptive/Otsu threshold** on grayscale plus morphological close.
   - **Colour/brightness segmentation**: paper is bright with low saturation (use HSV or LAB); good for white tickets on darker surfaces. Try both polarities, since some tickets are dark or coloured.
   - For each contour use `convexHull`, then `approxPolyDP` with several epsilons (about 1% to 5% of perimeter); also `minAreaRect` on the hull as a fallback.
3. **Score** candidates (area fraction, convexity, rectangularity = contour area / quad area, plausible aspect ratio, not hugging the image border, roughly centred, edge strength along the sides). Reject implausible ones.
4. **Lower the minimum area** (parking tickets are small; try about 5% to 8% of the frame) but penalise tiny candidates.
5. Return `{corners, score, method}` (or keep returning corners and add a second function) and **update call sites in `app.js`, `tests/`, and `DOCUMENTATION.md`**.
6. Add a **`detectFast`** variant for live use (task 5): one or two strategies, downscaled to about 320 to 400 px, target under about 40 ms on an iPhone.
7. When detection is uncertain (low score), the edit screen should show the corners at a sensible default and the existing "drag the corners" toast. Keep manual correction working, and make the handles easier to hit (larger touch target) and add a magnifier loupe while dragging if practical.

**Done when:** on the fixture set, the large majority of photos get corners that a human would accept (report the rate), and no existing synthetic test regresses.

---

## 5. Live scanning: seamless capture

**Goal (reported):** match the feel of other scanner apps: the camera **shows the detected page outline live**, **captures automatically** when the page is steady, and **instantly produces a cleaned, flattened page**, then lets Ariel keep scanning the next one without extra taps. The existing filters stay as they are (use the last selected filter).

### 5a. Live detection and overlay
- Run detection on the live video using `requestVideoFrameCallback` where available (Safari 15.4+), else `requestAnimationFrame` with time-gating. Process a **small downscaled frame** (about 320 to 400 px wide) into a reusable canvas, call `detectFast`, and never let frames queue up (skip frames if the previous detect is still running; target 5 to 10 detections per second).
- Draw the detected quad on a transparent `<canvas>` above the video. Map video coordinates to screen coordinates correctly (use `object-fit: contain` and compute the offset/scale). Smooth the polygon over time (exponential moving average) so it doesn't jitter. Colour: neutral while searching, green when locked.
- Show a status hint: "Looking for page…", "Hold steady…", "Too dark", "Move closer" (when the area is under the minimum).

### 5b. Auto-capture
- Capture when the quad is **stable**: smoothed corner movement below about 2% of the frame diagonal for about 0.7 to 1.0 s, area above the minimum, aspect plausible, and (optionally) sharpness above a threshold (variance of Laplacian on the crop) so blurry frames are skipped. Show a short countdown ring/progress around the outline.
- **Re-arm rule** to avoid duplicate captures of the same ticket: after a capture, require the page to leave the frame (no detection for about 0.5 s) or the quad to move substantially (about 15%+) before arming again.
- UI: an **Auto** toggle on the camera screen (persisted, default **on**). The manual shutter always works too, using the same fast pipeline.

### 5c. One-step processing pipeline (no edit screen in the loop)
On capture (auto or manual): grab the full-resolution video frame, refine corners (re-run detection on the full frame downscaled, or use the smoothed live quad if close), `warp` (≤ 2400 px), apply the **last-used filter**, encode `out`, build the page object (`src` = the frame JPEG, `corners`, `filter`, `rot: 0`, `thumb`), add to `S.doc`, `persist()`, then flash the screen, update a **page counter + last thumbnail** badge, and keep the camera running. Target well under 1 s of visible delay; do heavy work with `await sleep()` yields so the preview doesn't freeze, and consider doing the encode/persist after returning to scanning.
- A **Review after capture** setting (default **off**) sends each page through the existing crop/filter edit screen instead.
- Tapping the counter badge or **Done** opens the pages grid, where ✎ (re-edit from the original photo with the saved corners) remains available for fixes.
- Keep the camera stream alive between captures (don't re-prompt for permission).

### 5c. Performance and safety
- Reuse `cv.Mat` objects in the live loop where possible and make sure everything is `delete()`d; a leak will crash iOS Safari after a few minutes. Test a 5-minute continuous scan session.
- Stop the live loop when the camera view isn't visible or the app is backgrounded (`visibilitychange`).
- Battery: pause detection when no page has been seen for a while or throttle down.
- Keep the iOS canvas-size limits in mind (see `DOCUMENTATION.md` §8).

**Done when:** pointing the phone at a parking ticket on a table shows the outline within about 0.5 s, auto-captures after the hold, and produces a flat, filtered page saved to the scan without touching the screen; scanning 10 tickets in a row works without the camera restarting or the app slowing down.

---

## 6. Rebrand to KamSkanner

**Change (user-facing branding only):**
- `index.html`: `<title>`, `apple-mobile-web-app-title` to **KamSkanner**; library header and any in-app text that says "Scanner".
- `manifest.webmanifest`: `name`, `short_name` ("KamSkanner"), `description`.
- Icons: regenerate `icons/icon-180/192/512.png` with a KamSkanner mark (for example a "K" on the existing page-and-scan-line design). Apple icons must be full-bleed squares with no transparency.
- Docs: `DOCUMENTATION.md`, `CLAUDE.md`, this file: rename the product to KamSkanner.
- Backup/export file names already use `KamSkanner-` (tasks 2 and 3).
- Service worker cache name prefix may change (e.g. `kamskanner-v…`); old caches are deleted on activate, which is fine.

**Do NOT change (this would orphan existing scans):**
- The IndexedDB database name `scanner`, the object store names, and the `scn_` localStorage prefix. If you ever want to rename them, write a migration that copies the data first. Keep them as internal identifiers.
- The GitHub repo name / Pages URL. Changing the URL creates a different installed app with empty storage. Only do this with a backup-and-restore plan.
- Default scan names stay `Scan YYYY-MM-DD HH.mm` unless Ariel asks to change them (they are content, not branding). Ask.

**Important iOS caveat to tell Ariel in the release notes:** the in-app name changes immediately after the update, but the **Home Screen label and icon only change when the app is removed and added again, and removing the app deletes its stored scans.** Ariel should therefore **make a backup (task 2) first**, then remove and re-add the app, then Restore. Until then the old icon/name can stay. Add a one-time in-app message explaining this on the first launch of the rebranded version.

---

## Release and verification checklist (every release)

1. Bump `CACHE` in `sw.js`; add new files to `SHELL`/`BIG`.
2. `node tests/test_ops.js` (and any new tests) pass.
3. Update `DOCUMENTATION.md` (flows, data model, new settings, roadmap, gotchas).
4. Give Ariel a short **phone test script** for the release (what to tap and what to expect), and remind him to close and reopen the app to pick up the update.
5. Never ship a change that can silently lose existing scans. If the data schema changes, bump the IndexedDB version with a tested `onupgradeneeded` migration, and tell Ariel to back up first.

## Questions to ask Ariel before or during the work

- Please send 15 to 20 real parking-ticket photos for edge-detection tuning (task 4).
- Default image export format: JPG or PNG? (assume JPG, PNG optional)
- Should default scan names stay `Scan …`, or change to something like `Parking <date>`?
- Auto-capture default on? Review-after-capture default off? (assumed yes and no)
- Which filter should live scans use by default? (assume the last one used, currently Natural)
