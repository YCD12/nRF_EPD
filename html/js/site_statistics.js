(function () {
  'use strict';

  // Local device tools also work offline; visitor counts only apply to sites.
  if (!['http:', 'https:'].includes(window.location?.protocol)) return;

  // Filled by statistics/deploy.ps1. Public URL only. Forks and local previews
  // must never silently report events to the original project.
  const endpoint = 'https://nrf-epd-stats.1227562610dyc.workers.dev/';
  const panel = document.getElementById?.('deviceStats');
  const configured = !!endpoint && !!panel && window.location.origin === 'https://ycd12.github.io'
    && window.location.pathname.startsWith('/nRF_EPD/');
  const optOut = 'nrf_epd.stats.off';
  let enabled = true, visit;
  if (configured) {
    try { enabled = localStorage.getItem(optOut) !== '1'; } catch { /* in-memory preference */ }
    setup();
  }

  function loadStatistics() {
    if (!enabled || shouldSkip()) return;
    if (configured) visit();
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

  function setup() {
    const page = panel.dataset.page;
    const debug = new URLSearchParams(location.search).get('debug') === 'true';
    const models = { full: '7.5 寸 Full', lite: '7.5 寸 Lite', tri: '4.2 寸三色', bw: '4.2 寸黑白', unknown: '型号未知' };
    const fields = page === 'dfu'
      ? { today: '今日升级页访客', upgraded: '累计升级设备', todayUpgraded: '今日升级设备' }
      : { today: '今日访客', connected: '累计连接设备' };
    panel.innerHTML = Object.entries(fields).map(([key, label]) =>
      '<span>' + label + ' <strong data-count="' + key + '">—</strong> ' + (key === 'today' ? '人' : '台') + '</span>').join('') +
      '<details><summary>统计说明与设置</summary>' +
      '<p>北京时间每日按浏览器去重。设备按蓝牙名称摘要估算，同名合并。升级以设备确认写入为准，无法识别原名时不计入台数。</p>' +
      '<p>向本站统计服务发送每日随机标识、名称摘要、型号、协议版本及写入结果。原有访问统计由不蒜子提供。关闭后停止上报，刷新后生效。</p>' +
      '<label><input type="checkbox">参与统计</label></details><span data-breakdown hidden></span>';
    const toggle = panel.querySelector('input');
    toggle.checked = enabled;
    panel.hidden = false;
    toggle.onchange = () => {
      enabled = toggle.checked;
      try { localStorage.setItem(optOut, enabled ? '0' : '1'); } catch { /* current page only */ }
      if (enabled) loadStatistics();
    };
    window.addEventListener('storage', event => {
      if (event.key !== optOut) return;
      enabled = event.newValue !== '1';
      toggle.checked = enabled;
    });

    // Send independent requests, never wait for the network on the BLE path.
    let sent = 0, rendered = 0;
    async function report(event) {
      if (!enabled || shouldSkip()) return;
      const number = ++sent;
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'omit', referrer: '', cache: 'no-store',
        signal: AbortSignal.timeout(6000), keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...event, page, debug })
      });
      if (!response.ok || number < rendered) return;
      const counts = await response.json();
      if (number < rendered) return;
      rendered = number;
      for (const key of Object.keys(fields)) {
        if (Number.isSafeInteger(counts[key])) panel.querySelector('[data-count="' + key + '"]').textContent = counts[key].toLocaleString('zh-CN');
      }
      if (debug && counts.details) {
        const { profiles, versions, attempts, successes } = counts.details;
        const list = Object.entries(models).map(([key, title]) => title + ' ' + (profiles[key] || 0) + ' 台');
        for (const [version, count] of Object.entries(versions)) list.push(version + ' ' + count + ' 台');
        list.push('DFU 写入成功率 ' + (attempts ? (100 * successes / attempts).toFixed(1) + '%（' + successes + '/' + attempts + '）' : '—'));
        const detail = panel.querySelector('[data-breakdown]');
        detail.textContent = list.join(' · ');
        detail.hidden = false;
      }
    }
    const ignore = () => {}; // Statistics are optional, including in offline mode.
    async function device(name, event) {
      if (!enabled || shouldSkip()) return;
      const normalized = String(name || '').trim().toUpperCase();
      if (/^NRF_EPD_[0-9A-F]{4}$/.test(normalized)) {
        const bytes = new TextEncoder().encode('nrf-epd:stats:v1:' + normalized);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        event.device = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      } else if (event.type === 'connect') return;
      await report(event);
    }
    function connected(name, version, capabilities, model) {
      let profile = 'unknown';
      if (Number.isInteger(capabilities)) {
        if (capabilities >>> 14 === 0) profile = 'full';
        if (capabilities >>> 14 === 1) profile = (capabilities & 0x108) !== 0x108 ? 'lite' : model === 4 ? 'bw' : 'tri';
      }
      device(name, { type: 'connect', profile, version }).catch(ignore);
    }
    window.SiteStats = {
      connected,
      identity(name, data) {
        if (!data?.byteLength) return;
        const known = data.byteLength >= 4 && data.getUint8(1) === 1;
        connected(name, data.getUint8(0), known ? data.getUint16(2, true) : null, data.byteLength >= 5 ? data.getUint8(4) : null);
      },
      transfer(name, success) {
        device(name, { type: 'transfer', success }).catch(ignore);
      }
    };
    visit = () => {
      let visitor;
      try {
        const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
        const key = 'nrf_epd.stats.daily';
        let saved = localStorage.getItem(key) || '';
        if (!saved.startsWith(day + ':')) {
          saved = day + ':' + crypto.randomUUID();
          localStorage.setItem(key, saved);
        }
        visitor = saved.slice(11);
      } catch { /* no persistent storage: read counts without inventing a visitor */ }
      report(visitor ? { type: 'visit', visitor } : { type: 'read' }).catch(ignore);
    };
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
