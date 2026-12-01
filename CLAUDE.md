# Scanner (personal PWA)

Read **README.md** first (it is the developer documentation; older notes call it DOCUMENTATION.md). It covers architecture, data model, flows, iOS gotchas, release steps and the roadmap.

Quick rules:
- Static site, no build step, no framework. Plain HTML/CSS/JS. Libraries are vendored in `lib/` (OCR engine and language data in `lib/ocr/`).
- Local-first: never send scan data off the device. OCR runs on the phone.
- After changing any app file, bump `CACHE` in `sw.js` (otherwise the phone keeps the old version) and add new files to its `SHELL` list. Big engines go in `BIG` (separate `LIBS` cache; bump `LIBS` only when those files change).
- Also update `APP_VERSION` in `app.js` with each `CACHE` bump.
- `cvops.js`, `backup.js` and `smart.js` stay DOM-free. After touching them run `node tests/test_ops.js` (needs `npm i --no-save @techstark/opencv-js`), `node tests/test_backup.js` and `node tests/test_smart.js` (no install). After changing detection also run `node tests/edge_bench.js` (needs opencv-js and sharp; must stay ≥ 85%).
- Never ship a change that can silently lose scans. Don't rename the IndexedDB `scanner` DB, its stores, or the `scn_` prefix. Background writes go through `DB.update` (one transaction) and check `page.rev`.
- Target is an iPhone installed to the Home Screen from GitHub Pages. UI changes can't be verified on desktop alone; ask the user to test on the phone.
- `examples/` holds the user's real parking tickets (personal data, gitignored): use them for local tests only, never commit them or copy their numbers into tests.
- Current work list: `INSTRUCTIONS_v2.md`. Done: tasks 1–4 plus v4 (Recently Deleted, OCR, receipt fields + Expenses, fit-under-size PDF, signatures). Next: task 5 live scanning (`detectFast`), task 6 KamSkanner rebrand, then folders.
