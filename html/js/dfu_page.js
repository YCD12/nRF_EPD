(function () {
  'use strict';

  const DFU_PAGE_HANDOFF_KEY = 'epd_dfu_page_handoff';
  let toastTimer = null;

  function getDfuLog() {
    return document.getElementById('log');
  }

  function showToast(message, duration = 2600) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.innerText = message;
    toast.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.display = 'none';
      toastTimer = null;
    }, duration);
  }

  function getLogLevel(logTXT) {
    const text = String(logTXT || '');
    if (/\[DFU\] (?:written \d+ bytes|(?:init|firmware) transfer complete)/.test(text)) {
      return 'success';
    }
    if (/DFU 失败|失败:|超时|Error|异常|disconnected|断开|所选设备不是|不支持|无法|过大|拒绝/i.test(text)) {
      return 'error';
    }
    if (/固件包已加载|已确认|已读取|transferring init|transferring firmware/i.test(text)) {
      return 'success';
    }
    if (/未确认|等待|重试|回退|兼容|尚未稳定|已取消|已阻止|提示|预检查|电量偏低|未读取到设备电压/i.test(text)) {
      return 'warn';
    }
    return 'info';
  }

  function addLog(logTXT, action = '') {
    const log = getDfuLog();
    if (!log) return;
    const autoFollow = (log.scrollHeight - (log.scrollTop + log.clientHeight)) < 24;
    const now = new Date();
    const time = String(now.getHours()).padStart(2, '0') + ':' +
      String(now.getMinutes()).padStart(2, '0') + ':' +
      String(now.getSeconds()).padStart(2, '0') + '.' +
      String(now.getMilliseconds()).padStart(3, '0') + ' ';

    const logEntry = document.createElement('div');
    const timeSpan = document.createElement('span');
    const level = getLogLevel(logTXT);
    logEntry.className = `log-line log-${level}`;
    timeSpan.className = 'time';
    timeSpan.textContent = time;
    logEntry.appendChild(timeSpan);

    if (action !== '') {
      const actionSpan = document.createElement('span');
      actionSpan.className = 'action';
      actionSpan.innerHTML = action;
      logEntry.appendChild(actionSpan);
    }
    logEntry.appendChild(document.createTextNode(logTXT));
    log.appendChild(logEntry);

    while (log.childNodes.length > 200) {
      log.removeChild(log.firstChild);
    }

    if (autoFollow) {
      log.scrollTop = log.scrollHeight;
    }

    if (level === 'error') console.error('[DFU]', `${time}${action}${logTXT}`);
    else if (level === 'warn') console.warn('[DFU]', `${time}${action}${logTXT}`);
    else console.log('[DFU]', `${time}${action}${logTXT}`);
  }

  function clearLog() {
    const log = getDfuLog();
    if (log) log.innerHTML = '';
  }

  function exportLog() {
    const log = getDfuLog();
    const lines = log ? Array.from(log.children, entry => entry.textContent) : [];
    if (!lines.length) {
      showToast('暂无可导出的升级日志');
      return;
    }
    const now = new Date();
    const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(),
      now.getHours(), now.getMinutes(), now.getSeconds()]
      .map(value => String(value).padStart(2, '0')).join('-');
    const blob = new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `epd-dfu-log-${stamp}.txt`;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('升级日志已导出');
  }

  function shouldProtectLeave() {
    const state = window.getDfuPageState();
    return state.busy || state.hasPendingSession;
  }

  // A lock belongs only to a live write. A late grant after failure must be released.
  let screenLock = null;
  function updateScreenLock(state) {
    const writing = state.busy && state.hasBootloader;
    if (!writing || document.hidden) {
      screenLock?.then(lock => lock?.release()).catch(() => {});
      screenLock = null;
    } else if (!screenLock && navigator.wakeLock?.request) {
      screenLock = navigator.wakeLock.request('screen').catch(() => {
        addLog('无法保持屏幕常亮，升级时请勿锁屏');
      });
    }
  }
  document.addEventListener('visibilitychange', () => {
    const state = window.getDfuPageState();
    if (document.hidden && state.busy && state.hasBootloader) addLog('页面已进入后台，蓝牙可能中断，请返回升级页');
    updateScreenLock(state);
  });

  function renderDfuModeState(state) {
    updateScreenLock(state);
    const { busy, packageReady, hasPendingSession, hasBootloader, expectedName, nameConfirmed, canVerify } = state;
    const switchDisabled = busy || !packageReady || hasPendingSession;
    document.getElementById('dfuSwitchModeButton').disabled = switchDisabled;
    document.getElementById('dfuCompatSwitchButton').disabled = switchDisabled;
    const start = document.getElementById('dfuStartButton');
    start.disabled = busy || !hasPendingSession;
    start.textContent = hasBootloader ? '正在写入'
      : hasPendingSession && !nameConfirmed ? '选择 DfuTarg 并确认' : '选择升级设备';
    const abandon = document.getElementById('dfuAbandonSessionButton');
    abandon.hidden = !hasPendingSession;
    abandon.disabled = busy;
    const recovery = document.getElementById('dfuRecovery');
    recovery.hidden = hasBootloader;
    document.getElementById('dfuManualPickButton').disabled = busy || !packageReady || hasBootloader || nameConfirmed;
    document.getElementById('dfuRecoveryHint').textContent = nameConfirmed
      ? '本次升级已绑定临时名称。若列表尚未显示，请稍后重选；设备恢复正常广播后，可点击「重新选择」后从第 2 步开始。'
      : '中断后保持供电。若看到 DfuTarg 或 EPD-DFU-…，请使用同一 ZIP 在这里重新升级。附近只保留目标设备处于升级模式。若已恢复普通广播，请回第 2 步。';
    document.getElementById('dfuVerifyButton').disabled = busy || !canVerify;
    document.getElementById('dfuSelfCheckButton').disabled = busy;
    document.getElementById('dfuPrnValue').disabled = busy || hasPendingSession;
    document.getElementById('dfuPacketSize').disabled = busy || hasPendingSession;

    document.getElementById('dfuTargetRow').hidden = !nameConfirmed || hasBootloader;
    document.getElementById('dfuTargetName').textContent = expectedName;
    let hint = '切换完成后，点击下方按钮重新授权蓝牙设备。';
    if (hasBootloader) {
      hint = `升级目标 ${state.bootloaderName || '已确认的设备'}。请保持页面在前台，升级期间不要断电。`;
    } else if (hasPendingSession) {
      const name = state.applicationName || '墨水屏';
      hint = nameConfirmed
        ? `原设备 ${name}。打开蓝牙列表并选择下方显示的临时名称。`
        : `原设备 ${name}。请确认附近只留这台设备处于升级模式，再选择 DfuTarg。`;
      hint += ' 默认 Bootloader 约 2 分钟无操作会复位。若已恢复普通广播，点「重新选择」后从第 2 步开始。';
    }
    document.getElementById('dfuPickHint').textContent = hint;
    window.FirstUseGuide?.dfuChanged(state);
  }

  function loadHandoffState() {
    try {
      const raw = sessionStorage.getItem(DFU_PAGE_HANDOFF_KEY);
      sessionStorage.removeItem(DFU_PAGE_HANDOFF_KEY);
      const handoff = raw && JSON.parse(raw);
      return handoff?.source === 'index' && handoff.hadConnectedDevice &&
        Date.now() - handoff.createdAt < 10 * 60 * 1000 ? handoff : null;
    } catch (_) {
      return null;
    }
  }

  function applyHandoffNotice(handoff) {
    if (!handoff?.deviceName) return;
    const notice = document.getElementById('dfuEntryNotice');
    notice.hidden = false;
    notice.textContent = `主界面的设备为 ${handoff.deviceName}。请选择固件包，再在第 2 步确认同一台设备。`;
  }

  function bindPageActions() {
    const backBtn = document.getElementById('dfuBackButton');
    const clearBtn = document.getElementById('dfuClearLogButton');
    const exportBtn = document.getElementById('exportLogButton');
    const abandonBtn = document.getElementById('dfuAbandonSessionButton');
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        const state = window.getDfuPageState();
        if (state.busy) {
          showToast('DFU 升级进行中，请先等待完成或失败后再返回', 3200);
          addLog('已阻止返回主界面：当前 DFU 正在进行中');
          return;
        }
        if (state.hasPendingSession) {
          const confirmed = window.confirm('设备可能已进入升级模式，离开后需重新选包和设备。确定返回主界面吗？');
          if (!confirmed) {
            addLog('已取消返回主界面：保留设备选择');
            return;
          }
        }
        window.FirstUseGuide?.handoff('console');
        window.location.href = 'index.html';
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', clearLog);
    }
    if (exportBtn) {
      exportBtn.addEventListener('click', exportLog);
    }
    if (abandonBtn) {
      abandonBtn.addEventListener('click', () => {
        const state = window.getDfuPageState();
        if (state.busy) {
          showToast('DFU 升级进行中，暂时不能放弃当前会话', 3200);
          addLog('已阻止放弃当前会话：当前 DFU 正在进行中');
          return;
        }
        if (!state.hasPendingSession) {
          showToast('当前未选择设备');
          return;
        }
        const confirmed = window.confirm('这只会清除网页中的设备选择，设备可能仍在升级模式。确定重新选择吗？');
        if (!confirmed) {
          addLog('已取消清除设备选择');
          return;
        }
        if (typeof window.abandonPendingDfuSession === 'function' && window.abandonPendingDfuSession()) {
          renderDfuModeState(window.getDfuPageState());
          showToast('已清除设备选择');
        }
      });
    }
  }

  window.showToast = showToast;
  window.addLog = addLog;
  window.onDfuPageStateChange = renderDfuModeState;

  window.addEventListener('beforeunload', event => {
    if (shouldProtectLeave()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  window.addEventListener('load', () => {
    if (window.ConsoleUI && typeof window.ConsoleUI.initTheme === 'function') {
      window.ConsoleUI.initTheme();
    }
    bindPageActions();
    const handoff = loadHandoffState();
    applyHandoffNotice(handoff);
    window.initDfuPanel(handoff);
  });
})();
