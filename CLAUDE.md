# Scanner (personal PWA)

Read **DOCUMENTATION.md** first. It covers architecture, data model, flows, iOS gotchas, release steps and the roadmap.

Quick rules:
- Static site, no build step, no framework. Plain HTML/CSS/JS. Libraries are vendored in `lib/`.
- Local-first: never send scan data off the device.
- After changing any app file, bump `CACHE` in `sw.js` (otherwise the phone keeps the old version) and add new files to its `SHELL` list.
- `cvops.js` stays DOM-free; run `node tests/test_ops.js` after touching it (needs `npm i -D @techstark/opencv-js`).
- Target is an iPhone installed to the Home Screen from GitHub Pages. UI changes can't be verified on desktop alone; ask the user to test on the phone.
- Next planned work: Phase 3 OCR (Tesseract.js, Indonesian + English, searchable PDF text layer), then folders and smart naming.
