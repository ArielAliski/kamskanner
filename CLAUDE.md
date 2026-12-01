# Scanner (personal PWA)

Read **README.md** first (it is the developer documentation; older notes call it DOCUMENTATION.md). It covers architecture, data model, flows, iOS gotchas, release steps and the roadmap.

Quick rules:
- Static site, no build step, no framework. Plain HTML/CSS/JS. Libraries are vendored in `lib/`.
- Local-first: never send scan data off the device.
- After changing any app file, bump `CACHE` in `sw.js` (otherwise the phone keeps the old version) and add new files to its `SHELL` list.
- Also update `APP_VERSION` in `app.js` with each `CACHE` bump.
- `cvops.js` and `backup.js` stay DOM-free; run `node tests/test_ops.js` (needs `npm i -D @techstark/opencv-js`) and `node tests/test_backup.js` (no install) after touching them.
- Never ship a change that can silently lose scans. Don't rename the IndexedDB `scanner` DB, its stores, or the `scn_` prefix.
- Target is an iPhone installed to the Home Screen from GitHub Pages. UI changes can't be verified on desktop alone; ask the user to test on the phone.
- Current work list: `INSTRUCTIONS_v2.md` (tasks 1–3 done in scanner-v2; next: edge detection on real photos, live scanning, KamSkanner rebrand). Then Phase 3 OCR, folders and smart naming.
