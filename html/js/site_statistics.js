(function () {
  'use strict';

  // Local device tools also work offline; visitor counts only apply to sites.
  if (!['http:', 'https:'].includes(window.location?.protocol)) return;

  function loadStatistics() {
    if (document.querySelector('script[src*="busuanzi/2.3/busuanzi.pure.mini.js"]')) return;
    const script = document.createElement('script');
    script.async = true;
    // busuanzi identifies the site from the Referer of its own JSONP request
    // (a request without Referer is rejected), so the counter cannot hide the
    // page URL from the third party; loading it late only keeps it off the
    // first paint.
    script.src = 'https://busuanzi.ibruce.info/busuanzi/2.3/busuanzi.pure.mini.js';
    document.body.appendChild(script);
  }

  function shouldSkip() {
    const nav = window.navigator || {};
    if (nav.onLine === false) return true;
    const connection = nav.connection || nav.mozConnection || nav.webkitConnection;
    return !!(connection && connection.saveData);
  }

  function scheduleStatistics() {
    if (shouldSkip()) return;
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(loadStatistics, { timeout: 2000 });
    } else {
      window.setTimeout(loadStatistics, 200);
    }
  }

  // Optional statistics start once the page is ready and the browser is idle.
  if (document.readyState === 'complete') {
    scheduleStatistics();
  } else {
    window.addEventListener('load', scheduleStatistics, { once: true });
  }
})();
