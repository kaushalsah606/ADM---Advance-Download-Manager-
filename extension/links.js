'use strict';
// Clicks on links, in every page:
//  - magnet: links go to Advance Download Manager (when the app isn't running, the browser handles them as before);
//  - holding Alt while clicking a link lets the browser download it itself (the extension doesn't take it over).
(() => {
  if (window.__admLinks) return;
  window.__admLinks = true;
  const api = typeof browser !== 'undefined' && browser.runtime ? browser : chrome;
  const linkOf = e => { for (let n = e.target; n && n !== document; n = n.parentNode) if (n.tagName === 'A' && n.href) return n; return null; };

  // Alt: remembered before the browser starts the download (mousedown comes first, also for Alt+click "save link")
  const bypass = e => {
    if (!e.altKey) return;
    const a = linkOf(e);
    if (a && /^(https?|ftp):/i.test(a.href)) try { api.runtime.sendMessage({ type: 'bypass', url: a.href }); } catch { /* extension reloaded */ }
  };
  document.addEventListener('mousedown', bypass, true);

  document.addEventListener('click', e => {
    if (e.defaultPrevented || e.button !== 0 || e.altKey) return;
    const a = linkOf(e);
    if (!a || !/^magnet:\?/i.test(a.href)) return;
    e.preventDefault(); e.stopPropagation();
    const href = a.href;
    let answered = false;
    const fallback = () => { if (!answered) { answered = true; location.href = href; } }; // the app isn't there: the browser / the system handles it
    const t = setTimeout(fallback, 4000);
    try {
      api.runtime.sendMessage({ type: 'magnet', url: href, referrer: location.href }, r => {
        clearTimeout(t);
        if (answered) return;
        answered = true;
        void (api.runtime.lastError);
        if (!r || !r.ok) location.href = href; // switched off, or the app isn't running
      });
    } catch { clearTimeout(t); fallback(); }
  }, true);
})();
