/* On-screen debug panel for the iPhone (there is no Web Inspector without a Mac).
   Loaded before everything else so it also catches startup errors.
   Turn on: open the app with ?debug=1, or tap the "Scans" title 5 times (remembered until turned off).
   It always records errors in memory; the panel only shows them when enabled. */
'use strict';
(() => {
  const KEY = 'scn_debug';
  const MAX = 150;
  const lines = [];
  let panel = null, statusFn = null, timer = null;

  function fmt(a) {
    if (a instanceof Error) return `${a.name}: ${a.message}` + (a.stack ? '\n  ' + a.stack.split('\n').slice(0, 3).join('\n  ') : '');
    if (a && typeof a === 'object') { try { return JSON.stringify(a); } catch { return String(a); } }
    return String(a);
  }
  function log(kind, ...args) {
    lines.push(`${new Date().toTimeString().slice(0, 8)} ${kind} ${args.map(fmt).join(' ')}`);
    if (lines.length > MAX) lines.shift();
    renderLog();
  }

  window.addEventListener('error', e => log('ERROR', e.message || 'error', `(${(e.filename || '').split('/').pop()}:${e.lineno || '?'})`));
  window.addEventListener('unhandledrejection', e => log('REJECT', e.reason));
  for (const k of ['error', 'warn']) {
    const orig = console[k].bind(console);
    console[k] = (...a) => { log('console.' + k, ...a); orig(...a); };
  }

  function stored() { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } }

  function build() {
    panel = document.createElement('div');
    panel.id = 'debugPanel';
    panel.innerHTML = '<div class="dbtns"><b>Debug</b><button data-d="copy">Copy</button><button data-d="clear">Clear</button>' +
      '<button data-d="off">Turn off</button></div><pre class="dstat"></pre><pre class="dlog"></pre>';
    panel.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-d]'); if (!b) return;
      if (b.dataset.d === 'clear') { lines.length = 0; renderLog(); }
      else if (b.dataset.d === 'off') toggle(false);
      else if (b.dataset.d === 'copy') {
        const text = panel.querySelector('.dstat').textContent + '\n\n' + lines.join('\n');
        try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; }
        catch { b.textContent = 'Copy failed'; }
        setTimeout(() => { b.textContent = 'Copy'; }, 1500);
      }
    });
    document.body.appendChild(panel);
    renderLog();
    timer = setInterval(renderStatus, 500);
    renderStatus();
  }
  function renderLog() { if (panel) panel.querySelector('.dlog').textContent = lines.slice(-40).join('\n') || '(no errors logged)'; }
  function renderStatus() {
    if (!panel) return;
    const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    let s = `display-mode: ${standalone ? 'standalone (Home Screen app)' : 'browser tab'} · ${innerWidth}x${innerHeight}@${devicePixelRatio}`;
    try { if (statusFn) s += '\n' + statusFn(); } catch (e) { s += '\nstatus error: ' + e.message; }
    panel.querySelector('.dstat').textContent = s;
  }
  function toggle(on) {
    if (on === undefined) on = !panel;
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* ignore */ }
    if (on && !panel) build();
    if (!on && panel) { clearInterval(timer); panel.remove(); panel = null; }
  }

  window.DBG = {
    log: (...a) => log('log', ...a),
    setStatus(fn) { statusFn = fn; },
    toggle,
    get on() { return !!panel; },
  };

  const start = () => { if (/[?&]debug=1/.test(location.search) || stored()) toggle(true); };
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
