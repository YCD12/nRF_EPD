(function (global) {
  'use strict';

  const THEME_STORAGE_KEY = 'epd_console_theme';
  let initialized = false;
  let themeInitialized = false;
  let connectionState = {};
  let navigationInitialized = false;
  let refreshNavigation = null;

  function workspaceAvailable(id) {
    return typeof global.deviceWorkspaceAvailable !== 'function' || global.deviceWorkspaceAvailable(id);
  }

  function getDocument() {
    return global.document || (typeof document !== 'undefined' ? document : null);
  }

  function byId(id) {
    const doc = getDocument();
    return doc && doc.getElementById ? doc.getElementById(id) : null;
  }

  function setClass(element, name, enabled) {
    if (!element || !element.classList) return;
    const method = enabled ? 'add' : 'remove';
    if (typeof element.classList[method] === 'function') element.classList[method](name);
  }

  function setText(id, text) {
    const element = byId(id);
    if (element) element.textContent = text;
  }

  function notify(message, isError = false) {
    if (typeof global.showToast === 'function') global.showToast(message, isError ? 4200 : 2800);
    if (isError && typeof global.addLog === 'function') global.addLog(message);
  }

  function supportsBluetooth() {
    return !!(global.navigator && global.navigator.bluetooth && global.isSecureContext !== false);
  }

  // The MCU tracks command traffic, not mouse or keyboard activity.
  let lastActivity = 0, idleTimer = null;
  function noteActivity() {
    lastActivity = Date.now();
    if (!connectionState.busy) scheduleIdleNotice();
  }

  function scheduleIdleNotice() {
    const notice = byId('idleNotice');
    if (!notice) return;
    notice.hidden = true;
    global.clearTimeout?.(idleTimer);
    const { connected, connecting, busy, idleSeconds } = connectionState;
    if (!connected || connecting || busy || !idleSeconds) return;
    const lead = Math.min(20, idleSeconds / 3);
    const delay = lastActivity + (idleSeconds - lead) * 1000 - Date.now();
    if (delay > 0) {
      idleTimer = global.setTimeout(scheduleIdleNotice, delay);
      return;
    }
    notice.hidden = false;
  }

  let screenLock = null;
  const transferKinds = new Set(['image', 'resource', 'resources', 'fonts', 'todo', 'todos',
    'annotations', 'holiday', 'holidays', 'calendar-sync', 'export']);
  function updateScreenLock() {
    const { connected, busy, operation } = connectionState;
    if (!connected || !busy || !transferKinds.has(operation) || getDocument()?.hidden) {
      screenLock?.then(lock => lock?.release()).catch(() => {});
      screenLock = null;
    } else if (!screenLock && global.navigator?.wakeLock?.request) {
      // A grant arriving after disconnect is released by the pending handler above.
      screenLock = Promise.resolve().then(() => global.navigator.wakeLock.request('screen')).catch(() => {
        global.addLog?.('无法保持屏幕常亮，传输时请勿锁屏。');
      });
    }
  }

  function updateConnection(state) {
    const wasConnected = connectionState.connected;
    connectionState = Object.assign({}, connectionState, state || {});
    if (!wasConnected && connectionState.connected) lastActivity = Date.now();
    scheduleIdleNotice();
    updateScreenLock();
    const supported = supportsBluetooth();
    const connected = !!connectionState.connected;
    const connecting = !!connectionState.connecting;
    const busy = !!connectionState.busy;
    let label = '未连接设备';
    let detail = '连接墨水屏后，即可同步时间、传送图片和管理资源。';
    let status = 'disconnected';
    const operationNames = {
      connecting: '正在初始化设备',
      disconnecting: '正在确认设备时间，请保持蓝牙连接',
      image: '正在传送图片，请保持页面在前台',
      todo: '正在同步待办事项',
      todos: '正在同步待办事项',
      fonts: '正在更新字模',
      holiday: '正在同步节假日',
      holidays: '正在同步节假日',
      'calendar-sync': '正在同步日历数据',
      'idle-timeout': '正在确认空闲断开设置',
      mode: '正在切换显示模式',
      control: '正在执行设备操作',
      restarting: '正在重启设备，断开后可重新连接',
      export: '正在导出设备备份',
      resources: '正在更新设备资源',
      resource: '正在更新设备资源',
      annotations: '正在更新日期标注',
    };
    if (connecting) {
      label = '正在连接';
      detail = connectionState.phase || '请在浏览器中选择设备，连接完成后可开始操作。';
      status = 'connecting';
    } else if (connected && busy) {
      label = '设备操作中';
      detail = operationNames[connectionState.operation] || '设备正在处理操作，请等待完成。';
      status = 'busy';
    } else if (connected) {
      label = '设备已连接';
      const alias = savedDevices().find(item => item.id === connectionState.deviceId)?.alias;
      detail = [alias, connectionState.deviceName].filter(Boolean).join(' · ') || '墨水屏已就绪，可以开始操作。';
      status = 'connected';
    } else if (!supported) {
      label = '蓝牙暂不可用';
      detail = global.isSecureContext === false
        ? '请通过 HTTPS 或本机地址打开页面，以使用浏览器蓝牙。'
        : '建议使用支持 Web Bluetooth 的 Chrome 或 Edge 浏览器；图片编辑仍可使用。';
      status = 'unsupported';
    } else if (connectionState.disconnectHint) {
      detail = connectionState.disconnectHint;
    }
    const badge = byId('connectionBadge');
    if (badge) {
      if (badge.setAttribute) badge.setAttribute('data-state', status);
      for (const name of ['connected', 'connecting', 'busy', 'unsupported']) {
        setClass(badge, 'is-' + name, status === name);
      }
    }
    setText('connectionLabel', label);
    setText('connectionDetail', detail);
    updateDeviceControls();
    if (refreshNavigation) refreshNavigation();
  }

  const DEVICE_LIST = 'epd.localDevices.v1';
  function savedDevices() {
    try {
      const records = JSON.parse(global.localStorage.getItem(DEVICE_LIST));
      return Array.isArray(records) ? records.filter(record => typeof record?.id === 'string') : [];
    } catch (_) { return []; }
  }

  function rememberDevice(id, name, profile) {
    const records = savedDevices();
    const previous = records.find(item => item.id === id);
    const updated = [{ ...previous, id, name, profile }, ...records.filter(item => item.id !== id)];
    global.localStorage.setItem(DEVICE_LIST, JSON.stringify(updated));
    populateDevices(id);
  }

  function populateDevices(id) {
    const select = byId('savedDevice');
    if (!select?.replaceChildren) return;
    select.replaceChildren();
    const records = savedDevices();
    for (const record of records) {
      const option = getDocument().createElement('option');
      option.value = record.id;
      option.textContent = [record.alias, record.name, record.profile].filter(Boolean).join(' · ');
      select.appendChild(option);
    }
    if (records.some(item => item.id === id)) select.value = id;
    updateDeviceControls(true);
  }

  function updateDeviceControls(selectionChanged = false) {
    const select = byId('savedDevice');
    if (!select?.options) return;
    const id = select.value;
    const locked = connectionState.connecting || connectionState.busy;
    const other = connectionState.connected && connectionState.deviceId !== id;
    select.disabled = !!locked || !id;
    byId('savedConnect').disabled = !id || !!locked || !!connectionState.connected ||
      !supportsBluetooth() || (!global.navigator.bluetooth.getDevices && id !== connectionState.deviceId);
    for (const action of ['deviceAlias', 'saveAlias', 'forgetDevice'])
      byId(action).disabled = !id || !!locked;
    byId('savePreset').disabled = !id || !!locked || other;
    byId('loadPreset').disabled = !id || !!locked || other || select.dataset.preset !== 'yes';
    if (!selectionChanged) return;
    const record = savedDevices().find(item => item.id === id);
    byId('deviceAlias').value = record?.alias || '';
    select.dataset.preset = record?.preset ? 'yes' : 'no';
    byId('loadPreset').disabled = !!locked || other || !record?.preset;
    setText('devicePresetHint', !record ? '暂无记录，请先连接一台设备。' : record.preset
      ? '本地方案保存于 ' + new Date(record.preset.time).toLocaleString() : '尚未为这台设备保存方案。');
  }

  function initDevices() {
    const select = byId('savedDevice');
    if (!select?.options) return;
    populateDevices();
    select.addEventListener('change', () => updateDeviceControls(true));
    byId('savedConnect').addEventListener('click', () => global.reConnect(select.value));
    for (const action of ['saveAlias', 'savePreset', 'loadPreset', 'forgetDevice']) {
      byId(action).addEventListener('click', () => {
        const records = savedDevices(), id = select.value;
        const record = records.find(item => item.id === id);
        if (!record) return populateDevices();
        try {
          if (action === 'saveAlias') {
            record.alias = byId('deviceAlias').value.trim().slice(0, 24);
          } else if (action === 'savePreset') {
            const todo = global.TodoCalendar.exportJSON();
            if (record.preset && !global.confirm('用当前网页的待办和图片参数替换所选设备的本地方案？')) return;
            const { algorithm, strength, contrast } = global.imageAdjustmentSettings();
            record.preset = { time: Date.now(), todo, algorithm, strength, contrast };
          } else if (action === 'loadPreset') {
            if (!record.preset) return populateDevices(id);
            const { todo, algorithm, strength, contrast } = record.preset;
            if (![...byId('ditherAlg').options].some(option => option.value === algorithm) ||
                !Number.isFinite(strength) || strength < 0 || strength > 5 ||
                !Number.isFinite(contrast) || contrast < 0.5 || contrast > 2)
              throw new Error('本地方案参数无效，请重新保存。');
            if (!global.confirm('载入所选方案会替换当前网页的待办草稿、未提交的表单和图片参数。继续吗？')) return;
            global.TodoCalendar.importJSON(todo);
            global.restoreImageAdjustments({ algorithm, strength, contrast });
            global.rememberImageAdjustments();
            global.applyDither();
            notify('已载入本地方案，未写入设备。');
            return;
          } else {
            if (!global.confirm('移除所选设备的本地记录、备注和方案？设备数据及浏览器蓝牙授权不变。')) return;
            records.splice(records.indexOf(record), 1);
            if (global.localStorage.getItem('epd.lastDeviceId') === id)
              global.localStorage.removeItem('epd.lastDeviceId');
          }
          global.localStorage.setItem(DEVICE_LIST, JSON.stringify(records));
          populateDevices(id);
          updateConnection({});
          if (action === 'forgetDevice') global.updateButtonStatus?.();
          notify(action === 'forgetDevice' ? '本地记录已移除。' : '已保存到此浏览器。');
        } catch (error) { notify('操作未完成，' + error.message, true); }
      });
    }
  }

  function initTheme() {
    if (themeInitialized) return;
    const doc = getDocument();
    if (!doc || !doc.body) return;
    themeInitialized = true;
    const root = doc.documentElement;
    const meta = doc.querySelector ? doc.querySelector('meta[name="theme-color"]') : null;
    const media = typeof global.matchMedia === 'function' ? global.matchMedia('(prefers-color-scheme: dark)') : null;
    const colors = { light: '#2563eb', dark: '#101827' };
    let preference = null;
    try { preference = global.localStorage.getItem(THEME_STORAGE_KEY); } catch (_) { }
    let dark = preference === 'dark' || (preference !== 'light' && !!media && media.matches);
    const button = byId('themeToggle');
    // The inline <head> script sets html[data-theme] before first paint; this
    // mirrors it on <body> and keeps the browser chrome (theme-color) in sync.
    const applyTheme = () => {
      setClass(doc.body, 'theme-dark', dark);
      if (root && root.dataset) root.dataset.theme = dark ? 'dark' : 'light';
      if (meta && meta.setAttribute) meta.setAttribute('content', dark ? colors.dark : colors.light);
      if (!button) return;
      const label = dark ? '切换到浅色主题' : '切换到深色主题';
      button.title = label;
      if (button.setAttribute) {
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', String(dark));
      }
      const text = button.querySelector ? button.querySelector('[data-theme-label]') : null;
      if (text) text.textContent = dark ? '浅色主题' : '深色主题';
      else if (!button.children || !button.children.length) button.textContent = dark ? '浅色主题' : '深色主题';
    };
    applyTheme();
    if (media) {
      const followSystem = () => {
        if (preference === 'dark' || preference === 'light') return;
        dark = media.matches;
        applyTheme();
      };
      if (typeof media.addEventListener === 'function') media.addEventListener('change', followSystem);
      else if (typeof media.addListener === 'function') media.addListener(followSystem);
    }
    if (button && button.addEventListener) button.addEventListener('click', () => {
      dark = !dark;
      preference = dark ? 'dark' : 'light';
      applyTheme();
      try { global.localStorage.setItem(THEME_STORAGE_KEY, preference); } catch (_) { }
    });
  }

  // Resource-workspace scripts are loaded on first visit instead of up front.
  // They use the same ?v= as the eager scripts, and the service worker caches
  // them at runtime, so offline still works after one online visit.
  const LAZY_WORKSPACES = { todoWorkspace: true, calendarWorkspace: true, externalResources: true };
  let lazyManifest = null;
  let lazyBundlePromise = null;
  let lazyBundleReady = false;
  const loadedScripts = new Set();

  function readLazyManifest() {
    if (lazyManifest) return lazyManifest;
    const doc = getDocument();
    const node = doc && doc.getElementById ? doc.getElementById('lazyScriptManifest') : null;
    if (!node || !node.textContent) { lazyManifest = { scripts: [] }; return lazyManifest; }
    try { lazyManifest = JSON.parse(node.textContent) || { scripts: [] }; }
    catch (_) { lazyManifest = { scripts: [] }; }
    if (!Array.isArray(lazyManifest.scripts)) lazyManifest = { scripts: [] };
    return lazyManifest;
  }

  function currentAssetVersion() {
    const doc = getDocument();
    const script = doc && doc.querySelector ? doc.querySelector('script[src*="js/main.js"]') : null;
    const match = script && script.src ? /[?&]v=([^&]+)/.exec(script.src) : null;
    return match ? match[1] : '';
  }

  function loadScriptAsync(path) {
    // A failed fetch midway through the list must not reinitialize earlier
    // tools when the user repairs the offline package and reopens the panel.
    if (loadedScripts.has(path)) return Promise.resolve();
    const doc = getDocument();
    return new Promise((resolve, reject) => {
      const script = doc.createElement('script');
      const version = currentAssetVersion();
      script.src = version ? path + '?v=' + version : path;
      script.async = false; // keep the manifest order for classic scripts
      script.onload = () => { loadedScripts.add(path); resolve(); };
      script.onerror = () => reject(new Error('无法加载 ' + path));
      (doc.head || doc.body).appendChild(script);
    });
  }

  function ensureLazyWorkspaceBundle() {
    if (lazyBundlePromise) return lazyBundlePromise;
    const scripts = readLazyManifest().scripts;
    if (!scripts.length) { lazyBundleReady = true; return Promise.resolve(); }
    lazyBundlePromise = scripts.reduce((chain, path) => chain.then(() => loadScriptAsync(path)), Promise.resolve())
      .then(() => {
        lazyBundleReady = true;
        // The installer binds on connect; re-bind now that its script exists.
        if (typeof global.rebindResourceInstaller === 'function') global.rebindResourceInstaller();
      })
      .catch(error => { lazyBundlePromise = null; throw error; });
    return lazyBundlePromise;
  }

  function workspacePanelFor(id) {
    const section = byId(id);
    return section && section.closest ? section.closest('[data-workspace-panel]') : null;
  }

  function setWorkspaceBusy(panel, busy) {
    if (!panel) return;
    let hint = panel.querySelector ? panel.querySelector('.workspace-loading-hint') : null;
    if (busy) {
      if (!hint) {
        const doc = getDocument();
        hint = doc.createElement('p');
        hint.className = 'workspace-loading-hint';
        hint.setAttribute('role', 'status');
        hint.textContent = '正在加载工作区工具…';
        hint.style.cssText = 'margin:0 0 14px;padding:10px 12px;border:1px dashed var(--border-color);border-radius:8px;background:var(--surface-soft);color:var(--muted-color);font-size:13px;';
        panel.insertBefore(hint, panel.firstChild);
      }
      hint.hidden = false;
      if ('inert' in panel) panel.inert = true;
    } else {
      if (hint) hint.hidden = true;
      if ('inert' in panel) panel.inert = false;
    }
  }

  function refreshWorkspace(id) {
    if (id === 'todoWorkspace' && global.TodoCalendar) {
      global.TodoCalendar.previewGeometry();
      if (typeof global.TodoCalendar.render === 'function') global.TodoCalendar.render();
      global.ExternalResourceInstaller?.probeTodoCounts?.();
    }
    if (id === 'externalResources' && global.ExternalResourceEditor) global.ExternalResourceEditor.ensureReady();
    if (id === 'imageWorkspace' && global.CanvasView) global.CanvasView.refresh();
  }

  function ensureWorkspaceTools(id) {
    if (!workspaceAvailable(id)) return;
    if (!LAZY_WORKSPACES[id]) { refreshWorkspace(id); return; }
    if (lazyBundleReady) { refreshWorkspace(id); return; }
    setWorkspaceBusy(workspacePanelFor(id), true);
    ensureLazyWorkspaceBundle()
      .then(() => {
        for (const workspaceId of Object.keys(LAZY_WORKSPACES)) setWorkspaceBusy(workspacePanelFor(workspaceId), false);
        if (workspaceAvailable(id)) refreshWorkspace(id);
      })
      .catch(error => {
        setWorkspaceBusy(workspacePanelFor(id), false);
        notify('工作区工具加载失败，请联网重试或在「设备连接 → 离线使用」补齐资源。' + error.message, true);
      });
  }

  function initNavigation() {
    if (navigationInitialized) return;
    const nav = byId('workspaceNav');
    if (!nav || !nav.querySelectorAll) return;
    const items = Array.from(nav.querySelectorAll('a[href^="#"]')).map(link => {
      let id;
      try { id = decodeURIComponent(link.getAttribute('href').slice(1)); } catch (_) { return null; }
      const section = byId(id);
      const panel = section && section.closest('[data-workspace-panel]');
      return panel ? { link, section, panel, id } : null;
    }).filter(Boolean);
    if (!items.length) return;
    navigationInitialized = true;
    const viewport = byId('workspaceViewport');
    const documentFlow = () => {
      if (!viewport || typeof global.getComputedStyle !== 'function') return false;
      return global.getComputedStyle(viewport).overflowY === 'visible';
    };
    const scrollToTop = () => {
      if (documentFlow()) {
        try { global.scrollTo({ top: 0, behavior: 'auto' }); } catch (_) { if (typeof global.scrollTo === 'function') global.scrollTo(0, 0); }
        return;
      }
      if (viewport) viewport.scrollTop = 0;
    };
    const scrollPositions = new Map();
    const pagePositions = new Map();
    const visual = global.visualViewport;
    const keyboard = () => {
      const doc = getDocument();
      const typing = doc.activeElement?.matches?.('input,textarea,[contenteditable=true]');
      setClass(doc.body, 'soft-keyboard', !!typing && global.innerHeight - visual.height > 120);
    };
    if (visual?.addEventListener) {
      visual.addEventListener('resize', keyboard);
      getDocument().addEventListener('focusin', keyboard);
      getDocument().addEventListener('focusout', () => global.setTimeout(keyboard, 0));
    }
    let activeId = null;
    const activate = (id, focus = false) => {
      const requested = items.find(item => item.id === id);
      const current = requested && workspaceAvailable(requested.id)
        ? requested : items.find(item => workspaceAvailable(item.id));
      if (!current) return;
      if (requested && requested !== current && global.history?.replaceState) {
        global.history.replaceState(global.history.state, '', '#' + current.id);
      }
      const changed = activeId !== current.id;
      if (changed && viewport && activeId) {
        if (documentFlow()) pagePositions.set(activeId, global.scrollY || 0);
        else scrollPositions.set(activeId, viewport.scrollTop);
      }
      // Keep every panel mounted: Bluetooth, transfers and editor state stay alive.
      for (const item of items) {
        const selected = item === current;
        item.panel.hidden = !selected;
        setClass(item.link, 'active', selected);
        if (item.link.setAttribute && selected) item.link.setAttribute('aria-current', 'page');
        else if (item.link.removeAttribute) item.link.removeAttribute('aria-current');
      }
      activeId = current.id;
      if (viewport && changed) {
        if (documentFlow()) {
          const top = pagePositions.get(activeId);
          if (top && global.scrollTo) global.scrollTo({ top, behavior: 'instant' });
          else scrollToTop();
        }
        else viewport.scrollTop = scrollPositions.get(activeId) || 0;
      }
      ensureWorkspaceTools(current.id);
      if (focus && typeof current.section.focus === 'function') {
        current.section.focus({ preventScroll: true });
        if (viewport) scrollToTop();
      }
    };
    const activateHash = () => {
      let hash = '';
      try { hash = decodeURIComponent((global.location && global.location.hash || '').slice(1)); } catch (_) { }
      const [workspaceId, step] = hash.split('/');
      const target = byId(workspaceId);
      const panel = target && target.closest('[data-workspace-panel]');
      const current = items.find(item => item.panel === panel);
      activate(current ? current.id : items[0].id);
      if (current && workspaceAvailable(current.id) && current.id === 'externalResources' && step && resourceStepSelect) resourceStepSelect(step);
    };
    const navigate = (event, item, focus = false) => {
      if (event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (!workspaceAvailable(item.id)) { activate(item.id, focus); return; }
      const hash = '#' + item.id;
      if (global.location.hash !== hash) {
        // Change the URL without navigating or running the page initialization again.
        global.history.pushState(global.history.state, '', hash);
      }
      if (activeId === item.id && !focus) scrollToTop();
      activate(item.id, focus);
    };
    items.forEach(item => {
      item.link.setAttribute('aria-controls', item.panel.id);
      item.link.addEventListener('click', event => navigate(event, item));
      item.link.addEventListener('keydown', event => {
        const available = items.filter(candidate => workspaceAvailable(candidate.id));
        const index = available.indexOf(item);
        if (index < 0) return;
        let next = null;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = available[(index + 1) % available.length].link;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = available[(index - 1 + available.length) % available.length].link;
        else if (event.key === 'Home') next = available[0].link;
        else if (event.key === 'End') next = available[available.length - 1].link;
        if (!next) return;
        event.preventDefault();
        next.focus();
      });
    });
    const doc = getDocument();
    const skipLink = doc.querySelector('.skip-link');
    if (skipLink) skipLink.addEventListener('click', event => navigate(event, items[0], true));
    // Shortcuts such as the quick-start cards reuse the same workspace switcher.
    for (const trigger of doc.querySelectorAll('[data-workspace-link]')) {
      const target = items.find(item => item.id === trigger.getAttribute('data-workspace-link'));
      if (target) trigger.addEventListener('click', event => navigate(event, target));
    }
    refreshNavigation = () => {
      for (const item of items) item.link.hidden = !workspaceAvailable(item.id);
      for (const trigger of doc.querySelectorAll('[data-workspace-link]'))
        trigger.hidden = !workspaceAvailable(trigger.getAttribute('data-workspace-link'));
      if (activeId && !workspaceAvailable(activeId)) {
        const active = items.find(item => item.id === activeId);
        const focusMoved = active?.panel.contains?.(doc.activeElement) || active?.link === doc.activeElement;
        activate(activeId, !!focusMoved);
      }
    };
    refreshNavigation();
    activateHash();
    if (global.addEventListener) {
      global.addEventListener('hashchange', activateHash);
      global.addEventListener('popstate', activateHash);
    }
  }

  function initResourceSteps() {
    const doc = getDocument();
    const list = doc.querySelector ? doc.querySelector('[data-resource-tablist]') : null;
    if (!list || !list.querySelectorAll) return;
    const tabs = Array.from(list.querySelectorAll('[data-resource-tab]'));
    if (!tabs.length) return;
    const panels = tabs.map(tab => byId(tab.getAttribute('aria-controls'))).filter(Boolean);
    const viewport = byId('workspaceViewport');
    const stepsBar = list.closest ? list.closest('.resource-steps') : null;
    const documentFlow = () => {
      if (!viewport || typeof global.getComputedStyle !== 'function') return false;
      return global.getComputedStyle(viewport).overflowY === 'visible';
    };
    // Desktop scrolls the inner viewport; phones scroll the document, so the
    // new step panel has to be brought out from under the sticky step bar.
    const scrollToStep = panel => {
      if (!panel || !panel.getBoundingClientRect) return;
      if (!documentFlow()) {
        if (viewport) viewport.scrollTop = 0;
        return;
      }
      if (typeof global.scrollTo !== 'function') return;
      const rect = panel.getBoundingClientRect();
      if (!rect.height) return;
      const barHeight = stepsBar && stepsBar.getBoundingClientRect ? stepsBar.getBoundingClientRect().height : 0;
      const top = rect.top + (global.scrollY || 0) - barHeight - 12;
      try { global.scrollTo({ top: Math.max(0, top), behavior: 'auto' }); }
      catch (_) { global.scrollTo(0, Math.max(0, top)); }
    };
    const activate = (tab, focus = false, scroll = true) => {
      for (const item of tabs) {
        const selected = item === tab;
        if (item.setAttribute) item.setAttribute('aria-selected', String(selected));
        item.tabIndex = selected ? 0 : -1;
      }
      const panel = byId(tab.getAttribute('aria-controls'));
      for (const item of panels) item.hidden = item !== panel;
      if (scroll) scrollToStep(panel);
      if (focus && typeof tab.focus === 'function') {
        // preventScroll keeps the panel top in place after the focus change.
        try { tab.focus({ preventScroll: true }); } catch (_) { tab.focus(); }
      }
    };
    const selectStep = (step, focus = false, updateHash = false) => {
      const tab = tabs.find(item => item.getAttribute('data-resource-tab') === step);
      if (!tab) return;
      activate(tab, focus);
      if (updateHash && global.history && typeof global.history.replaceState === 'function') {
        const hash = '#externalResources/' + step;
        if (global.location.hash !== hash) global.history.replaceState(global.history.state, '', hash);
      }
    };
    resourceStepSelect = step => selectStep(step);
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectStep(tab.getAttribute('data-resource-tab'), false, true));
      tab.addEventListener('keydown', event => {
        let next = null;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = tabs[(index + 1) % tabs.length];
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = tabs[(index - 1 + tabs.length) % tabs.length];
        else if (event.key === 'Home') next = tabs[0];
        else if (event.key === 'End') next = tabs[tabs.length - 1];
        if (!next) return;
        event.preventDefault();
        // Keep the deep link in sync and hand focus to the newly selected tab.
        selectStep(next.getAttribute('data-resource-tab'), true, true);
      });
    });
    for (const trigger of doc.querySelectorAll('[data-resource-goto]')) {
      trigger.addEventListener('click', () => selectStep(trigger.getAttribute('data-resource-goto'), true, true));
    }
    const initial = tabs.find(tab => tab.getAttribute('aria-selected') === 'true') || tabs[0];
    activate(initial, false, false);
  }

  let canvasViewInitialized = false;
  let resourceStepSelect = null;

  function initCanvasView() {
    if (canvasViewInitialized) return;
    const doc = getDocument();
    const canvas = byId('canvas');
    const stage = canvas && canvas.closest ? canvas.closest('.canvas-stage') : null;
    if (!doc || !canvas || !stage) return;
    canvasViewInitialized = true;
    const container = canvas.closest('.canvas-container') || canvas.parentNode;
    const zoomValue = byId('canvasZoomValue');
    const dimensions = byId('canvasDimensions');
    const emptyHint = byId('canvasEmptyHint');
    const zoomIn = byId('canvasZoomIn');
    const zoomOut = byId('canvasZoomOut');
    const zoomFit = byId('canvasZoomFit');
    const MIN_PERCENT = 10;
    const MAX_PERCENT = 200;
    const STEP = 10;
    const state = { mode: 'auto', percent: 100 };
    let cropMode = false;
    let lastApplied = '';
    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    const availableWidth = () => Math.max(120, stage.clientWidth || 0);
    const apply = () => {
      if (!canvas.width || !stage.clientWidth) return;
      const fitPercent = availableWidth() / canvas.width * 100;
      let percent;
      if (state.mode === 'auto') {
        percent = clamp(fitPercent, 5, 100);
      } else if (state.mode === 'fit') {
        percent = clamp(fitPercent, 5, MAX_PERCENT);
      } else {
        percent = clamp(state.percent, MIN_PERCENT, MAX_PERCENT);
      }
      state.percent = percent;
      const displayWidth = Math.max(1, Math.round(canvas.width * percent / 100));
      const key = `${displayWidth}:${Math.round(percent)}`;
      if (key !== lastApplied) {
        lastApplied = key;
        canvas.style.width = displayWidth + 'px';
        canvas.style.height = 'auto';
        canvas.style.maxWidth = 'none';
        canvas.style.imageRendering = percent > 100 ? 'pixelated' : '';
      }
      if (typeof global.refreshCanvasSelectionOverlay === 'function') global.refreshCanvasSelectionOverlay();
      if (emptyHint) {
        emptyHint.style.left = `${canvas.offsetLeft}px`;
        emptyHint.style.top = `${canvas.offsetTop}px`;
        emptyHint.style.width = `${displayWidth}px`;
        emptyHint.style.height = `${canvas.offsetHeight}px`;
        emptyHint.style.right = 'auto';
        emptyHint.style.bottom = 'auto';
        emptyHint.dataset.compact = displayWidth < 260 ? 'true' : 'false';
      }
      if (zoomValue) zoomValue.textContent = `${Math.round(percent)}%`;
      if (dimensions) dimensions.textContent = `${canvas.width} × ${canvas.height} px`;
      if (zoomIn) zoomIn.disabled = cropMode || percent >= MAX_PERCENT - 0.5;
      if (zoomOut) zoomOut.disabled = cropMode || percent <= MIN_PERCENT + 0.5;
      if (zoomFit) zoomFit.disabled = cropMode || state.mode === 'fit';
    };
    const setZoom = percent => {
      state.mode = 'manual';
      state.percent = clamp(percent, MIN_PERCENT, MAX_PERCENT);
      apply();
    };
    const fit = () => {
      state.mode = 'fit';
      apply();
    };
    const refreshEmpty = () => {
      if (!emptyHint) return;
      const hasContent = cropMode || (typeof global.canvasHasContent === 'function' && global.canvasHasContent());
      emptyHint.hidden = !!hasContent;
      if (emptyHint.setAttribute) emptyHint.setAttribute('aria-hidden', hasContent ? 'true' : 'false');
    };
    const refresh = () => {
      apply();
      refreshEmpty();
    };
    const syncCropMode = () => {
      const next = !!(container && container.classList && container.classList.contains('crop-mode'));
      if (next === cropMode) return;
      cropMode = next;
      apply();
      refreshEmpty();
    };
    if (zoomIn) zoomIn.addEventListener('click', () => setZoom(state.percent + STEP));
    if (zoomOut) zoomOut.addEventListener('click', () => setZoom(state.percent - STEP));
    if (zoomFit) zoomFit.addEventListener('click', fit);
    if (canvas.addEventListener) {
      canvas.addEventListener('pointerup', () => global.setTimeout(refreshEmpty, 80));
      canvas.addEventListener('touchend', () => global.setTimeout(refreshEmpty, 120), { passive: true });
    }
    const section = canvas.closest ? canvas.closest('.image-section') : null;
    if (section && section.addEventListener) {
      section.addEventListener('click', () => global.setTimeout(refreshEmpty, 150));
    }
    const input = byId('imageFile');
    if (input && input.addEventListener) input.addEventListener('change', () => global.setTimeout(refreshEmpty, 400));
    if (typeof global.ResizeObserver === 'function') {
      new global.ResizeObserver(() => { if (state.mode !== 'manual') apply(); }).observe(stage);
    }
    if (typeof global.MutationObserver === 'function') {
      // Only a real canvas resize should reset the zoom mode. Undo/redo and
      // overlays may re-assign width/height with identical values, so compare.
      let lastSize = `${canvas.width}x${canvas.height}`;
      new global.MutationObserver(() => {
        const size = `${canvas.width}x${canvas.height}`;
        if (size === lastSize) return;
        lastSize = size;
        state.mode = 'auto';
        apply();
      }).observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
      new global.MutationObserver(syncCropMode)
        .observe(container, { attributes: true, attributeFilter: ['class'] });
    }
    global.CanvasView = {
      apply, fit, refresh,
      zoomIn: () => setZoom(state.percent + STEP),
      zoomOut: () => setZoom(state.percent - STEP),
    };
    global.setTimeout(refresh, 400);
  }

  function initBackToTop() {
    const button = byId('backToTop');
    const viewport = byId('workspaceViewport');
    if (!button || !button.addEventListener) return;
    const documentFlow = () => !viewport || typeof global.getComputedStyle !== 'function' ||
      global.getComputedStyle(viewport).overflowY === 'visible';
    const currentTop = () => documentFlow()
      ? (typeof global.scrollY === 'number' ? global.scrollY : 0)
      : (viewport ? viewport.scrollTop : 0);
    const update = () => { button.hidden = currentTop() < 320; };
    global.addEventListener('scroll', update, { passive: true });
    if (viewport) viewport.addEventListener('scroll', update, { passive: true });
    button.addEventListener('click', () => {
      const reduceMotion = typeof global.matchMedia === 'function' && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const behavior = reduceMotion ? 'auto' : 'smooth';
      if (documentFlow()) {
        try { global.scrollTo({ top: 0, behavior }); } catch (_) { global.scrollTo(0, 0); }
      } else if (viewport) {
        try { viewport.scrollTo({ top: 0, behavior }); } catch (_) { viewport.scrollTop = 0; }
      }
    });
    update();
  }

  function validateImageFile(file) {
    if (!file) return '未选择图片，请先选择一个图片文件。';
    if (file.size === 0) return '图片文件为空，请重新选择图片。';
    const extensionValid = /\.(png|jpe?g|bmp|webp)$/i.test(file.name || '');
    const mimeValid = /^image\/(png|jpe?g|bmp|x-ms-bmp|webp)$/i.test(file.type || '');
    if ((!file.type && !extensionValid) || (file.type && !mimeValid)) {
      return '图片格式不支持，请选择 PNG、JPG、BMP 或 WebP 文件。';
    }
    return '';
  }

  function refreshImageFileName() {
    const input = byId('imageFile');
    const file = input && input.files && input.files[0];
    setText('imageFileName', file ? file.name : '尚未选择图片');
  }

  // Keep original files separate from the editable canvas. Serialize changes
  // in IndexedDB so another tab disabling history also stops subsequent saves.
  let rememberImage = null;
  function initRecentImages(acceptFile) {
    const panel = byId('recentImages'), toggle = byId('keepRecentImages');
    const clear = byId('clearRecentImages'), list = byId('recentImageList');
    if (!panel?.addEventListener || !list?.replaceChildren) return;
    const limit = 24 * 1024 * 1024;
    const status = message => setText('recentImageStatus', message);
    let database;
    function open() {
      if (!database) database = new Promise((resolve, reject) => {
        const request = global.indexedDB.open('epd.recentImages', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('history');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); database = null; };
          resolve(db);
        };
      });
      return database;
    }

    function render({ enabled, items }, message) {
      toggle.disabled = false;
      toggle.checked = enabled;
      clear.disabled = !items.length;
      status(message || (enabled && !items.length ? '导入图片后可在这里重新载入。' : ''));
      list.replaceChildren();
      for (const { file, thumbnail } of items) {
        const button = getDocument().createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        const img = getDocument().createElement('img');
        img.src = thumbnail;
        img.alt = '';
        const name = getDocument().createElement('span');
        name.textContent = file.name;
        button.title = file.name;
        button.append(img, name);
        button.addEventListener('click', () => {
          if (inCropMode(byId('canvas'))) return notify('请先完成或取消裁剪。');
          if (global.confirm('重新载入这张原图会替换当前底图，保留现有文字和画笔。继续吗？'))
            acceptFile(file, 'recent');
        });
        list.appendChild(button);
      }
    }

    async function update(action, file, image, message) {
      try {
        const db = await open();
        const tx = db.transaction('history', action === 'read' ? 'readonly' : 'readwrite');
        const store = tx.objectStore('history');
        const request = store.get('recent');
        let state;
        tx.oncomplete = () => render(state, message);
        tx.onabort = () => {
          const failure = '最近图片操作失败，请检查浏览器存储空间。';
          if (action !== 'read') update('read', null, null, failure);
          else status(failure);
        };
        request.onsuccess = () => {
          state = request.result || { enabled: false, items: [] };
          if (action === 'read') return;
          if (action === 'add') {
            if (!state.enabled) return;
            if (file.size > limit) {
              message = '原图大于 24 MiB，未加入最近图片。';
              return;
            }
            const thumb = getDocument().createElement('canvas');
            const scale = Math.min(1, 200 / image.width, 150 / image.height);
            thumb.width = Math.max(1, Math.round(image.width * scale));
            thumb.height = Math.max(1, Math.round(image.height * scale));
            thumb.getContext('2d').drawImage(image, 0, 0, thumb.width, thumb.height);
            const thumbnail = thumb.toDataURL('image/png');
            state.items = state.items.filter(item => item.file.name !== file.name ||
              item.file.size !== file.size || item.thumbnail !== thumbnail);
            state.items.unshift({ file, thumbnail });
            let bytes = 0;
            state.items = state.items.slice(0, 5).filter(item => {
              if (bytes + item.file.size > limit) return false;
              bytes += item.file.size;
              return true;
            });
          } else {
            if (action !== 'clear') state.enabled = action === 'enable';
            if (!state.enabled || action === 'clear') state.items = [];
          }
          store.put(state, 'recent');
        };
      } catch (_) {
        database = null;
        toggle.disabled = clear.disabled = true;
        status('此浏览器无法使用最近图片，仍可正常导入和编辑。');
      }
    }
    panel.addEventListener('toggle', () => { if (panel.open) update('read'); });
    toggle.addEventListener('change', () => {
      if (!toggle.checked && !clear.disabled && !global.confirm('关闭并清空最近图片？当前画布不受影响。')) {
        toggle.checked = true;
        return;
      }
      toggle.disabled = true;
      update(toggle.checked ? 'enable' : 'disable');
    });
    clear.addEventListener('click', () => {
      if (global.confirm('清空最近图片？当前画布不受影响。')) update('clear');
    });
    rememberImage = (file, image) => update('add', file, image);
  }

  function initImageDrop() {
    const zone = byId('imageDropZone');
    const input = byId('imageFile');
    if (!input) return;
    if (input.addEventListener) input.addEventListener('change', refreshImageFileName);
    refreshImageFileName();
    const acceptFile = (file, source) => {
      const validationError = validateImageFile(file);
      if (validationError) { notify(validationError, true); return false; }
      try {
        const transfer = new global.DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
        if (!input.files || !input.files[0]) throw new Error('FileList assignment failed');
      } catch (_) {
        notify('当前浏览器无法接收该图片，请点击“选择图片”载入文件。', true);
        return false;
      }
      refreshImageFileName();
      if (typeof global.updateImage === 'function') global.updateImage();
      global.setTimeout(() => { if (global.CanvasView) global.CanvasView.refresh(); }, 400);
      if (source === 'paste') notify('已从剪贴板粘贴图片。');
      return true;
    };
    initRecentImages(acceptFile);
    // Ctrl+V on the image workspace loads a screenshot/bitmap from the clipboard.
    const doc = getDocument();
    if (doc && doc.addEventListener) {
      doc.addEventListener('paste', event => {
        const workspace = byId('imageWorkspace');
        if (!workspace || workspace.hidden) return;
        const target = event.target;
        if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
        const data = event.clipboardData;
        if (!data || !data.items) return;
        let file = null;
        for (let i = 0; i < data.items.length; i++) {
          const item = data.items[i];
          if (item.kind === 'file' && item.type && item.type.indexOf('image/') === 0) {
            file = item.getAsFile();
            if (file) break;
          }
        }
        if (!file) return;
        event.preventDefault();
        acceptFile(file, 'paste');
      });
    }
    if (!zone || !zone.addEventListener) return;
    let dragDepth = 0;
    zone.addEventListener('dragenter', event => {
      event.preventDefault();
      dragDepth++;
      setClass(zone, 'is-dragging', true);
    });
    zone.addEventListener('dragover', event => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('dragleave', event => {
      event.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) setClass(zone, 'is-dragging', false);
    });
    zone.addEventListener('drop', event => {
      event.preventDefault();
      dragDepth = 0;
      setClass(zone, 'is-dragging', false);
      const files = event.dataTransfer && event.dataTransfer.files;
      if (!files || files.length !== 1) {
        notify('每次请选择一张图片进行编辑。', true);
        return;
      }
      acceptFile(files[0], 'drop');
    });
  }

  function saveDownload(href, filename, revoke) {
    const doc = getDocument();
    const link = doc.createElement('a');
    link.href = href;
    link.download = filename;
    if (doc.body && doc.body.appendChild) doc.body.appendChild(link);
    link.click();
    if (typeof link.remove === 'function') link.remove();
    else if (link.parentNode) link.parentNode.removeChild(link);
    if (revoke) global.setTimeout(() => global.URL.revokeObjectURL(href), 1000);
  }

  function downloadBlob(blob, filename) {
    const url = global.URL.createObjectURL(blob);
    try { saveDownload(url, filename, true); }
    catch (error) { global.URL.revokeObjectURL(url); throw error; }
  }

  function exportClockDrift() {
    if (!getDocument()?.body?.classList?.contains('debug-mode')) return;
    try {
      const report = global.ClockDrift.exportReport();
      if (!report.devices.length) return notify('暂无走时数据可导出。');
      downloadBlob(new global.Blob([JSON.stringify(report, null, 2)], {type: 'application/json;charset=utf-8'}),
        'epd-clock-drift-' + report.exportedAt.replace(/[:.]/g, '-') + '.json');
      notify('已导出 ' + report.devices.length + ' 台设备的走时数据。' +
        (report.storageError ? '本地存储异常，数据可能不完整。' : ''));
    } catch (_) { notify('走时数据导出失败，请重试。', true); }
  }

  function exportDiagnostics() {
    if (!global.confirm('诊断文件会包含设备状态、资源版本和本页最近的连接日志。日志可能含设备名称或个人内容，分享前请检查。仅下载到本机。')) return;
    const text = id => byId(id)?.innerText?.trim() || byId(id)?.textContent?.trim() || '—';
    const logs = Array.from(byId('log')?.children || [], line => line.textContent);
    const timestamp = new Date().toISOString();
    const lines = ['墨水屏控制台 · ' + timestamp, text('connectionLabel'),
      '设备类型 ' + text('firmwareProfile'), '固件 ' + text('firmwareVersion'),
      '电压 ' + text('batteryVoltage'), '蓝牙可用长度设置 ' + (byId('mtusize')?.value || '—'),
      'Web Bluetooth ' + (supportsBluetooth() ? '可用' : '不可用'),
      '屏幕常亮接口 ' + (global.navigator?.wakeLock ? '支持' : '不可用'),
      '窗口 ' + global.innerWidth + ' × ' + global.innerHeight,
      '', text('deviceResourceVersions'), '', '最近的连接日志', ...logs.slice(-200)];
    try {
      downloadBlob(new global.Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }),
        'epd-diagnostics-' + timestamp.replace(/[:.]/g, '-') + '.txt');
      notify('已导出诊断文件。');
    } catch (_) { notify('诊断导出失败，请重试。', true); }
  }

  function exportLog() {
    const log = byId('log');
    const lines = log && log.children ? Array.from(log.children).map(line => line.textContent).join('\n') : '';
    const text = lines || log && (log.innerText || log.textContent) || '';
    if (!text.trim()) { notify('暂无日志可导出。'); return; }
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      downloadBlob(new global.Blob(['\uFEFF' + text + '\n'], { type: 'text/plain;charset=utf-8' }), `epd-log-${timestamp}.txt`);
      notify('日志已导出。');
    } catch (_) { notify('日志导出失败，请重试。', true); }
  }

  function inCropMode(canvas) {
    const container = canvas && canvas.closest ? canvas.closest('.canvas-container') : null;
    return !!(container && container.classList && container.classList.contains('crop-mode'));
  }

  function downloadPreview() {
    const canvas = byId('canvas');
    if (!canvas || !canvas.width || !canvas.height) { notify('画布未准备好，请稍后重试。', true); return; }
    if (inCropMode(canvas)) {
      notify('请先完成图片裁剪，再下载预览。');
      return;
    }
    const filename = `epd-preview-${canvas.width}x${canvas.height}.png`;
    try {
      if (typeof global.prepareCanvasExport === 'function' && global.prepareCanvasExport() === false) return;
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(blob => {
          if (!blob) { notify('预览导出失败，请重试。', true); return; }
          try { downloadBlob(blob, filename); notify('预览已下载。'); }
          catch (_) { notify('预览导出失败，请重试。', true); }
        }, 'image/png');
      } else {
        saveDownload(canvas.toDataURL('image/png'), filename, false);
        notify('预览已下载。');
      }
    } catch (_) { notify('预览导出失败，请重试。', true); }
  }

  function resetImageAdjustments() {
    for (const [id, value] of [['ditherAlg', 'floydSteinberg'], ['ditherStrength', '1.0'], ['ditherContrast', '1.2']]) {
      const control = byId(id);
      if (control) control.value = value;
    }
    global.rememberImageAdjustments?.();
    setText('ditherStrengthValue', '1.0');
    setText('ditherContrastValue', '1.2');
    const canvas = byId('canvas');
    if (canvas && inCropMode(canvas)) {
      global.syncImageAdjustmentControls?.();
      notify('调整参数已恢复默认值，完成裁剪后应用。');
      return;
    }
    if (typeof global.applyDither === 'function') global.applyDither();
    notify('图片调整已恢复默认值。');
  }

  function initOfflinePackage() {
    const panel = byId('offlinePanel'), download = byId('offlineDownload'), check = byId('offlineCheck');
    if (!panel?.addEventListener || !download || !check || !currentAssetVersion()) return;
    const progress = byId('offlineProgress'), missing = byId('offlineMissing'), files = byId('offlineFiles');
    const status = text => setText('offlineStatus', text);
    const sw = global.navigator?.serviceWorker;
    if (!sw || !global.MessageChannel || global.location?.protocol === 'file:') {
      status('离线包需要支持 Service Worker 的浏览器，请通过 HTTPS 或本机地址访问。');
      return;
    }
    let running = false, complete = false;
    const network = () => {
      const offline = global.navigator.onLine === false;
      setText('offlineNetwork', offline ? '当前离线' : '当前在线');
      check.disabled = running || !sw.controller;
      download.disabled = check.disabled || offline || complete;
    };
    function run(repair) {
      if (running || !sw.controller) return;
      running = true;
      network();
      missing.hidden = true;
      progress.hidden = true;
      status(repair ? '正在检查并补齐离线资源…' : '正在检查本地缓存…');
      const channel = new global.MessageChannel();
      let timer;
      const finish = message => {
        global.clearTimeout(timer);
        channel.port1.close();
        running = false;
        progress.hidden = true;
        status(message);
        network();
      };
      const resetTimer = () => {
        global.clearTimeout(timer);
        timer = global.setTimeout(() => finish('离线服务未响应，请更新页面后重试。'), 22000);
      };
      channel.port1.onmessage = ({ data }) => {
        if (data.error) return finish(data.error);
        if (data.checked) {
          progress.max = data.total;
          progress.value = data.checked;
          progress.hidden = false;
          resetTimer();
          return;
        }
        const count = data.missing.length;
        const ready = count ? '缺少 ' + count + ' 项，联网后可补齐' : '离线资源已齐备';
        files.replaceChildren();
        for (const path of data.missing) {
          const li = getDocument().createElement('li');
          li.textContent = path.split('?')[0].slice(2);
          files.appendChild(li);
        }
        missing.hidden = !count;
        complete = !count && data.saved;
        download.textContent = complete ? '离线包已保存' : count ? '下载并补齐离线包' : '保存离线包';
        finish(ready + ' · ' + (data.total - count) + '/' + data.total +
          ' · 文件共 ' + (data.bytes / 1048576).toFixed(2) + ' MiB · 版本 ' + data.version);
      };
      resetTimer();
      try {
        sw.controller.postMessage({ type: 'OFFLINE_PACKAGE', version: currentAssetVersion(), repair }, [channel.port2]);
      } catch (_) { finish('暂时无法访问离线服务，请刷新页面后重试。'); }
    }
    const refresh = () => {
      network();
      if (!sw.controller) status('离线服务尚未就绪，请联网后刷新页面。');
      else if (panel.open) run(false);
    };
    panel.addEventListener('toggle', refresh);
    download.addEventListener('click', () => run(true));
    check.addEventListener('click', () => run(false));
    sw.addEventListener('controllerchange', refresh);
    global.addEventListener('online', network);
    global.addEventListener('offline', network);
    refresh();
  }

  let serviceWorkerInitialized = false;

  // Register the offline shell ourselves (the page no longer carries an inline
  // registration script) and surface a reload prompt when a new version waits.
  function initServiceWorker() {
    if (serviceWorkerInitialized) return;
    const nav = global.navigator;
    if (!nav || !nav.serviceWorker || typeof global.addEventListener !== 'function') return;
    if (global.location && global.location.protocol === 'file:') return;
    serviceWorkerInitialized = true;
    const doc = getDocument();
    const banner = byId('swUpdateBanner');
    const reloadButton = byId('swUpdateReload');
    const dismissButton = byId('swUpdateDismiss');
    let waitingWorker = null;
    let reloading = false;
    const showBanner = () => { if (banner) banner.hidden = false; };
    const hideBanner = () => { if (banner) banner.hidden = true; };
    const offerUpdate = registration => {
      // A waiting worker only means "update" when this page is already
      // controlled; otherwise it is the first installation.
      if (!registration || !registration.waiting || !nav.serviceWorker.controller) return;
      waitingWorker = registration.waiting;
      showBanner();
    };
    const activateUpdate = () => {
      if (waitingWorker && typeof waitingWorker.postMessage === 'function') {
        reloading = true;
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
        return;
      }
      try { global.location.reload(); } catch (_) { }
    };
    if (reloadButton && reloadButton.addEventListener) reloadButton.addEventListener('click', activateUpdate);
    if (dismissButton && dismissButton.addEventListener) dismissButton.addEventListener('click', hideBanner);
    nav.serviceWorker.addEventListener('controllerchange', () => {
      if (!reloading) return;
      try { global.location.reload(); } catch (_) { }
    });
    const register = () => {
      const options = {};
      try { options.updateViaCache = 'none'; } catch (_) { }
      nav.serviceWorker.register('sw.js', options).then(registration => {
        offerUpdate(registration);
        registration.addEventListener('updatefound', () => {
          const fresh = registration.installing;
          if (!fresh) return;
          fresh.addEventListener('statechange', () => {
            if (fresh.state === 'installed') offerUpdate(registration);
          });
        });
        const checkForUpdate = () => {
          if (doc && doc.visibilityState && doc.visibilityState !== 'visible') return;
          let task = null;
          try { task = registration.update(); } catch (_) { }
          if (task && typeof task.catch === 'function') task.catch(() => { });
        };
        if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', checkForUpdate);
        global.addEventListener('online', checkForUpdate);
        global.setInterval(checkForUpdate, 60 * 60 * 1000);
      }).catch(error => {
        if (!nav.serviceWorker.controller) setText('offlineStatus', '离线服务注册失败，请检查网络和浏览器权限后刷新。');
        if (global.console && console.warn) console.warn('[sw] registration failed', error);
      });
    };
    global.addEventListener('load', register, { once: true });
  }

  function init() {
    if (initialized) return;
    initialized = true;
    initTheme();
    initDevices();
    initResourceSteps();
    initNavigation();
    initImageDrop();
    initCanvasView();
    initBackToTop();
    initServiceWorker();
    initOfflinePackage();
    getDocument()?.addEventListener?.('visibilitychange', () => {
      updateScreenLock();
      scheduleIdleNotice();
    });
    const actions = {
      exportLogButton: exportLog,
      exportDiagnostics: exportDiagnostics,
      exportClockDrift,
      downloadPreviewButton: downloadPreview,
      resetImageAdjustmentsButton: resetImageAdjustments,
    };
    for (const id of Object.keys(actions)) {
      const button = byId(id);
      if (button && button.addEventListener) button.addEventListener('click', actions[id]);
    }
    updateConnection(connectionState);
  }

  global.ConsoleUI = { init, initTheme, rememberDevice, updateConnection, noteActivity, rememberImage: (file, image) => rememberImage?.(file, image), validateImageFile, refreshImageFileName, exportLog, downloadPreview, resetImageAdjustments, ensureLazyWorkspaceBundle };
  const doc = getDocument();
  if (doc) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
