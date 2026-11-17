(function (root) {
  'use strict';
  const $ = id => root.document?.getElementById(id);
  let connection = { connected: false, ready: false }, selected = null, fetching = null;
  let syncing = false, checkedConnection = null, sequence = 0, backup = null;
  const cache = new Map();
  function supported(info = connection) {
    return !!info.supported && (info.capabilities == null || !!(info.capabilities & ((1 << 5) | (1 << 9))));
  }
  function message(text, error = false) {
    const node = $('chinaHolidayStatus');
    if (node) { node.textContent = text; node.classList.toggle('error', error); }
  }
  function controls() {
    const year = Number($('chinaHolidayYear')?.value);
    const valid = selected && selected.table.year === year;
    const validYear = Number.isInteger(year) && year >= 1900 && year <= 4094;
    const busy = syncing || connection.busy;
    if ($('chinaHolidayFetch')) $('chinaHolidayFetch').disabled = !!fetching || busy;
    if ($('chinaHolidayYear')) $('chinaHolidayYear').disabled = !!fetching || busy;
    if ($('chinaHolidaySync')) $('chinaHolidaySync').disabled = !validYear || !connection.ready || !supported() || busy || !!fetching;
    if ($('chinaHolidayExport')) $('chinaHolidayExport').disabled = !valid;
    if ($('chinaHolidayBackup')) $('chinaHolidayBackup').hidden = !backup;
  }
  function render(result) {
    const node = $('chinaHolidayPreview');
    if (!node) return;
    node.textContent = '';
    const text = root.document.createElement('p');
    const rest = result.table.days.filter(row => !row.work).length;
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
    for (const warning of result.warnings) {
      const note = root.document.createElement('p'); note.className = 'section-note';
      note.textContent = warning; node.appendChild(note);
    }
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
        selected = result; render(result); message('已取得年度表；点击“获取并同步”将重新核对数据并写入设备。'); controls(); return true;
      }
    }
    const controller = new AbortController(); fetching = controller; controls();
    message(`正在获取 ${year} 年中国节假日和补班安排…`);
    try {
      const result = await root.ChinaHolidays.fetchYear(year, { signal: controller.signal });
      if (request !== sequence) return false;
      selected = result; cache.set(year, result); render(result);
      if (automatic && $('chinaHolidayPanel')) $('chinaHolidayPanel').open = true;
      message(connection.ready ? '数据已获取，核对后点击“获取并同步”。' : '数据已获取；连接设备后可同步，也可导出 JSON。');
      return true;
    } catch (error) {
      if (request === sequence) {
        selected = previous;
        message(`获取失败：${error.message}。设备数据未修改，可重试或使用手动导入。`, true);
      }
      return false;
    } finally {
      if (fetching === controller) fetching = null;
      controls();
    }
  }
  async function synchronize() {
    if (syncing || fetching || connection.busy || !connection.ready || !supported() ||
        !selected || selected.table.year !== Number($('chinaHolidayYear')?.value)) return false;
    const current = connection, table = root.ChinaHolidays.validateTable(selected.table);
    syncing = true; controls(); message(`正在核对并同步 ${table.year} 年年度表…`);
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
        await root.ConsoleUI?.ensureLazyWorkspaceBundle(); check();
        if (!root.ExternalResourceInstaller?.saveHolidays) throw new Error('年度表同步模块未加载，请刷新网页后重试');
        result = await root.ExternalResourceInstaller.saveHolidays(table, null, {
          progress: text => message(text), onBackup: bytes => { backup = bytes.slice(); controls(); },
        });
        if (!result || typeof result.changed !== 'boolean' || result.year !== table.year)
          throw new Error('设备同步结果尚未确认');
      }
      check();
      message(result?.changed === false ? `${table.year} 年年度表与设备一致，无需重复写入。`
        : `${table.year} 年年度表已同步并回读核验；图片模式保留画面，日历模式更新显示。`);
      root.addLog?.(`中国年度节假日表同步核验完成：${table.year}`);
      return true;
    } catch (error) {
      message(`同步未完成：${error.message}`, true); return false;
    } finally { syncing = false; controls(); }
  }
  async function fetchAndSynchronize() {
    const current = connection;
    if (!current.ready || !supported() || current.busy || fetching || syncing) return false;
    if (!await fetchTable()) return false;
    if (connection.generation !== current.generation || connection.deviceId !== current.deviceId) {
      message('连接已变化，请重新选择同步设备。', true); return false;
    }
    return synchronize();
  }
  function download(bytes, name, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type })), link = root.document.createElement('a');
    link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function exportTable() {
    if (selected) download(JSON.stringify(selected.table, null, 2) + '\n', `holidays-${selected.table.year}.json`, 'application/json');
  }
  function updateConnection(next) {
    const changed = connection.generation !== next.generation || connection.deviceId !== next.deviceId ||
      connection.connected !== next.connected;
    connection = next;
    if (changed && fetching) {
      ++sequence; fetching.abort(); fetching = null;
      message('连接已变化，在线检查已取消；可重新获取年度表。');
    }
    controls();
    if (!next.ready || next.busy || !supported(next) || !$('chinaHolidayAuto')?.checked) return;
    const key = `${next.generation}:${next.deviceId}`;
    if (checkedConnection === key) return;
    checkedConnection = key;
    void fetchTable(true);
  }
  function init() {
    const year = $('chinaHolidayYear');
    if (!year) return;
    if (!year.value) year.value = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date());
    $('chinaHolidayFetch')?.addEventListener('click', () => fetchTable());
    $('chinaHolidaySync')?.addEventListener('click', fetchAndSynchronize);
    $('chinaHolidayExport')?.addEventListener('click', exportTable);
    $('chinaHolidayBackup')?.addEventListener('click', () => { if (backup) download(backup, 'calendar-before-holiday-sync.ers', 'application/octet-stream'); });
    year.addEventListener('input', controls);
    $('chinaHolidayAuto')?.addEventListener('change', () => updateConnection(connection));
    controls();
  }
  root.ChinaHolidayUI = { updateConnection, fetchTable, synchronize, fetchAndSynchronize, exportTable };
  if (root.document?.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', init);
  else init();
})(globalThis);
