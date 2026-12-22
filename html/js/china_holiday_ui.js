(function (root) {
  'use strict';
  const $ = id => root.document?.getElementById(id);
  let connection = { connected: false, ready: false }, selected = null, fetching = null;
  let syncing = false, checkedConnection = null, sequence = 0, backup = null;
  let compactState = null;
  const cache = new Map();
  let checking = null, suggestion = null, inventoryStale = false;
  function currentYear() {
    return Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date()));
  }
  function clearCheck() {
    checking?.abort();
    checking = suggestion = null;
    if ($('annualUpdates')) $('annualUpdates').hidden = true;
  }
  function openPanel(id) {
    const panel = $(id);
    panel.open = true;
    panel.scrollIntoView?.({ block: 'nearest' });
  }
  async function checkUpdates(inventory) {
    clearCheck();
    $('annualUpdates').hidden = false;
    $('reviewCalendar').hidden = $('reviewHolidays').hidden = true;
    $('holidayCheck').textContent = '';
    if (inventory.error) {
      $('calendarCheck').textContent = '设备日历核对失败，请重新连接。' + inventory.error;
      return;
    }
    const year = currentYear();
    const { missing, different } = root.CalendarSync.availableYears(inventory, year);
    const hints = [];
    if (missing.length) hints.push(`可补充 ${missing.join('、')} 年`);
    if (different.length) hints.push(`${different.join('、')} 年与网页数据不同，请核对自定义内容`);
    $('calendarCheck').textContent = '农历与节气：' + (hints.join('；') || '网页内置数据暂无可更新年份。');
    $('reviewCalendar').hidden = !hints.length;
    $('holidayCheck').textContent = '正在核对放假调休安排…';
    const controller = new AbortController();
    checking = controller;
    const results = await root.ChinaHolidays.checkYears([year, year + 1], { signal: controller.signal });
    if (checking !== controller) return;
    checking = null;
    const notices = [];
    for (const [i, result] of results.entries()) {
      const y = year + i;
      if (result.status === 'rejected') {
        const unavailable = result.reason?.notFound || result.reason?.unpublished;
        notices.push(`${y} 年${unavailable ? '暂无已发布数据' : '在线核对失败'}`);
        continue;
      }
      const { table } = result.value;
      if (!inventory.covers(y)) {
        notices.push(`${y} 年已有安排，请先补齐农历与节气`);
      } else if (inventory.matchesHoliday(table)) {
        notices.push(`${y} 年已有安排`);
      } else if (y < inventory.holidayYear) {
        notices.push(`设备已保存 ${inventory.holidayYear} 年安排，未建议回退至 ${y} 年`);
      } else {
        notices.push(`${y} 年${inventory.holidayYear === y ? '安排有差异' : '可同步'}`);
        suggestion = result.value;
      }
    }
    if (suggestion) {
      $('reviewHolidays').hidden = false;
      $('reviewHolidays').textContent = `查看 ${suggestion.table.year} 年休班安排`;
      notices.push('同步会替换原年度表');
    }
    $('holidayCheck').textContent = '放假调休：' + notices.join('；') + '。';
  }
  function supported(info = connection) {
    return !!info.supported && (info.capabilities == null || !!(info.capabilities & ((1 << 5) | (1 << 9))));
  }
  function deviceKey(info = connection) { return `${info.generation}:${info.deviceId}`; }
  function renderSummary() {
    const node = $('chinaHolidaySummary'), year = Number($('chinaHolidayYear')?.value);
    if (!node) return;
    const validYear = Number.isInteger(year) && year >= 1900 && year <= 4094;
    let label = !connection.connected ? '未连接 · 可预览' : !connection.ready ? '连接准备中' : !supported() ? '仅可预览' : '待核对';
    let tone = 'neutral';
    if (selected?.table.year === year) label = connection.ready && supported() ? '已获取 · 待核对设备' : '已获取 · 可导出';
    if (compactState?.year === year && (!compactState.device || (connection.connected && compactState.device === deviceKey()))) {
      label = compactState.label; tone = compactState.tone;
    }
    if (tone !== 'error' && selected?.table.year === year && selected.warnings.length) label += ' · 有提醒';
    node.textContent = validYear ? `${year} 年 · ${label}` : '请选择年度';
    node.dataset.state = tone;
  }
  function message(text, error = false, compact = null, scope = 'source') {
    const node = $('chinaHolidayStatus');
    if (node) { node.textContent = text; node.classList.toggle('error', error); }
    if (compact) compactState = { year: Number($('chinaHolidayYear')?.value), label: compact,
      tone: error ? 'error' : ['已同步', '与设备一致'].includes(compact) ? 'success' : 'neutral',
      device: scope === 'device' ? deviceKey() : null };
    renderSummary();
  }
  function controls() {
    const year = Number($('chinaHolidayYear')?.value);
    const valid = selected && selected.table.year === year;
    const validYear = Number.isInteger(year) && year >= 1900 && year <= 4094;
    const busy = syncing || connection.busy;
    if ($('reviewHolidays')) $('reviewHolidays').disabled = busy || !!fetching;
    if ($('chinaHolidayFetch')) $('chinaHolidayFetch').disabled = !validYear || !!fetching || busy;
    if ($('chinaHolidayYear')) $('chinaHolidayYear').disabled = !!fetching || busy;
    if ($('chinaHolidaySync')) $('chinaHolidaySync').disabled = !validYear || !connection.ready || !supported() || busy || !!fetching;
    if ($('chinaHolidayExport')) $('chinaHolidayExport').disabled = !valid;
    if ($('chinaHolidayBackup')) $('chinaHolidayBackup').hidden = !backup;
    const backupInfo = $('chinaHolidayBackupInfo');
    if (backupInfo) {
      backupInfo.hidden = !backup;
      if (backup) backupInfo.textContent = `备份设备：${backup.deviceId || '未知设备'}；原年度：${backup.year ?? '未知'}；版本：${backup.revision ?? '未知'}；生成时间：${new Date(backup.createdAt).toLocaleString()}。` +
        (connection.connected && connection.deviceId !== backup.deviceId ? '此备份与当前设备不同，恢复前请核对设备。' : '备份保留在本页，关闭或刷新前请下载。');
    }
    const warnings = $('chinaHolidayWarnings');
    if (warnings) {
      warnings.hidden = !valid || !selected.warnings.length;
      warnings.textContent = valid ? selected.warnings.join(' ') : '';
    }
    for (const id of ['chinaHolidayOverview', 'chinaHolidayPreview']) if ($(id)) $(id).hidden = !valid;
    renderSummary();
  }
  function render(result) {
    const node = $('chinaHolidayPreview');
    if (!node) return;
    node.textContent = '';
    const text = root.document.createElement('p');
    const rest = result.table.days.filter(row => !row.work).length;
    if ($('chinaHolidayOverview')) $('chinaHolidayOverview').textContent = `${result.table.year} 年：${rest} 条放假、${result.table.days.length - rest} 条补班标记。`;
    text.textContent = `${result.table.year} 年：${rest} 条放假、${result.table.days.length - rest} 条补班。获取时间：${new Date(result.fetchedAt).toLocaleString()}。`;
    node.appendChild(text);
    const source = root.document.createElement('a');
    source.href = result.repository; source.textContent = `数据源：${result.source}`;
    source.target = '_blank'; source.rel = 'noopener noreferrer'; node.appendChild(source);
    result.papers.forEach((url, i) => {
      const link = root.document.createElement('a');
      link.href = url; link.textContent = ` 国务院公告 ${i + 1}`;
      link.target = '_blank'; link.rel = 'noopener noreferrer'; node.appendChild(link);
    });
    const details = root.document.createElement('details'), summary = root.document.createElement('summary');
    summary.textContent = '查看休班日期'; details.appendChild(summary);
    const list = root.document.createElement('p');
    list.textContent = result.table.days.map(row => `${row.date} ${row.work ? '班' : '休'}`).join('；');
    details.appendChild(list); node.appendChild(details);
  }
  async function fetchTable(automatic = false) {
    if (fetching || syncing || connection.busy) return false;
    const year = Number($('chinaHolidayYear')?.value), request = ++sequence;
    const previous = selected;
    if (automatic && cache.has(year)) {
      const result = cache.get(year);
      if (Date.now() - Date.parse(result.fetchedAt) < 3600000) {
        selected = result; render(result); message('已取得年度表；点击“获取并同步”将重新核对数据并写入设备。', false, '已获取 · 待核对设备'); controls(); return true;
      }
    }
    const controller = new AbortController(); fetching = controller; controls();
    message(`正在获取 ${year} 年中国节假日和补班安排…`, false, '获取中…');
    try {
      const result = await root.ChinaHolidays.fetchYear(year, { signal: controller.signal });
      if (request !== sequence) return false;
      selected = result; cache.set(year, result); render(result);
      message(connection.ready ? '数据已获取，核对后点击“获取并同步”。' : '数据已获取；连接设备后可同步，也可导出 JSON。',
        false, connection.ready ? '已获取 · 待核对设备' : '已获取 · 可导出');
      return true;
    } catch (error) {
      if (request === sequence) {
        selected = previous;
        message(`获取失败：${error.message}。设备数据未修改，可重试或使用手动导入。`, true, '获取失败');
      }
      return false;
    } finally {
      if (fetching === controller) fetching = null;
      controls();
    }
  }
  async function saveAnnual(table, owner, progress) {
    const current = connection;
    await root.ConsoleUI?.ensureLazyWorkspaceBundle();
    if (current.generation !== connection.generation || current.deviceId !== connection.deviceId || !connection.ready)
      throw new Error('连接已变化，请重新连接并同步');
    if (owner) root.DeviceOperations.assert(owner);
    if (!root.ExternalResourceInstaller?.saveHolidays) throw new Error('年度表同步模块未加载，请刷新网页后重试');
    return root.ExternalResourceInstaller.saveHolidays(table, owner, {
      progress,
      onBackup(bytes, metadata = {}) {
        if (current.generation !== connection.generation || current.deviceId !== connection.deviceId) throw new Error('连接已变化');
        backup = { bytes: bytes.slice(), deviceId: current.deviceId,
          year: metadata.year, revision: metadata.revision, createdAt: new Date().toISOString() };
        controls();
      },
    });
  }
  async function synchronize() {
    if (syncing || fetching || connection.busy || !connection.ready || !supported() ||
        !selected || selected.table.year !== Number($('chinaHolidayYear')?.value)) return false;
    const current = connection, table = root.ChinaHolidays.validateTable(selected.table);
    syncing = true; controls(); message(`正在核对并同步 ${table.year} 年年度表…`, false, '同步中…', 'device');
    const check = () => {
      if (!connection.connected || connection.generation !== current.generation || connection.deviceId !== current.deviceId)
        throw new Error('连接已变化，请重新连接并同步');
    };
    try {
      let result;
      if (current.capabilities != null && (current.capabilities & (1 << 9))) {
        if (!current.saveHolidayTable) throw new Error('当前网页未接入设备的年度表通道');
        check(); result = await current.saveHolidayTable(table);
        if (result === false) throw new Error('年度表未完成提交和回读核验，请查看连接日志后重试');
        if (result !== true && (!result || typeof result.changed !== 'boolean'))
          throw new Error('设备同步结果尚未确认');
      } else {
        result = await saveAnnual(table, null, text => { check(); message(text, false, '同步中…', 'device'); });
        if (!result || typeof result.changed !== 'boolean' || result.year !== table.year)
          throw new Error('设备同步结果尚未确认');
      }
      check();
      inventoryStale = true;
      if ($('annualUpdates') && !$('annualUpdates').hidden) {
        checking?.abort();
        checking = suggestion = null;
        $('holidayCheck').textContent = `放假调休：${table.year} 年已核验。`;
        $('reviewHolidays').hidden = true;
      }
      message(result?.changed === false ? `${table.year} 年年度表与设备一致，无需重复写入。`
        : `${table.year} 年年度表已同步并回读核验；图片模式保留画面，日历模式更新显示。`,
        false, result?.changed === false ? '与设备一致' : '已同步', 'device');
      root.addLog?.(`中国年度节假日表同步核验完成：${table.year}`);
      return true;
    } catch (error) {
      const changed = !connection.connected || connection.generation !== current.generation || connection.deviceId !== current.deviceId;
      const recovery = error.recoveryIncomplete && backup ? ' 可在“日期明细与更多方式”下载更新前日历备份。' : '';
      message(`同步未完成：${error.message}${recovery}`, true, changed ? '待重新核对' : '同步未完成', changed ? 'source' : 'device'); return false;
    } finally { syncing = false; controls(); }
  }
  async function fetchAndSynchronize() {
    const current = connection;
    if (!current.ready || !supported() || current.busy || fetching || syncing) return false;
    if (!await fetchTable()) return false;
    if (connection.generation !== current.generation || connection.deviceId !== current.deviceId) {
      message('连接已变化，请重新选择同步设备。', true, '待重新核对'); return false;
    }
    return synchronize();
  }
  function download(bytes, name, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type })), link = root.document.createElement('a');
    link.href = url; link.download = name; root.document.body.appendChild(link);
    try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
  function exportTable() {
    if (selected) download(JSON.stringify(selected.table, null, 2) + '\n', `holidays-${selected.table.year}.json`, 'application/json');
  }
  function invalidateDeviceTable() {
    // The active synchronizer performs its own complete verification. Other
    // write paths retire the old result without polling or touching Flash.
    if (!connection.connected) return;
    inventoryStale = true;
    if (syncing) return;
    clearCheck();
    compactState = null;
    message('设备日历数据可能已通过其他入口更改，请重新核对年度表。', false, '待核对', 'device');
  }
  function downloadBackup() {
    if (!backup) return;
    const device = String(backup.deviceId || 'unknown-device').replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = backup.createdAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    download(backup.bytes, `calendar-${device}-${backup.year ?? 'unknown-year'}-v${backup.revision ?? 'unknown'}-${stamp}.ers`, 'application/octet-stream');
  }
  function updateConnection(next) {
    const changed = connection.generation !== next.generation || connection.deviceId !== next.deviceId ||
      connection.connected !== next.connected;
    connection = next;
    if (changed) inventoryStale = false;
    if (!$('chinaHolidayAuto')?.checked) checkedConnection = null;
    if (changed || !$('chinaHolidayAuto')?.checked) clearCheck();
    if (changed && fetching) {
      ++sequence; fetching.abort(); fetching = null;
      message('连接已变化，在线检查已取消；可重新获取年度表。', false, '待重新获取');
    } else if (changed && compactState?.device && !syncing) {
      message('连接已变化，请重新核对年度表；上次同步结果属于之前的连接。', false, '待核对');
    }
    controls();
    if (!next.ready || next.busy || !supported(next) || !$('chinaHolidayAuto')?.checked) return;
    const key = `${next.generation}:${next.deviceId}`;
    if (checkedConnection === key || inventoryStale) return;
    checkedConnection = key;
    if (next.inventory && $('annualUpdates')) void checkUpdates(next.inventory);
    else void fetchTable(true);
  }
  function init() {
    const year = $('chinaHolidayYear');
    if (!year) return;
    if (!year.value) year.value = currentYear();
    $('reviewCalendar')?.addEventListener('click', () => openPanel('calendarDataPanel'));
    $('reviewHolidays')?.addEventListener('click', () => {
      if (!suggestion || connection.busy || fetching || syncing) return;
      selected = suggestion;
      year.value = selected.table.year;
      render(selected);
      message('请核对年度和日期。点击“获取并同步到设备”才会替换原年度表。', false, '可同步', 'device');
      controls();
      openPanel('chinaHolidayPanel');
    });
    // Reuse the Lite form and its handlers. The Full baseline has no such form.
    const manual = $('liteHolidaySettings'), destination = $('chinaHolidayManual');
    if (manual && destination) destination.appendChild(manual);
    $('chinaHolidayFetch')?.addEventListener('click', () => fetchTable());
    $('chinaHolidaySync')?.addEventListener('click', fetchAndSynchronize);
    $('chinaHolidayExport')?.addEventListener('click', exportTable);
    $('chinaHolidayBackup')?.addEventListener('click', downloadBackup);
    year.addEventListener('input', controls);
    $('chinaHolidayAuto')?.addEventListener('change', () => updateConnection(connection));
    controls();
  }
  root.ChinaHolidayUI = { saveAnnual, updateConnection, fetchTable, synchronize, fetchAndSynchronize, exportTable, invalidateDeviceTable };
  if (root.document?.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', init);
  else init();
})(globalThis);
