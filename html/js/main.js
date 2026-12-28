// 新旧网页共用此协议分界，具体功能由设备能力决定。
const NEW_WEB_MIN_FIRMWARE_VERSION = 0x21;
const EpdFirmwarePolicy = Object.freeze({
  newWebMinVersion: NEW_WEB_MIN_FIRMWARE_VERSION,
  isNewFirmware(version) {
    return Number.isInteger(version) && version >= NEW_WEB_MIN_FIRMWARE_VERSION;
  },
});
globalThis.EpdFirmwarePolicy = EpdFirmwarePolicy;
if (typeof window !== 'undefined') window.EpdFirmwarePolicy = EpdFirmwarePolicy;
if (typeof module !== 'undefined' && module.exports) module.exports = EpdFirmwarePolicy;

let bleDevice, gattServer;
let epdService, epdCharacteristic;
let startTime, appVersion, firmwareRevision;
let canvas, ctx, textDecoder;
let paintManager, cropManager;

function canvasHasContent() {
  const imageFile = document.getElementById('imageFile');
  if (imageFile && imageFile.files && imageFile.files.length) return true;
  if (cropManager && typeof cropManager.isCropMode === 'function' && cropManager.isCropMode()) return true;
  if (!paintManager) return false;
  // A restored bitmap (localStorage canvasState / legacy composed cache) is
  // content even though the file input is empty and there are no vectors.
  return (paintManager.lineSegments && paintManager.lineSegments.length > 0)
    || (paintManager.textElements && paintManager.textElements.length > 0)
    || (paintManager.todoItems && paintManager.todoItems.length > 0)
    || (paintManager.legacyTodoItems && paintManager.legacyTodoItems.length > 0)
    || !!paintManager.baseImageData
    || !!paintManager.baseImageUrl
    || !!paintManager.processedBaseImageData
    || !!paintManager.scheduleData;
}

function refreshCanvasSelectionOverlay() {
  if (paintManager && typeof paintManager.updateSelectionOverlay === 'function') {
    paintManager.updateSelectionOverlay();
  }
}

if (typeof window !== 'undefined') {
  window.canvasHasContent = canvasHasContent;
  window.refreshCanvasSelectionOverlay = refreshCanvasSelectionOverlay;
}

// A hung write also blocks the shared GATT queue, including the usual
// sync-before-disconnect command. Only retire the link that owns this client.
function retireTimedOutLink(generation, server) {
  if (!server || generation !== connectionGeneration || server !== gattServer) return;
  try { if (server.connected) server.disconnect(); } catch (error) { console.error(error); }
  // Some browsers delay or omit the disconnect event.
  if (generation === connectionGeneration && server === gattServer) disconnect();
}

function resourceWriteTimeoutHandler() {
  const generation = connectionGeneration;
  const server = gattServer;
  return () => {
    if (!server || generation !== connectionGeneration || server !== gattServer) return;
    addLog('资源写入超时，已请求断开蓝牙，请重新连接设备。');
    retireTimedOutLink(generation, server);
  };
}

// Resource workspace scripts are loaded lazily; reconnect the currently open
// device once ExternalResourceInstaller becomes available (or after a reload of
// that module). The device connection path reuses this same function.
function rebindResourceInstaller() {
  if (!window.ExternalResourceInstaller || typeof window.ExternalResourceInstaller.bind !== 'function') return false;
  if (!gattServer || !gattServer.connected || !epdCharacteristic) return false;
  if (!EpdFirmwarePolicy.isNewFirmware(appVersion)) return false;
  if (!deviceSupports(5)) return false;
  try {
    window.ExternalResourceInstaller.bind(epdCharacteristic, resourceWriteTimeoutHandler());
    return true;
  } catch (error) {
    console.error('资源安装器绑定失败', error);
    return false;
  }
}
if (typeof window !== 'undefined') window.rebindResourceInstaller = rebindResourceInstaller;

const BLE_UNSUPPORTED_MESSAGE = '当前浏览器无法使用 Web Bluetooth 蓝牙。iOS / iPadOS 上的所有浏览器均不支持 Web Bluetooth；请改用 Android Chrome 或桌面 Chrome / Edge，并通过 HTTPS 或 localhost 打开本页面。图片编辑与待办编辑仍可正常使用。';
const BLE_UNSUPPORTED_SHORT = '当前浏览器不支持 Web Bluetooth，请改用 Android Chrome 或桌面 Chrome / Edge（HTTPS 或 localhost）。';

function webBluetoothSupported() {
  if (typeof navigator === 'undefined') return false;
  if (!navigator.bluetooth) return false;
  if (typeof isSecureContext !== 'undefined' && !isSecureContext) return false;
  return true;
}

// Insert a dismissible notice in front of the device-connection panel and lock
// the connect controls when Web Bluetooth cannot work (iOS/iPadOS, insecure
// context). When supported, nothing is touched.
function applyWebBluetoothSupport() {
  if (webBluetoothSupported()) return true;
  const section = document.getElementById('deviceConnection');
  const existing = document.getElementById('bleUnsupportedNotice');
  if (!existing && section && typeof document.createElement === 'function') {
    const notice = document.createElement('div');
    notice.id = 'bleUnsupportedNotice';
    notice.className = 'ble-unsupported-notice';
    notice.setAttribute('role', 'status');
    const copy = document.createElement('p');
    copy.className = 'ble-unsupported-copy';
    copy.textContent = BLE_UNSUPPORTED_MESSAGE;
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'ble-unsupported-dismiss';
    dismiss.setAttribute('aria-label', '关闭浏览器不支持提示');
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => {
      if (typeof notice.remove === 'function') notice.remove();
      else if (notice.parentNode) notice.parentNode.removeChild(notice);
    });
    notice.appendChild(copy);
    notice.appendChild(dismiss);
    if (typeof section.insertBefore === 'function') section.insertBefore(notice, section.firstChild || null);
    else if (typeof section.appendChild === 'function') section.appendChild(notice);
  }
  for (const id of ['connectbutton', 'reconnectbutton']) {
    const button = document.getElementById(id);
    if (!button) continue;
    button.disabled = true;
    if (typeof button.setAttribute === 'function') button.setAttribute('title', BLE_UNSUPPORTED_SHORT);
    else button.title = BLE_UNSUPPORTED_SHORT;
  }
  return false;
}
if (typeof window !== 'undefined') window.webBluetoothSupported = webBluetoothSupported;
let gattWriteTail = Promise.resolve();
const pendingGattWrites = new Set();
const GATT_WRITE_TIMEOUT_MS = 15000;

// Start the deadline only when this write reaches the head of its queue.
// Browser writes cannot be cancelled. Discard the whole link on timeout.
function boundedGattWrite(characteristic, bytes, withResponse) {
  const generation = connectionGeneration;
  const server = gattServer;
  let timer, cancel;
  const deadline = new Promise((_, reject) => {
    cancel = () => reject(new Error('蓝牙连接已变化'));
    pendingGattWrites.add(cancel);
    timer = setTimeout(() => {
      if (!pendingGattWrites.has(cancel)) return;
      reject(new Error('蓝牙写入超时，请重新连接设备'));
      if (characteristic === epdCharacteristic) retireTimedOutLink(generation, server);
    }, GATT_WRITE_TIMEOUT_MS);
  });
  const send = withResponse ? 'writeValueWithResponse' : 'writeValueWithoutResponse';
  try {
    const pending = Promise.race([characteristic[send](bytes), deadline]).finally(cleanup);
    if (liteIdleTimeout > 0 && characteristic === epdCharacteristic) {
      pending.then(() => {
        if (generation === connectionGeneration) window.ConsoleUI?.noteActivity?.();
      }).catch(() => {});
    }
    return pending;
  } catch (error) {
    cleanup();
    throw error;
  }
  function cleanup() {
    pendingGattWrites.delete(cancel);
    clearTimeout(timer);
  }
}
let connectionGeneration = 0;
let initWaiter = null;
let initToken = 0;
let modeWaiter = null;
let timeWaiter = null;
let modeTimeConfirmed = false, confirmedDisplayMode = null;
let modeToken = 0;
let displayWaiter = null;
let displayToken = 0;
let lastDeviceConfig = null;
let deviceCapabilities = 0;
let deviceCapabilitiesKnown = false;
let deviceModelId = null;
let broadcastScheduleSupported = false;
let savedBroadcastInterval = null;
let rgbLedSupported = false;
let rgbLedMask = 0;
let rgbPwmSupported = false;
let rgbTimerSupported = false;
let rgbDeadline = null;
let rgbPacket = [0];
let rgbUnconfirmed = false;
let rgbProtectionCount = 0;
let rgbEffect = null;
let rgbOffTimer = null;
let rgbOffRequest = null;
let driverInitHasPinAck = null;
let negotiatedDataLength = 0; // 20 is valid once confirmed by this connection.
let deviceTimeStatus = null;
let legacyConfigDirty = false;
let configReadWaiter = null;
let broadcastWaiter = null;
let broadcastToken = 0;
let holidayWaiter = null;
let holidayToken = 0;
const LITE_ANNOTATION_RECORD = 4;
const LITE_CALENDAR_RECORD = 6;
const LITE_TODO_RECORD = 5;
const LITE_IDLE_TIMEOUT_RECORD = 7;
const CLOCK_TRIM_RECORD = 8;
let clockTrimSupported = false;
const LITE_IDLE_TIMEOUT_DEFAULT = 120;
const LITE_IDLE_TIMEOUT_PRESETS = [60, 120, 300, 600, 0];
const LITE_PANEL_REPLY_TIMEOUT_MS = 45000;
const LITE_HOLIDAY_STATUS_TIMED_TODO = 4;
const LITE_HOLIDAY_STATUS_IDLE_TIMEOUT = 8;
const LITE_HOLIDAY_STATUS_TODO_16PX = 16;
const LITE_HOLIDAY_STATUS_TODO_CALENDAR_FONT = 32;
const LITE_HOLIDAY_STATUS_TODO_FONT_UPLOAD = 64;
const LITE_HOLIDAY_STATUS_TODO_COUNTS = 128;
let liteCalendarSyncSupported = false;
let liteCalendarCapacity = 0;
let calendarInventory = null;
let calendarReader = null;

// The resource management workspace is lazy-loaded. Check the calendar without
// opening a maintenance session or loading the editor during BLE setup.
async function readCalendarInventory(owner, holiday, calendar) {
  if (holiday) {
    const rows = calendar ? await readLiteCalendarRecord(calendar, owner, LITE_CALENDAR_RECORD) : null;
    return window.CalendarSync.liteInventory(holiday, rows, table => {
      const bytes = encodeHolidayTable(table, holiday.min, holiday.max);
      return bytes.length === holiday.length && holidayCrc32(bytes) === holiday.crc;
    });
  }
  const reader = new window.EPDResourceStore.ResourceClient(async bytes => {
    DeviceOperations.assert(owner);
    if (!await write(bytes[0], bytes.subarray(1), true, false, true, owner))
      throw new Error('未能发送日历读取请求');
  }, 3000, currentMtuValue, resourceWriteTimeoutHandler());
  calendarReader = reader;
  try {
    await reader.status();
    const status = reader.capabilities;
    if (status.code || status.entered || status.active || !status.hotReload || !status.verify)
      throw new Error('请先检查设备日历资源和更新状态');
    const partition = (await reader.partitions()).find(part => part.id === 5 && part.type === 5);
    if (!partition) throw new Error('缺少日历分区');
    const bytes = await reader.readPackage(partition);
    return window.CalendarSync.fullInventory(window.EPDResourceBuilder.decodeCalendar(bytes.subarray(32)));
  } finally {
    if (calendarReader === reader) calendarReader = null;
    reader.disconnect();
  }
}
let liteTimedTodoSupported = false;
let liteTodo16px = false;
let liteTodoCalendarFont = false;
let liteTodoFontUpload = false;
let liteTodoCounts = false;
let liteIdleTimeoutSupported = false;
let liteIdleTimeout = null;

function holidayCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function holidayCrc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 65535;
  }
  return crc;
}
function encodeHolidayTable(value, minimum, maximum) {
  const year = value?.year;
  if (!Number.isInteger(year) || year < minimum || year > maximum || !Array.isArray(value.days) || value.days.length > 366)
    throw new Error(`年度表须为 ${minimum}–${maximum} 年，最多 366 条`);
  const start = Date.UTC(year, 0, 1);
  const entries = value.days.map(item => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date) || typeof item.work !== 'boolean') throw new Error('日期须为 YYYY-MM-DD，work 须为布尔值');
    const date = new Date(item.date + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== item.date || date.getUTCFullYear() !== year)
      throw new Error('年度表包含无效或跨年日期');
    return { day: 1 + (date.getTime() - start) / 86400000, work: item.work };
  }).sort((a, b) => a.day - b.day);
  if (entries.some((entry, i) => i && entry.day === entries[i - 1].day)) throw new Error('年度表包含重复日期');
  const bytes = new Uint8Array(16 + 2 * entries.length), view = new DataView(bytes.buffer);
  bytes.set([72, 79, 76, 49, 1, 0]);
  view.setUint16(6, year, true); view.setUint16(8, entries.length, true); view.setUint16(10, bytes.length, true);
  entries.forEach((entry, i) => view.setUint16(16 + 2 * i, entry.day | (entry.work ? 512 : 0), true));
  view.setUint32(12, holidayCrc32(bytes.subarray(16)), true);
  return bytes;
}
async function holidayRequest(op, payload, token, owner, timeoutMs, record = 3, schema = 1) {
  // A scheduled full refresh can start in the gap between two TODO requests.
  timeoutMs ??= record === LITE_TODO_RECORD ? LITE_PANEL_REPLY_TIMEOUT_MS : op === 4 ? 30000 : 5000;
  const generation = connectionGeneration;
  const subject = record === LITE_CALENDAR_RECORD ? '历法数据' : record === 3 ? '年度表' : record === 4 ? '日期标注' : '待办';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (generation !== connectionGeneration) throw new Error(`连接已更换，请重新读取${subject}`);
    const waiter = { generation, op, token, record,
      offset: op === 0 && payload.length === 2 ? payload[0] | payload[1] << 8 : null,
      received: op === 3 ? (payload[0] | payload[1] << 8) + payload[2] : null };
    waiter.promise = new Promise(resolve => { waiter.resolve = resolve; });
    holidayWaiter = waiter;
    try {
      if (!await write(0x27, [op, record, schema, token, ...payload], true, true, true, owner)) throw new Error(`${subject}请求发送失败`);
      const response = await withTimeout(waiter.promise, timeoutMs, `${subject}回复超时`);
      if (!response) throw new Error(`${subject}连接已断开`);
      if (response[4] === 2 && attempt < 2) { await new Promise(resolve => setTimeout(resolve, 250)); continue; }
      if (response[4]) {
        const error = new Error(`${subject}请求失败（状态 ${response[4]}）`);
        error.status = response[4];
        throw error;
      }
      return response;
    } catch (error) {
      if (attempt === 2 || !String(error.message).includes('超时')) throw error;
    } finally {
      if (holidayWaiter === waiter) holidayWaiter = null;
    }
  }
  throw new Error(`${subject}请求失败`);
}
function nextHolidayToken() { return (holidayToken = holidayToken % 255 + 1); }
async function loadHolidayStatus(owner, timeoutMs) {
  const response = await holidayRequest(0, [], nextHolidayToken(), owner, timeoutMs);
  if (response.length !== 20) throw new Error('年度表状态长度错误');
  const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
  const state = { min: view.getUint16(5, true), max: view.getUint16(7, true), year: view.getUint16(9, true),
    length: view.getUint16(11, true), crc: view.getUint32(13, true) };
  liteCalendarSyncSupported = !!(response[19] & 2);
  liteTimedTodoSupported = !!(response[19] & LITE_HOLIDAY_STATUS_TIMED_TODO);
  liteTodo16px = !!(response[19] & LITE_HOLIDAY_STATUS_TODO_16PX);
  liteTodoCalendarFont = !!(response[19] & LITE_HOLIDAY_STATUS_TODO_CALENDAR_FONT);
  liteTodoFontUpload = !!(response[19] & LITE_HOLIDAY_STATUS_TODO_FONT_UPLOAD);
  liteTodoCounts = !!(response[19] & LITE_HOLIDAY_STATUS_TODO_COUNTS);
  liteIdleTimeoutSupported = !!(response[19] & LITE_HOLIDAY_STATUS_IDLE_TIMEOUT);
  const element = document.getElementById('liteHolidayState');
  if (element) element.textContent = `可更新 ${state.min}–${state.max} 年中有历法数据的年份。${state.length ? `已保存 ${state.year} 年覆盖表` : '使用内置年度表'}。`;
  return state;
}
async function readLiteCalendarRecord(state, owner, record = 3) {
  if (!state.length) return null;
  const calendar = record === LITE_CALENDAR_RECORD, subject = calendar ? '历法数据' : '年度表';
  if (state.length < (calendar ? 18 : 16) || state.length > (calendar ? state.max : 748))
    throw new Error(`${subject}长度超出设备协议上限`);
  const bytes = new Uint8Array(state.length), token = nextHolidayToken();
  for (let offset = 0; offset < bytes.length;) {
    const response = await holidayRequest(0, [offset & 255, offset >> 8], token, owner, undefined, record);
    if (response.length <= 9 || response.length > 20 || (response[5] | response[6] << 8) !== offset ||
        (response[7] | response[8] << 8) !== bytes.length || offset + response.length - 9 > bytes.length)
      throw new Error(`${subject}回读分块不一致`);
    bytes.set(response.subarray(9), offset); offset += response.length - 9;
  }
  if (holidayCrc32(bytes) !== state.crc) throw new Error(`${subject}回读 CRC 不一致`);
  return bytes;
}
function decodeHolidayTable(bytes, minimum, maximum) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const year = view.getUint16(6, true), days = [];
  if (bytes.length < 16 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'HOL1' || bytes[4] !== 1 || bytes[5] ||
      view.getUint16(10, true) !== bytes.length || 16 + view.getUint16(8, true) * 2 !== bytes.length ||
      view.getUint32(12, true) !== holidayCrc32(bytes.subarray(16))) throw new Error('年度表格式错误');
  for (let i = 16; i < bytes.length; i += 2) {
    const entry = view.getUint16(i, true);
    days.push({ date: new Date(Date.UTC(year, 0, entry & 511)).toISOString().slice(0, 10), work: !!(entry & 512) });
  }
  const value = { year, days }, encoded = encodeHolidayTable(value, minimum, maximum);
  if (encoded.some((byte, i) => byte !== bytes[i])) throw new Error('年度表条目或顺序错误');
  return value;
}
async function downloadHolidayTable() {
  return runDeviceOperation('holiday', async owner => {
    const state = await loadHolidayStatus(owner), bytes = await readLiteCalendarRecord(state, owner);
    if (!bytes) throw new Error('尚未保存覆盖表；当前使用内置年度数据');
    const value = decodeHolidayTable(bytes, 1584, 4095);
    const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `holidays-${value.year}.json`;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  });
}
async function uploadHolidayTable() {
  return runDeviceOperation('holiday', async owner => {
    const file = document.getElementById('liteHolidayFile').files[0];
    if (!file || file.size > 65536) throw new Error('请选择不超过 64 KiB 的年度表 JSON');
    return uploadHolidayTableValue(JSON.parse(await file.text()), owner);
  });
}
async function uploadHolidayTableValue(value, owner) {
  const state = await loadHolidayStatus(owner);
  const bytes = encodeHolidayTable(value, state.min, state.max);
  const result = await uploadLiteCalendarRecord(bytes, state, owner, 3, value.year, (bytes.length - 16) / 2);
  if (result.changed) showToast('年度表已保存');
  return result.changed ? true : result;
}

async function uploadLiteCalendar(data, owner) {
  const state = await litePersonalState(LITE_CALENDAR_RECORD, owner);
  liteCalendarCapacity = state.max;
  const bytes = window.CalendarSync.encodeLite(data, state.max);
  const result = await uploadLiteCalendarRecord(bytes, state, owner, LITE_CALENDAR_RECORD, 0, 0);
  return { ...result, min: data.year_min, max: data.year_max };
}

async function uploadLiteCalendarRecord(bytes, state, owner, record, year, count) {
  const calendar = record === LITE_CALENDAR_RECORD, subject = calendar ? '历法数据' : '年度表';
  const checksum = holidayCrc32(bytes);
  const matches = async saved => {
    if (saved.length !== bytes.length || saved.crc !== checksum) return false;
    const readback = await readLiteCalendarRecord(saved, owner, record);
    return readback && readback.every((byte, i) => byte === bytes[i]);
  };
  if (await matches(state)) return { changed: false };
  const token = nextHolidayToken(), begin = new Uint8Array(10), fields = new DataView(begin.buffer);
  const request = (op, payload) => holidayRequest(op, payload, token, owner, undefined, record);
  fields.setUint16(0, year, true); fields.setUint16(2, count, true);
  fields.setUint16(4, bytes.length, true); fields.setUint32(6, checksum, true);
  let committed = false;
  try {
    await request(2, begin);
    const chunkSize = Math.max(10, Math.min(244, currentMtuValue() || 20) - 10);
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const chunk = bytes.slice(offset, offset + chunkSize), crc = holidayCrc16(chunk);
      const response = await request(3, [offset & 255, offset >> 8, chunk.length, crc & 255, crc >> 8, ...chunk]);
      if (response.length !== 7 || (response[5] | response[6] << 8) !== offset + chunk.length) throw new Error(`${subject}接收偏移不一致`);
    }
    DeviceOperations.assert(owner);
    window.ChinaHolidayUI?.invalidateDeviceTable?.();
    const response = await request(4, []);
    if (response.length !== 13 || new DataView(response.buffer, response.byteOffset).getUint32(9, true) !== checksum)
      throw new Error(`${subject}提交确认不匹配`);
    committed = true;
    // COMMIT can schedule a synchronous UC8179 full refresh (BUSY <=30 s).
    addLog(`${subject}已提交，正在回读核验；设备全刷时会等待刷新结束。`);
    const saved = calendar ? await litePersonalState(record, owner) : await loadHolidayStatus(owner, 45000);
    if (!await matches(saved)) throw new Error(`${subject}回读内容不一致`);
    if (calendar) {
      try { await loadHolidayStatus(owner); }
      catch (error) {
        if (DeviceOperations.current === owner) addLog(`历法已核验。年度调休状态刷新失败（${error.message}）。`);
      }
    }
    return { changed: true };
  } finally {
    if (!committed) { try { await request(5, []); } catch (_) {} }
  }
}

// One-byte firmware predates capability negotiation. Preserve its existing
// full-client fallback; an explicitly reported zero mask means no features.
function deviceSupports(bit) {
  return !(deviceCapabilitiesKnown || deviceCapabilities) || !!(deviceCapabilities & (1 << bit)) ||
    (bit === 3 && deviceSupportsLiteTimedTodo());
}

function applyDeviceIdentity(data) {
  if (data.byteLength !== 1 && data.byteLength < 4) throw new Error('固件版本信息长度不兼容');
  if (data.byteLength >= 4 && data.getUint8(1) !== 1) throw new Error('固件协议代次不兼容，请更新网页');
  appVersion = data.getUint8(0);
  firmwareRevision = data.byteLength >= 10 && data.getUint16(6) === 0x4657 ? data.getUint16(8, true) : null;
  deviceCapabilitiesKnown = data.byteLength >= 4;
  deviceCapabilities = deviceCapabilitiesKnown ? data.getUint16(2, true) : 0;
  deviceModelId = data.byteLength >= 5 ? data.getUint8(4) : null;
  savedBroadcastInterval = null;
  broadcastScheduleSupported = data.byteLength >= 6 && !!(data.getUint8(5) & 8);
  clockTrimSupported = data.byteLength >= 6 && !!(data.getUint8(5) & 0x40);
  rgbTimerSupported = data.byteLength >= 6 && !!(data.getUint8(5) & 4);
  rgbPwmSupported = data.byteLength >= 6 && !!(data.getUint8(5) & 2);
  rgbLedSupported = data.byteLength >= 6 && !!(data.getUint8(5) & 1);
  liteTimedTodoSupported = false;
  liteTodo16px = false;
  liteTodoCalendarFont = false;
  liteTodoFontUpload = false;
  liteTodoCounts = false;
  liteIdleTimeoutSupported = deviceCapabilitiesKnown && (deviceCapabilities >>> 14) === 0 &&
    !!(deviceCapabilities & (1 << 13));
  liteIdleTimeout = null;
}

function deviceProfileLabel() {
  if (!(deviceCapabilitiesKnown || deviceCapabilities)) return '旧版固件（类型未上报）';
  if (deviceIsLite420()) return deviceIsLite420BW() ? 'Lite · 4.2 寸 SSD1619 黑白' : 'Lite · 4.2 寸 SSD1619';
  return ['Full 完整版', 'Lite 精简版', '未知产品类型', '类型 3'][deviceCapabilities >>> 14];
}

function deviceOnDemandWakeSupported() {
  return deviceCapabilitiesKnown && (deviceCapabilities >>> 14) === 3 && deviceSupports(10);
}

function deviceModeSupported(mode) {
  const bit = [1, 0, 2, 2, 3, 3][mode];
  if (mode === 4 && deviceUsesLitePersonal(3)) return false;
  return Number.isInteger(mode) && mode >= 0 && mode <= 5 && deviceSupports(bit);
}

function deviceUsesLitePersonal(bit) {
  return deviceCapabilitiesKnown && (deviceCapabilities >>> 14) === 1 &&
    ((bit === 3 && deviceSupportsLiteTimedTodo()) || (bit === 4 && deviceSupports(4)) ||
      (deviceSupports(8) && deviceSupports(bit)));
}

function deviceSupportsLiteTimedTodo() {
  return deviceCapabilitiesKnown && (deviceCapabilities >>> 14) === 1 && liteTimedTodoSupported;
}

function deviceIsLite420() {
  // The original identity bits distinguish panel families for existing DFU clients.
  return deviceCapabilitiesKnown && (deviceCapabilities >>> 14) === 1 &&
    (deviceCapabilities & 0x108) === 0x108;
}

function deviceIsLite420BW() {
  return deviceIsLite420() && deviceModelId === 0x04;
}

function deviceUsesLiteTodo16px() {
  return deviceIsLite420() && liteTodo16px;
}

function deviceUsesLiteTodoCalendarFont() {
  return deviceUsesLiteTodo16px() && liteTodoCalendarFont;
}

function deviceSupportsLiteTodoFontUpload() {
  return deviceUsesLiteTodo16px() && liteTodoFontUpload;
}

function deviceSupportsLiteTodoCounts() {
  return deviceCapabilitiesKnown && (deviceCapabilities >>> 14) === 1 && liteTodoCounts;
}

const LITE_PERSONAL_READ_SCHEMA = 2;
const LITE_PERSONAL_REPLY_MAX = 64;
const LITE_ANNOTATION_STATUS_NATIVE_BITMAPS = 1;

async function litePersonalState(record, owner, timeoutMs = 45000, probeNativeAnnotation = false) {
  const request = schema => holidayRequest(0, [], nextHolidayToken(), owner, timeoutMs, record, schema);
  let bytes;
  if (probeNativeAnnotation) {
    try {
      bytes = await request(LITE_PERSONAL_READ_SCHEMA);
    } catch (error) {
      if (error.status !== 1) throw error;
    }
  }
  bytes ??= await request(1);
  const extended = probeNativeAnnotation && bytes.length === 14;
  if (bytes.length !== 13 && !extended) throw new Error('内置存储状态长度错误');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const max = view.getUint16(5, true), length = view.getUint16(7, true);
  if (!max || max > 1548 || length > max) throw new Error('内置存储容量不兼容');
  return { max, length, crc: view.getUint32(9, true),
    nativeAnnotationFont: extended && !!(bytes[13] & LITE_ANNOTATION_STATUS_NATIVE_BITMAPS) };
}

let litePersonalReadCache = { deviceId: '', records: new Map() };

function litePersonalBody(bytes) {
  return bytes.slice(2, 2 + (bytes[0] | bytes[1] << 8));
}

async function litePersonalRead(record, owner, state, withGlyphs = false) {
  const deviceId = bleDevice?.id || '', generation = connectionGeneration;
  const { length, crc } = state ?? await litePersonalState(record, owner);
  if (generation !== connectionGeneration) throw new Error('连接已更换，请重新读取内置存储');
  if (deviceId !== litePersonalReadCache.deviceId) litePersonalReadCache = { deviceId, records: new Map() };
  const cache = deviceId ? litePersonalReadCache.records : null;
  if (!length) {
    cache?.delete(record);
    return null;
  }
  const cached = cache?.get(record);
  if (cached?.length === length && cached.crc === crc)
    return withGlyphs ? cached.payload.slice() : litePersonalBody(cached.payload);
  const bytes = new Uint8Array(length);
  let token = nextHolidayToken();
  let schema = currentMtuValue() > 20 ? LITE_PERSONAL_READ_SCHEMA : 1;
  for (let offset = 0; offset < length;) {
    const payload = [offset & 255, offset >> 8];
    let reply;
    try {
      reply = await holidayRequest(0, payload, token, owner, undefined, record, schema);
    } catch (error) {
      if (offset !== 0 || schema !== LITE_PERSONAL_READ_SCHEMA || error.status !== 1) throw error;
      schema = 1; // Older firmware only understands schema 1.
      token = nextHolidayToken();
      continue;
    }
    if (reply.length <= 9 || reply.length > (schema === 1 ? 20 : LITE_PERSONAL_REPLY_MAX) ||
        (reply[5] | reply[6] << 8) !== offset ||
        (reply[7] | reply[8] << 8) !== length || offset + reply.length - 9 > length)
      throw new Error('内置存储回读分块不一致');
    bytes.set(reply.subarray(9), offset);
    offset += reply.length - 9;
  }
  const dataLength = bytes[0] | bytes[1] << 8;
  if (holidayCrc32(bytes) !== crc || dataLength < 16 || dataLength + 2 > length)
    throw new Error('内置存储回读校验失败');
  if (cache) cache.set(record, { length, crc, payload: bytes });
  return withGlyphs ? bytes.slice() : litePersonalBody(bytes);
}

function litePersonalCodepoints(texts) {
  return [...new Set([...texts.join('')].map(char => char.codePointAt(0))
    .filter(code => code > 126))].sort((first, second) => first - second);
}

let liteWqy9;
function litePersonalGlyphs(codes, useWqy9 = true) {
  const glyphs = new Map();
  if (!codes.length) return glyphs;
  if (useWqy9) liteWqy9 ??= window.EPDWebFonts.glyphs(window.EPDFontStoreTool.bundledFont(0), 0);
  let context;
  for (const code of codes) {
    const char = String.fromCodePoint(code);
    if (code > 0xfffd || /[\p{C}]/u.test(char)) throw new Error('仅支持基本多文种平面内的可显示文字');
    const bitmap = new Uint8Array(18);
    const shape = useWqy9 && liteWqy9.get(code);
    if (shape) {
      // Fixed Lite cells have a 10px ascent and 2px descent, like WQY9.
      const top = 10 - shape.y - shape.height;
      for (let y = 0; y < shape.height; ++y) for (let x = 0; x < shape.width; ++x) {
        if (!shape.pixels[y * shape.width + x]) continue;
        const pixel = (top + y) * 12 + shape.x + x;
        bitmap[pixel >> 3] |= 128 >> (pixel & 7);
      }
      glyphs.set(code, bitmap);
      continue;
    }
    if (!context) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 12;
      context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('浏览器无法生成中文字模');
      context.font = '12px sans-serif';
      context.textBaseline = 'alphabetic';
    }
    context.clearRect(0, 0, 12, 12);
    context.fillText(char, 0, 10, 12);
    const { data: pixels } = context.getImageData(0, 0, 12, 12);
    let nonempty = false;
    for (let pixel = 0; pixel < 144; pixel++) {
      if (pixels[pixel * 4 + 3] < 64) continue;
      bitmap[pixel >> 3] |= 128 >> (pixel & 7);
      nonempty = true;
    }
    if (!nonempty && !/\s/u.test(char)) throw new Error(`无法生成字符“${char}”的字模`);
    glyphs.set(code, bitmap);
  }
  return glyphs;
}

function liteTodoEstimate(data, texts) {
  const count = litePersonalCodepoints(texts).length;
  return { count, bytes: 2 + data.length + 20 * count, max: 1548 };
}

function litePersonalPack(record, data, texts, capacity, uploadedGlyphs = null) {
  const nativeAnnotationFont = uploadedGlyphs instanceof Uint8Array;
  const uploaded = nativeAnnotationFont ? uploadedGlyphs : uploadedGlyphs ? window.EPDLiteTodoFont.pack(uploadedGlyphs) : null;
  const codes = uploaded ? [] : litePersonalCodepoints(texts);
  const length = 2 + data.length + (uploaded ? uploaded.length : 20 * codes.length);
  if (length > capacity) {
    const kind = record === LITE_ANNOTATION_RECORD ? '日期标注' : '待办';
    const error = new Error(`${kind}文字和字模需要 ${length} B，设备上限 ${capacity} B。请缩短内容或删除部分条目后再保存。`);
    error.code = 'LITE_PERSONAL_CAPACITY';
    error.requiredBytes = length;
    throw error;
  }
  const bytes = new Uint8Array(length), view = new DataView(bytes.buffer);
  view.setUint16(0, data.length, true);
  bytes.set(data, 2);
  if (nativeAnnotationFont) bytes[10] = 1; // ANNO header byte 8 selects native 16×16 bitmaps.
  if (uploaded) bytes.set(uploaded, 2 + data.length);
  else {
    let offset = 2 + data.length;
    for (const [code, bitmap] of litePersonalGlyphs(codes, record === LITE_TODO_RECORD)) {
      view.setUint16(offset, code, true);
      bytes.set(bitmap, offset + 2);
      offset += 20;
    }
  }
  return bytes;
}

async function litePersonalSave(record, data, texts, owner, acceptExisting, uploadedGlyphs = null) {
  const prepareAnnotationFont = record === LITE_ANNOTATION_RECORD && typeof uploadedGlyphs === 'function';
  if (!prepareAnnotationFont && uploadedGlyphs &&
      (record !== LITE_TODO_RECORD || !deviceSupportsLiteTodoFontUpload()))
    throw new Error('当前固件不支持上传待办字模');
  const deviceId = bleDevice?.id || '', generation = connectionGeneration;
  const state = await litePersonalState(record, owner, undefined, prepareAnnotationFont);
  if (generation !== connectionGeneration) throw new Error('连接已更换，请重新读取内置存储');
  if (prepareAnnotationFont) {
    uploadedGlyphs = state.nativeAnnotationFont ? await uploadedGlyphs() : null;
    if (generation !== connectionGeneration) throw new Error('连接已更换，请重新读取内置存储');
  }
  if (acceptExisting && state.length) {
    const existing = await litePersonalRead(record, owner, state);
    if (!acceptExisting(existing)) return null;
  }
  const bytes = litePersonalPack(record, data, texts, state.max, uploadedGlyphs), crc = holidayCrc32(bytes);
  const token = nextHolidayToken(), begin = new Uint8Array(10), fields = new DataView(begin.buffer);
  fields.setUint16(4, bytes.length, true);
  fields.setUint32(6, crc, true);
  const request = (op, payload) => holidayRequest(op, payload, token, owner, undefined, record);
  let done = false;
  try {
    await request(2, begin);
    if (acceptExisting) {
      // BEGIN holds the Flash staging lease. Verify that the record did not
      // change before the lease was acquired.
      const current = await litePersonalState(record, owner);
      if (current.length !== state.length || current.crc !== state.crc)
        throw new Error('设备待办在保存期间已变化，请再次保存。');
    }
    const step = Math.max(10, Math.min(244, currentMtuValue() || 20) - 10);
    for (let offset = 0; offset < bytes.length; offset += step) {
      const chunk = bytes.subarray(offset, offset + step), crc16 = holidayCrc16(chunk);
      const reply = await request(3, [offset & 255, offset >> 8, chunk.length, crc16 & 255, crc16 >> 8, ...chunk]);
      if (reply.length !== 7 || (reply[5] | reply[6] << 8) !== offset + chunk.length)
        throw new Error('内置存储写入分块不一致');
    }
    const reply = await request(4, []);
    if (reply.length !== 13 || new DataView(reply.buffer, reply.byteOffset).getUint32(9, true) !== crc)
      throw new Error('设备未确认写入内置 Flash');
    done = true;
    if (deviceId && generation === connectionGeneration) {
      if (deviceId !== litePersonalReadCache.deviceId) litePersonalReadCache = { deviceId, records: new Map() };
      litePersonalReadCache.records.set(record, { length: bytes.length, crc, payload: bytes });
    }
    return true;
  } finally {
    if (!done) { try { await request(5, []); } catch (_) {} }
  }
}

function deviceWorkspaceAvailable(id) {
  if (!gattServer?.connected) return true; // Keep all offline editors and drafts.
  const bit = {imageWorkspace: 1, todoWorkspace: 3, calendarWorkspace: 4, externalResources: 5}[id];
  return bit === undefined || deviceSupports(bit);
}

function devicePacketSupported(packet) {
  if (!packet.length) return false;
  switch (packet[0]) {
    case EpdCmd.SET_LED: return rgbLedSupported;
    case 0x22: return deviceModeSupported(packet[1]);
    case 0x20: return packet.length < 7 || deviceModeSupported(packet[6]);
    case 0x90: return packet.length < 13 || deviceModeSupported(packet[12]);
    case 0x24: return deviceSupports(4) && (!deviceUsesLitePersonal(4) || packet[1] === 2);
    case 0x26: return deviceSupports(5);
    case 0x27: {
      if (packet[2] === CLOCK_TRIM_RECORD) return clockTrimSupported && document.body.classList.contains('debug-mode');
      if (packet[2] === LITE_CALENDAR_RECORD) return liteCalendarSyncSupported;
      if (packet[2] === LITE_IDLE_TIMEOUT_RECORD) return liteIdleTimeoutSupported;
      if (packet[2] === 2 && packet[1] === 1 && packet[5] === 1 && !deviceOnDemandWakeSupported()) return false;
      if (packet[2] === 4 || packet[2] === 5) return deviceUsesLitePersonal(packet[2] === 4 ? 4 : 3);
      const bit = {1: 11, 2: 10, 3: 9}[packet[2]];
      return bit !== undefined && deviceSupports(bit);
    }
    case 0x02: case 0x03: case 0x30: case 0x31: case 0x32: return deviceSupports(1);
    default: return true;
  }
}

async function broadcastRequest(op, payload, owner, timeoutMs = 30000, record = 2) {
  const subject = record === CLOCK_TRIM_RECORD ? '时钟补偿' :
    record === LITE_IDLE_TIMEOUT_RECORD ? '空闲断开设置' : '广播设置';
  const waiter = { token: (broadcastToken = broadcastToken % 255 + 1), generation: connectionGeneration, op, record };
  waiter.promise = new Promise(resolve => { waiter.resolve = resolve; });
  broadcastWaiter = waiter;
  try {
    if (!await write(0x27, [op, record, 1, waiter.token, ...payload], true, true, true, owner))
      throw new Error(`${subject}请求发送失败`);
    const response = await withTimeout(waiter.promise, timeoutMs, `${subject}确认超时`);
    if (!response || response[4]) throw new Error(`${subject}失败（状态 ${response ? response[4] : '断连'}）`);
    return response;
  } finally {
    if (broadcastWaiter === waiter) broadcastWaiter = null;
  }
}

async function requestClockTrim(owner, ppm) {
  if (!clockTrimSupported || !document.body.classList.contains('debug-mode'))
    throw new Error('请连接支持手动补偿的设备并开启开发模式。');
  const set = ppm !== undefined;
  if (set && (!Number.isInteger(ppm) || Math.abs(ppm) > 2000))
    throw new Error('请输入 −2000 到 2000 的整数。');
  const data = await broadcastRequest(set ? 1 : 0, set ? [ppm & 255, (ppm >> 8) & 255] : [],
    owner, 30000, CLOCK_TRIM_RECORD);
  DeviceOperations.assert(owner);
  if (data.length !== 9) throw new Error('时钟补偿回复长度异常。');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const value = view.getInt16(5, true), factory = view.getInt16(7, true);
  if (Math.abs(value) > 2000 || Math.abs(factory) > 2000 || (set && value !== ppm))
    throw new Error('设备补偿值确认异常。');
  return {value, factory};
}

function editBroadcast(button) {
  if (button?.getAttribute?.('aria-pressed') === 'true') return;
  if (button?.dataset.mode) document.getElementById('liteBroadcastMode').value = button.dataset.mode;
  if (button?.dataset.ms) document.getElementById('liteBroadcastInterval').value = button.dataset.ms;
  document.getElementById('liteBroadcastState').textContent = '保存并断开连接后生效。';
  updateBroadcastFields();
}

function broadcastWindow() {
  const start = broadcastMinutes('broadcastStart'), end = broadcastMinutes('broadcastEnd');
  if (start === end) throw new Error('开启和关闭时间不能相同');
  return { start, end };
}

function updateBroadcastPreview() {
  const { start, end } = broadcastWindow();
  const minutes = (end - start + 1440) % 1440;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  document.getElementById('broadcastDuration').textContent =
    '每天广播' + (hours ? ' ' + hours + ' 小时' : '') + (rest ? ' ' + rest + ' 分钟' : '');
  const overnight = start > end;
  document.getElementById('broadcastNextDay').hidden = !overnight;
  const span = document.getElementById('broadcastSpan');
  span.style.left = start / 1440 * 100 + '%';
  span.style.right = overnight ? '0' : (1440 - end) / 1440 * 100 + '%';
  document.getElementById('broadcastWrap').style.width = overnight ? end / 1440 * 100 + '%' : '0';
}

function updateBroadcastFields(busy = !!DeviceOperations.current) {
  const select = document.getElementById('liteBroadcastMode');
  const mode = select.value;
  const daily = mode === '3', off = mode === '2';
  select.hidden = broadcastScheduleSupported && !deviceOnDemandWakeSupported();
  document.getElementById('broadcastModes').hidden = !select.hidden;
  document.getElementById('broadcastTimes').hidden = !daily;
  document.getElementById('broadcastWakeup').hidden = mode !== '1';
  const recovery = document.getElementById('broadcastRecovery');
  recovery.hidden = !off && !daily;
  recovery.textContent = off
    ? '停播后请重启设备，在启动后 120 秒内选中设备并完成连接。打开选择窗口不会暂停倒计时。'
    : '按设备时间执行，时段外搜不到设备。重启后请在 120 秒内连接，选择显示模式或点击「断开」完成校时，才能恢复定时广播。';
  document.getElementById('broadcastIntervalField').hidden = off;
  const interval = document.getElementById('liteBroadcastInterval');
  interval.disabled = busy || off;
  document.getElementById('broadcastStart').disabled = busy;
  document.getElementById('broadcastEnd').disabled = busy;
  if (off && !interval.value && savedBroadcastInterval !== null) interval.value = String(savedBroadcastInterval * 0.625);
  for (const button of document.querySelectorAll('#liteBroadcastSettings button[data-mode], #liteBroadcastSettings button[data-ms]')) {
    button.disabled = busy;
    button.setAttribute('aria-pressed', button.dataset.mode !== undefined
      ? button.dataset.mode === mode : Number(button.dataset.ms) === Number(interval.value));
  }
  let error = '';
  if (daily) {
    try {
      updateBroadcastPreview();
    } catch (e) {
      error = e.message;
      document.getElementById('broadcastNextDay').hidden = true;
    }
    document.getElementById('broadcastPreview').hidden = !!error;
  }
  if (!off && !error && !(Number(interval.value) >= 20 && Number(interval.value) <= 10240))
    error = '广播间隔须为 20–10240 毫秒';
  if (off && savedBroadcastInterval === null) error = '未读取到设备广播间隔，请重新连接';
  document.getElementById('broadcastError').textContent = error;
  document.getElementById('saveBroadcastButton').disabled = busy || !!error;
}

function broadcastMinutes(id) {
  const time = document.getElementById(id).value;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('请填写有效的开启和关闭时间');
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function broadcastTime(minutes) {
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
}

async function loadBroadcastSettings(owner, timeoutMs) {
  const generation = connectionGeneration;
  const response = await broadcastRequest(0, [], owner, timeoutMs);
  if (generation !== connectionGeneration) throw new Error('连接已变化，已取消广播设置回读');
  if (response.length !== 16) throw new Error('广播设置回读长度错误');
  const demandSupported = deviceOnDemandWakeSupported();
  const daily = broadcastScheduleSupported && (response[5] & 0xc0) === 0x80;
  if (daily) {
    const packed = (response[5] & 63) << 16 | response[9] << 8 | response[8];
    document.getElementById('broadcastStart').value = broadcastTime(packed >>> 11);
    document.getElementById('broadcastEnd').value = broadcastTime(packed & 2047);
  }
  const mode = daily ? 3 : broadcastScheduleSupported && response[5] === 2 ? 2 :
    demandSupported && response[5] === 1 ? 1 : 0;
  document.getElementById('liteBroadcastMode').value = String(mode);
  savedBroadcastInterval = response[6] | response[7] << 8;
  document.getElementById('liteBroadcastInterval').value = String(savedBroadcastInterval * 0.625);
  document.getElementById('liteWakeupPin').value = demandSupported && lastDeviceConfig?.[8] < 32 ? String(lastDeviceConfig[8]) : '';
  updateBroadcastFields();
  document.getElementById('liteBroadcastState').textContent = !demandSupported && (response[5] === 1 || response[10] === 1)
    ? '此产品不支持按需唤醒，请保存常驻广播设置并断开连接以应用。'
    : mode === 2 ? '已保存关闭广播，断开连接后无法搜索。'
    : mode === 3 ? '已保存每日时段，断开连接后按设备时间执行。'
    : response[15] ? '已保存，下一次广播时生效。' : '当前广播参数已生效。';
  return response.subarray(5, 10); // 已保存的配置，后五字节是上一次广播使用的参数。
}

async function saveBroadcastSettings() {
  return runDeviceOperation('broadcast', async owner => {
    const mode = Number(document.getElementById('liteBroadcastMode').value);
    if (!Number.isInteger(mode) || mode < 0 || mode > 3 || (mode >= 2 && !broadcastScheduleSupported)) throw new Error('广播模式无效');
    if (mode === 1 && !deviceOnDemandWakeSupported()) throw new Error('按需唤醒仅支持产品类型 3');
    const ms = Number(document.getElementById('liteBroadcastInterval').value);
    const interval = mode === 2 ? savedBroadcastInterval : Math.round(ms / 0.625);
    if (interval === null) throw new Error('未读取到设备广播间隔，请重新连接');
    if (!Number.isInteger(interval) || interval < 32 || interval > 16384) throw new Error('广播间隔须为 20–10240 毫秒');
    if (mode === 1) {
      const text = document.getElementById('liteWakeupPin').value.trim();
      const pin = Number(text);
      if (!text || !Number.isInteger(pin) || pin < 0 || pin > 31 || (pin >= 12 && pin <= 15))
        throw new Error('请填写有效唤醒 GPIO，避开 P0.12–P0.15');
      const config = await readMigrationConfig(owner);
      if ([...config.slice(0, 7), config[9], config[10]].includes(pin)) throw new Error('唤醒 GPIO 与屏幕或 LED 引脚冲突');
      if (config[8] !== pin) {
        config[8] = pin;
        if (!await write(EpdCmd.SET_CONFIG, config, true, true, true, owner)) throw new Error('唤醒 GPIO 保存失败');
        const saved = await readMigrationConfig(owner);
        if (saved[8] !== pin) throw new Error('唤醒 GPIO 回读不一致');
      }
    }
    const payload = [mode, interval & 255, interval >> 8, 1, 0];
    if (mode === 3) {
      const { start, end } = broadcastWindow();
      const packed = start << 11 | end;
      payload[0] = 0x80 | packed >>> 16;
      payload[3] = packed & 255;
      payload[4] = packed >>> 8 & 255;
    }
    const state = document.getElementById('liteBroadcastState');
    const generation = connectionGeneration;
    state.textContent = '正在保存广播设置…';
    let saved;
    try {
      const response = await broadcastRequest(1, payload, owner);
      if (generation !== connectionGeneration) return false;
      if (response.length !== 14) throw new Error('广播提交确认长度错误');
      state.textContent = '正在核对设备保存的广播设置…';
      saved = await loadBroadcastSettings(owner);
      if (generation !== connectionGeneration) return false;
    } catch (error) {
      if (generation === connectionGeneration) {
        state.textContent = '未能确认设备的广播设置，请重新连接核对。若搜索不到设备，请重启后在 120 秒内连接。';
        showToast('广播设置未确认，请重新连接核对');
      }
      throw error;
    }
    if (payload.some((byte, index) => byte !== saved[index])) {
      const message = '广播设置回读不一致，已显示设备保存的值，请核对后重试。';
      state.textContent = message;
      showToast(message);
      throw new Error(message);
    }
    showToast('广播设置已保存，断开连接后应用');
    return true;
  });
}

function liteIdleDescription() {
  if (liteIdleTimeoutSupported && liteIdleTimeout === null) return '暂未读取到空闲断开设置。';
  if (liteIdleTimeout === 0) return '已设置为一直连接。';
  return `业务空闲约 ${liteIdleTimeout ?? LITE_IDLE_TIMEOUT_DEFAULT} 秒后自动断开，继续操作请点击“重新连接”。`;
}

function updateLiteIdleControls(forceDisabled = false) {
  const available = liteIdleTimeoutSupported && !!gattServer?.connected;
  const disabled = !available || isConnecting || forceDisabled || !!DeviceOperations.current;
  const panel = document.getElementById('liteIdleSettings');
  const mode = document.getElementById('liteIdleMode');
  const custom = document.getElementById('liteIdleCustomField');
  const seconds = document.getElementById('liteIdleSeconds');
  const button = document.getElementById('saveLiteIdleButton');
  const twoMinutes = document.getElementById('idleDefaultTwoMinutes');
  const always = document.getElementById('idleDefaultAlways');
  const full = (deviceCapabilities >>> 14) === 0;
  if (twoMinutes) twoMinutes.textContent = full ? '2 分钟' : '2 分钟（默认）';
  if (always) always.textContent = full ? '一直连接（默认）' : '一直连接';
  if (panel) panel.hidden = !available;
  if (mode) mode.disabled = disabled;
  if (custom) custom.hidden = mode?.value !== 'custom';
  if (seconds) seconds.disabled = disabled || mode?.value !== 'custom';
  if (button) button.disabled = disabled;
}

function applyLiteIdleTimeout(timeout) {
  liteIdleTimeout = timeout;
  const mode = document.getElementById('liteIdleMode');
  const seconds = document.getElementById('liteIdleSeconds');
  const state = document.getElementById('liteIdleState');
  const selection = timeout ?? ((deviceCapabilities >>> 14) === 0 ? 0 : LITE_IDLE_TIMEOUT_DEFAULT);
  if (mode) mode.value = LITE_IDLE_TIMEOUT_PRESETS.includes(selection) ? String(selection) : 'custom';
  if (seconds) seconds.value = String(selection || LITE_IDLE_TIMEOUT_DEFAULT);
  if (state) state.textContent = liteIdleDescription();
  updateLiteIdleControls();
  if (rgbLedSupported) updateRgbTimerHint();
}

async function requestLiteIdleTimeout(op, payload, owner, timeoutMs) {
  const response = await broadcastRequest(op, payload, owner, timeoutMs, LITE_IDLE_TIMEOUT_RECORD);
  DeviceOperations.assert(owner);
  if (response.length !== 7) throw new Error('空闲断开设置回读长度错误');
  return response[5] | response[6] << 8;
}

// A user-initiated read extends the current idle window without changing saved settings.
async function extendConnection() {
  if (!gattServer?.connected || isConnecting || DeviceOperations.current || !liteIdleTimeout) return false;
  return runDeviceOperation('idle-timeout', async owner => {
    try {
      const timeout = await requestLiteIdleTimeout(0, [], owner, LITE_PANEL_REPLY_TIMEOUT_MS);
      liteIdleTimeout = timeout;
      showToast(timeout ? '已继续连接，空闲约 ' + timeout + ' 秒后断开' : '设备已设置为一直连接');
      return true;
    } catch (error) {
      if (DeviceOperations.current === owner) showToast('未确认连接状态，请检查设备', 4200);
      throw error;
    }
  });
}

async function saveLiteIdleTimeout() {
  return runDeviceOperation('idle-timeout', async owner => {
    const state = document.getElementById('liteIdleState');
    try {
      if (!liteIdleTimeoutSupported) throw new Error('当前固件不支持设置空闲断开时长。');
      const mode = document.getElementById('liteIdleMode').value;
      const timeout = Number(mode === 'custom' ? document.getElementById('liteIdleSeconds').value : mode);
      const valid = mode === 'custom' ? Number.isInteger(timeout) && timeout >= 1 && timeout <= 65535
        : LITE_IDLE_TIMEOUT_PRESETS.includes(timeout);
      if (!valid) throw new Error('请输入 1–65535 秒的整数时长。');
      state.textContent = '正在保存连接设置…';
      const confirmed = await requestLiteIdleTimeout(1, [timeout & 255, timeout >> 8], owner);
      if (confirmed !== timeout) throw new Error('空闲断开设置确认不一致，请重新连接读取实际值。');
      applyLiteIdleTimeout(confirmed);
      setStatus(`已连接。${liteIdleDescription()}`);
      showToast('连接设置已保存并生效');
      return true;
    } catch (error) {
      if (DeviceOperations.current === owner && state) state.textContent = error.message;
      throw error;
    }
  });
}
let configReadToken = 0;
let migrationExport = null;
let pendingImage = null;
let imageAdjustmentFrame = null, imageAdjustmentTimer = null, imageAdjustmentPending = false;

// An operation owns the complete request/ACK sequence, across individual GATT writes.
const DeviceOperations = {
  current: null,
  begin(kind) {
    if (this.current) throw new Error('设备操作进行中，请等待完成');
    const operation = { kind, generation: connectionGeneration, characteristic: epdCharacteristic };
    this.current = operation;
    this.update();
    return operation;
  },
  assert(operation) {
    if (!operation || this.current !== operation || operation.generation !== connectionGeneration ||
        operation.characteristic !== epdCharacteristic) throw new Error('设备操作已取消或连接已变化');
  },
  end(operation) {
    if (this.current === operation) {
      this.current = null;
      operation.onRelease?.();
      this.update();
    }
  },
  update() {
    updateButtonStatus();
    if (window.ExternalResourceInstaller?.controls) window.ExternalResourceInstaller.controls();
  },
};
if (typeof window !== 'undefined') globalThis.DeviceOperations = window.DeviceOperations = DeviceOperations;

async function runDeviceOperation(kind, action, parent = null) {
  let operation;
  try {
    operation = parent || DeviceOperations.begin(kind);
    DeviceOperations.assert(operation);
    return await action(operation);
  } catch (error) {
    if (!operation || DeviceOperations.current === operation) addLog(error.message || String(error));
    return false;
  } finally {
    if (!parent && operation) DeviceOperations.end(operation);
  }
}

// APP版本号 (便于调试)
const APP_VERSION = '2.3.14';
const APP_BUILD_DATE = '2026-11-24';
const EPD_DEVICE_NAME_PREFIX = 'NRF_EPD';
const SCAN_DURATION_MS = 5000;
const LOG_CONSOLE_STORAGE_KEY = 'epd_log_to_console';
const LOW_BATTERY_THRESHOLD_MV = 2800;
const LOW_BATTERY_WARNING_TEXT = '电压过低，需要更换电池或充电，容易出现传图异常、屏幕异常';
let enableDeviceFilter = true;
let logToConsole = true;
let toastTimer = null;
let screenQuarterTurns = 0; // 面板从原生方向顺时针转过的 90° 次数，独立于照片旋转。
let isConnecting = false;
const LAST_DEVICE_KEY = 'epd.lastDeviceId';
let connectionPhase = '', disconnectHint = '', manualDisconnectDevice = null;

function lastAuthorizedId() {
  try {
    if (webBluetoothSupported() && navigator.bluetooth.getDevices)
      return window.localStorage?.getItem(LAST_DEVICE_KEY);
  } catch (_) { /* Storage may be disabled. */ }
  return null;
}

function showConnectionPhase(message) {
  connectionPhase = message;
  window.ConsoleUI?.updateConnection?.({ connecting: true, phase: message });
}
let lastWeekStartSent = null;
let internalDisconnectInProgress = false;
let internalDisconnectSuppressUntil = 0;
const DFU_PAGE_HANDOFF_KEY = 'epd_dfu_page_handoff';
const LEGACY_PAGE_URL = 'legacy/index.html';

const EpdCmd = {
  SET_PINS: 0x00,
  INIT: 0x01,
  CLEAR: 0x02,
  REFRESH: 0x03,
  SLEEP: 0x04,

  SET_TIME: 0x20,
  SET_WEEK_START: 0x21,
  SET_MODE: 0x22,
  SYNC_TIME_SILENT: 0x23,
  SET_ANNOTATIONS: 0x24,

  WRITE_BLOCK: 0x30,
  QUERY_STATUS: 0x31,
  RESET_TRANSFER: 0x32,

  SET_CONFIG: 0x90,
  SYS_RESET: 0x91,
  SYS_SLEEP: 0x92,
  GET_CONFIG: 0x93,
  SET_LED: 0x94,
  CFG_ERASE: 0x99,
};

const canvasSizes = [
  { name: '1.54_152_152', width: 152, height: 152 },
  { name: '1.54_200_200', width: 200, height: 200 },
  { name: '2.13_212_104', width: 212, height: 104 },
  { name: '2.13_250_122', width: 250, height: 122 },
  { name: '2.66_296_152', width: 296, height: 152 },
  { name: '2.9_296_128', width: 296, height: 128 },
  { name: '2.9_384_168', width: 384, height: 168 },
  { name: '3.5_384_184', width: 384, height: 184 },
  { name: '3.7_416_240', width: 416, height: 240 },
  { name: '3.97_800_480', width: 800, height: 480 },
  { name: '4.2_400_300', width: 400, height: 300 },
  { name: '5.79_792_272', width: 792, height: 272 },
  { name: '5.83_600_448', width: 600, height: 448 },
  { name: '5.83_648_480', width: 648, height: 480 },
  { name: '7.5_640_384', width: 640, height: 384 },
  { name: '7.5_800_480', width: 800, height: 480 },
  { name: '7.5_880_528', width: 880, height: 528 },
  { name: '10.2_960_640', width: 960, height: 640 },
  { name: '10.85_1360_480', width: 1360, height: 480 },
  { name: '11.6_960_640', width: 960, height: 640 },
  { name: '4E_600_400', width: 600, height: 400 },
  { name: '7.3E6', width: 480, height: 800 }
];

function hex2bytes(hex) {
  for (var bytes = [], c = 0; c < hex.length; c += 2)
    bytes.push(parseInt(hex.substr(c, 2), 16));
  return new Uint8Array(bytes);
}

function bytes2hex(data) {
  return new Uint8Array(data).reduce(
    function (memo, i) {
      return memo + ("0" + i.toString(16)).slice(-2);
    }, "");
}

async function readMigrationConfig(owner = null) {
  if (appVersion < NEW_WEB_MIN_FIRMWARE_VERSION) {
    if (legacyConfigDirty) throw new Error('旧固件配置已修改，请等待保存完成后断开重连，再导出备份');
    return Uint8Array.from(lastDeviceConfig);
  }
  const waiter = {token: (++configReadToken & 255), generation: connectionGeneration};
  waiter.promise = new Promise(resolve => { waiter.resolve = resolve; });
  configReadWaiter = waiter;
  try {
    if (!await write(EpdCmd.GET_CONFIG, [waiter.token], true, true, true, owner)) throw new Error('配置读取请求失败');
    const config = await withTimeout(waiter.promise, 30000, '配置读取确认超时');
    if (!config) throw new Error('配置尚未成功保存，未生成迁移备份');
    return config;
  } finally {
    if (configReadWaiter === waiter) configReadWaiter = null;
  }
}

async function exportMigrationBundle() {
  return runDeviceOperation('export', exportMigrationOperation);
}

async function exportMigrationOperation(owner) {
  if (migrationExport) return false;
  if (!epdCharacteristic || !gattServer || !gattServer.connected || !lastDeviceConfig) {
    addLog('请先连接设备并等待配置读取完成');
    return;
  }
  const operation = {generation: connectionGeneration, characteristic: epdCharacteristic};
  migrationExport = operation;
  const checkConnection = () => {
    if (operation.generation !== connectionGeneration || operation.characteristic !== epdCharacteristic ||
        !gattServer || !gattServer.connected) throw new Error('连接已变化，未生成迁移备份');
  };
  try {
    await gattWriteTail;
    checkConnection();
    const config = await readMigrationConfig(owner);
    checkConnection();
    let annotations = Uint8Array.from([65,78,78,79,1,16,0,0,0,0,0,0,0,0,0,0]);
    if (deviceSupports(4)) {
      const editor = window.CalendarAnnotations;
      const deviceAnnotations = editor && await editor.readDeviceAnnotations(owner);
      if (!deviceAnnotations)
        throw new Error('标注读取失败，未生成迁移备份');
      checkConnection();
      annotations = editor.pack(deviceAnnotations, { preserveLegacyCorners: true });
    }
    const bundle = {
      format: 'EPD-MIG1',
      exported_at: new Date().toISOString(),
      epd_config_hex: bytes2hex(config),
      calendar_annotations_hex: bytes2hex(annotations),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2) + '\n'],
                                              {type: 'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = `epd-migration-${Date.now()}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    addLog(`已导出迁移备份：配置 ${config.length} B，标注 ${annotations.length} B`);
    return true;
  } catch (error) {
    addLog(error.message);
    return false;
  } finally {
    if (migrationExport === operation) migrationExport = null;
  }
}

function intToHex(intIn) {
  let stringOut = ("0000" + intIn.toString(16)).substr(-4)
  return stringOut.substring(2, 4) + stringOut.substring(0, 2);
}

async function withTimeout(promise, timeoutMs, timeoutMessage) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resetVariables() {
  manualDisconnectDevice = null;
  for (const cancel of pendingGattWrites) cancel();
  pendingGattWrites.clear();
  DeviceOperations.current = null;
  if (typeof BleTransfer !== 'undefined') BleTransfer.cancel();
  if (window.ExternalResourceInstaller) window.ExternalResourceInstaller.disconnect();
  if (configReadWaiter) configReadWaiter.resolve(null);
  configReadWaiter = null;
  if (broadcastWaiter) broadcastWaiter.resolve(null);
  broadcastWaiter = null;
  if (holidayWaiter) holidayWaiter.resolve(null);
  holidayWaiter = null;
  liteCalendarSyncSupported = false;
  liteCalendarCapacity = 0;
  calendarInventory = null;
  calendarReader?.disconnect();
  calendarReader = null;
  liteTimedTodoSupported = false;
  liteTodo16px = false;
  liteTodoCalendarFont = false;
  liteTodoFontUpload = false;
  liteTodoCounts = false;
  liteIdleTimeoutSupported = false;
  liteIdleTimeout = null;
  if (initWaiter) initWaiter.resolve(false);
  initWaiter = null;
  if (modeWaiter) modeWaiter.resolve(false);
  modeWaiter = null;
  if (timeWaiter) timeWaiter.resolve(false);
  window.ClockDrift?.disconnect();
  clockTrimSupported = false;
  timeWaiter = null;
  modeTimeConfirmed = false;
  confirmedDisplayMode = null;
  if (displayWaiter) displayWaiter.resolve(false);
  displayWaiter = null;
  if (window.CalendarAnnotations) {
    window.CalendarAnnotations.cancelCommitWait();
    if (window.CalendarAnnotations.cancelLoad) window.CalendarAnnotations.cancelLoad();
  }
  connectionGeneration++;
  gattWriteTail = Promise.resolve();
  gattServer = null;
  epdService = null;
  epdCharacteristic = null;
  appVersion = null;
  firmwareRevision = null;
  deviceCapabilities = 0;
  deviceCapabilitiesKnown = false;
  deviceModelId = null;
  savedBroadcastInterval = null;
  const broadcastState = document.getElementById('liteBroadcastState');
  if (broadcastState) broadcastState.textContent = '';
  broadcastScheduleSupported = false;
  rgbLedSupported = rgbPwmSupported = rgbTimerSupported = false;
  resetRgbLed();
  deviceTimeStatus = null;
  lastDeviceConfig = null;
  legacyConfigDirty = false;
  const status = document.getElementById('status');
  if (status?.parentElement) { status.parentElement.style.display = 'none'; status.operation = null; }
  negotiatedDataLength = 0;
  driverInitHasPinAck = null;
  document.getElementById('mtusize').value = 20;
}

function formatVoltageDisplay(voltageMv) {
  return `${(voltageMv / 1000).toFixed(2)} V (${voltageMv} mV)`;
}

function updateFirmwareVersionDisplay(version = null) {
  const firmwareVersion = document.getElementById('firmwareVersion');
  if (firmwareVersion) firmwareVersion.innerText = typeof version === 'number' ? `0x${version.toString(16)}${firmwareRevision == null ? '' : ' · r' + firmwareRevision}` : '—';
  const profile = document.getElementById('firmwareProfile');
  if (profile) profile.innerText = typeof version === 'number' ? deviceProfileLabel() : '—';
}

function updateBatteryVoltageDisplay(voltageMv = null, fallbackText = '—') {
  const batteryVoltage = document.getElementById('batteryVoltage');
  const batteryWarning = document.getElementById('batteryWarning');
  if (!batteryVoltage) return;

  if (typeof voltageMv === 'number' && Number.isFinite(voltageMv)) {
    batteryVoltage.innerText = formatVoltageDisplay(voltageMv);
    batteryVoltage.classList.toggle('low', voltageMv <= LOW_BATTERY_THRESHOLD_MV);
    if (batteryWarning) {
      if (voltageMv <= LOW_BATTERY_THRESHOLD_MV) {
        batteryWarning.innerText = LOW_BATTERY_WARNING_TEXT;
        batteryWarning.style.display = 'inline';
      } else {
        batteryWarning.innerText = '';
        batteryWarning.style.display = 'none';
      }
    }
  } else {
    batteryVoltage.innerText = fallbackText;
    batteryVoltage.classList.remove('low');
    if (batteryWarning) {
      batteryWarning.innerText = '';
      batteryWarning.style.display = 'none';
    }
  }
}

function getWireCommand(cmd) {
  if (!Number.isInteger(appVersion) || EpdFirmwarePolicy.isNewFirmware(appVersion)) return cmd;
  // The same page boundary selects the original or current command IDs.
  switch (cmd) {
    case EpdCmd.REFRESH: return 0x05;
    case EpdCmd.SLEEP: return 0x06;
    case EpdCmd.WRITE_BLOCK: return 0x31;
    case EpdCmd.QUERY_STATUS: return 0x32;
    case EpdCmd.RESET_TRANSFER: return 0x33;
    default: return cmd;
  }
}

async function write(cmd, data, withResponse = true, logPayload = true, serialize = true, owner = null, rawPacket = false) {
  const allowed = () => (!DeviceOperations.current || DeviceOperations.current === owner) &&
    (!owner || (DeviceOperations.current === owner && owner.generation === connectionGeneration));
  if (!allowed()) { addLog('设备操作进行中，请等待完成'); return false; }
  if (window.ExternalResourceInstaller && window.ExternalResourceInstaller.busy() && cmd !== 0x26 && !owner) {
    addLog('外置 Flash 正在更新，请等待完成');
    return false;
  }
  if (migrationExport && cmd !== EpdCmd.GET_CONFIG &&
      !(cmd === EpdCmd.SET_ANNOTATIONS && data && data[0] === 2)) {
    addLog('正在导出迁移备份，请完成后再修改设备');
    return false;
  }
  if (!epdCharacteristic || !gattServer || !gattServer.connected) {
    addLog("服务不可用，请检查蓝牙连接");
    return false;
  }
  const confirmControl = !rawPacket && EpdFirmwarePolicy.isNewFirmware(appVersion) &&
    (cmd === EpdCmd.CLEAR || cmd === EpdCmd.REFRESH || cmd === EpdCmd.SET_LED);
  if (!rawPacket && (cmd === EpdCmd.INIT || cmd === EpdCmd.SET_MODE || confirmControl)) serialize = true;
  const characteristic = epdCharacteristic;
  const generation = connectionGeneration;
  const makePayload = value => {
    if (typeof value === 'string') value = hex2bytes(value);
    const wireCommand = rawPacket ? cmd : getWireCommand(cmd);
    return value ? [wireCommand, ...value] : [wireCommand];
  };
  // Time synchronization supplies a factory so GATT queue waits do not age
  // its timestamp. Other writes keep their payload snapshot from enqueue.
  let payload = typeof data === 'function' ? null : makePayload(data);
  const operationBody = async () => {
    if (!allowed() || generation !== connectionGeneration || characteristic !== epdCharacteristic ||
        !gattServer || !gattServer.connected) {
      addLog("服务已变更，放弃过期的蓝牙写入");
      return false;
    }
    if (payload === null) payload = makePayload(data());
    if (!devicePacketSupported(payload)) {
      addLog('当前设备不支持此功能，命令未发送。');
      return false;
    }
    let waiter = null;
    let modeReply = null;
    let displayReply = null;
    if (!rawPacket && cmd === EpdCmd.INIT && EpdFirmwarePolicy.isNewFirmware(appVersion)) {
      waiter = { token: (++initToken & 255), generation };
      waiter.promise = new Promise(resolve => { waiter.resolve = resolve; });
      initWaiter = waiter;
      payload = [cmd, payload.length > 1 ? payload[1] : 0xff, waiter.token, ...payload.slice(2)];
    }
    if (!rawPacket && cmd === EpdCmd.SET_MODE && EpdFirmwarePolicy.isNewFirmware(appVersion)) {
      if (payload.length !== 9) return false;
      modeReply = { token: (++modeToken & 255), generation, mode: payload[1] };
      modeReply.promise = new Promise(resolve => { modeReply.resolve = resolve; });
      modeWaiter = modeReply;
      payload[2] = modeReply.token;
    }
    if (confirmControl) {
      if (cmd === EpdCmd.SET_LED) {
        const size = payload[1] <= 7 ? 2 : rgbPwmSupported && [8, 9].includes(payload[1]) ? 5 : 0;
        if (!size || (payload.length !== size && !(rgbTimerSupported && payload.length === size + 2))) return false;
      } else if (payload.length > 2) return false;
      displayReply = { token: (++displayToken & 255), generation, command: cmd };
      displayReply.promise = new Promise(resolve => { displayReply.resolve = resolve; });
      displayWaiter = displayReply;
      payload = [cmd, payload.length > 1 ? payload[1] : (cmd === EpdCmd.CLEAR ? 1 : 0), displayReply.token, ...payload.slice(2)];
    }
    if (logPayload) addLog(bytes2hex(payload), '⇑');
    // Legacy firmware has no confirmed readback. Do not export a stale cache
    // after any command that may change it, even if its GATT result is lost.
    const cachedMode = lastDeviceConfig ? lastDeviceConfig[11] : 0xff;
    const entersPictureMode =
      cmd === EpdCmd.CLEAR || cmd === EpdCmd.REFRESH ||
      cmd === EpdCmd.WRITE_BLOCK;
    if (rawPacket || entersPictureMode || modeReply || cmd === EpdCmd.SET_CONFIG ||
        cmd === EpdCmd.SET_PINS || cmd === EpdCmd.CFG_ERASE || cmd === EpdCmd.INIT)
      confirmedDisplayMode = null;
    if (appVersion < NEW_WEB_MIN_FIRMWARE_VERSION && lastDeviceConfig && (
        rawPacket || cmd === EpdCmd.SET_CONFIG || cmd === EpdCmd.SET_PINS || cmd === EpdCmd.CFG_ERASE ||
        (entersPictureMode && cachedMode !== 0) ||
        (cmd === EpdCmd.INIT && payload.length > 1 && payload[1] !== 0xff && payload[1] !== lastDeviceConfig[7]) ||
        (cmd === EpdCmd.SET_WEEK_START && payload[1] !== lastDeviceConfig[12]) ||
        (cmd === EpdCmd.SET_MODE && payload[1] !== lastDeviceConfig[11]) ||
        (cmd === EpdCmd.SET_TIME && payload.length > 6 && payload[6] !== lastDeviceConfig[11])))
      legacyConfigDirty = true;
    try {
      await boundedGattWrite(characteristic, Uint8Array.from(payload), withResponse);
      if (waiter && !await withTimeout(waiter.promise, 30000, "屏幕初始化确认超时")) return false;
      if (modeReply && !await withTimeout(modeReply.promise, 45000, "模式应用确认超时")) return false;
      if (modeReply && generation === connectionGeneration) {
        modeTimeConfirmed = true;
        confirmedDisplayMode = modeReply.mode;
      }
      if (displayReply && !await withTimeout(displayReply.promise, cmd === EpdCmd.SET_LED ? 5000 : 90000,
          cmd === EpdCmd.SET_LED ? '指示灯确认超时' : '屏幕刷新确认超时')) return false;
    } catch (e) {
      console.error(e);
      if (e.message) addLog("write: " + e.message);
      return false;
    } finally {
      if (waiter && initWaiter === waiter) initWaiter = null;
      if (modeReply && modeWaiter === modeReply) modeWaiter = null;
      if (displayReply && displayWaiter === displayReply) displayWaiter = null;
    }
    return generation === connectionGeneration && characteristic === epdCharacteristic &&
      !!gattServer && gattServer.connected;
  };
  const operation = serialize ? gattWriteTail.then(operationBody) : operationBody();
  /* Keep the serialized queue alive after a failed write, while preserving
   * the result for the caller that owns this operation.  Stream packets can
   * explicitly bypass this queue and use a bounded burst. */
  if (serialize) {
    gattWriteTail = operation.catch(() => {});
  }
  return operation;
}

async function writeRawPacket(bytes, owner = null) {
  if (!bytes || !bytes.length) return false;
  return write(bytes[0], bytes.subarray(1), true, true, true, owner, true);
}

// RLE packets can represent very different pixel counts. Estimate time from
// completed packets, excluding the reset and verification gaps between layers.
function imagePacketEstimator() {
  let lastTime, lastBlock, rate = 0;
  return (sent, remaining, now = Date.now()) => {
    if (sent === 1 || now < lastTime) {
      lastTime = now;
      lastBlock = sent;
    } else if (now - lastTime >= 400) {
      const sample = (sent - lastBlock) * 1000 / (now - lastTime);
      rate = rate ? rate * 0.65 + sample * 0.35 : sample;
      lastTime = now;
      lastBlock = sent;
    }
    return rate ? Math.ceil(remaining / rate) : 0;
  };
}

// CRC-verified image transfer; a failed sequential stream restarts its layer.
async function writeImageCRC(data, step = 'bw', owner = null, blocks = null, offset = 0, size = data.length, estimate = null, laterBlocks = 0) {
  const name = step === 'bw' ? '黑白' : step === 'red' ? '红色' : '颜色';
  // Count original bytes even when RLE blocks differ in size or a retry restarts the layer.
  let layerBytes = 0, attempt = 0;
  const progress = document.getElementById('imageTransferProgress');
  await BleTransfer.sendImageWithResume(data, step, (sent, total, info) => {
    if (owner) DeviceOperations.assert(owner);
    if (sent === 1) { layerBytes = 0; attempt++; }
    layerBytes += blocks?.[sent - 1]?.rawBytes ?? data.length / total;
    const done = Math.min(size, offset + layerBytes);
    if (progress) {
      progress.max = size;
      progress.value = done;
      progress.hidden = false;
    }
    const speed = info?.bytesPerSecond;
    const eta = estimate ? estimate(sent, total - sent + laterBlocks)
      : speed > 0 ? Math.ceil((size - done) / speed) : 0;
    const stats = speed > 0 ? ' · ' + (speed / 1024).toFixed(1) + ' KiB/s' : '';
    const retry = attempt > 1 ? '（第 ' + (attempt - 1) + ' 次重传）' : '';
    const remaining = sent === total ? ' · 等待图层校验' : eta > 0 ? ' · 预计剩余 ' + eta + ' 秒' : ' · 测速中';
    setStatus(name + '图层' + retry + ' · ' + Math.floor(100 * done / size) + '% · ' +
      (done / 1024).toFixed(1) + ' / ' + (size / 1024).toFixed(1) + ' KiB' + stats + remaining);
  }, owner, blocks);
  return true;
}

async function setDriver() {
  if (!confirm('确认设置驱动配置？此操作将重新初始化屏幕。')) return;
  return runDeviceOperation('control', async owner => {
    const pinsText = document.getElementById('epdpins').value;
    const modelText = document.getElementById('epddriver').value;
    if (!/^(?:[a-f0-9]{2}){7,8}$/i.test(pinsText) || !/^[a-f0-9]{2}$/i.test(modelText)) {
      addLog('引脚或驱动型号格式错误');
      return;
    }
    const pins = hex2bytes(pinsText);
    const model = parseInt(modelText, 16);
    const send = (cmd, data) => write(cmd, data, true, true, true, owner);
    const matches = actual => pins.every((value, i) => actual[i === 7 ? 10 : i] === value) &&
      (model === 0xff || actual[7] === model);

    if (!EpdFirmwarePolicy.isNewFirmware(appVersion)) {
      const sent = await send(EpdCmd.SET_PINS, pins) && await send(EpdCmd.INIT, [model]);
      addLog(sent ? '驱动配置已发送，旧固件需要重连核对' : '驱动设置失败，请检查连接');
      return;
    }

    driverInitHasPinAck = null;
    const initialized = await send(EpdCmd.INIT, [model, ...pins]);
    DeviceOperations.assert(owner);
    if (driverInitHasPinAck !== false && !initialized) {
      addLog('驱动初始化失败，请检查连接和引脚配置');
      return;
    }
    try {
      let actual = await readMigrationConfig(owner);
      if (driverInitHasPinAck === false && (!initialized || !matches(actual))) {
        // Older 0x21 firmware ignores the appended pins. Keep its explicit
        // two-command flow and restore the saved pins after a failed INIT.
        if (model !== 0xff && actual[7] !== model) {
          addLog('当前固件不支持所选驱动型号，引脚未修改');
          return;
        }
        const previous = Uint8Array.of(...actual.slice(0, 7), actual[10]);
        if (!await send(EpdCmd.SET_PINS, pins)) throw new Error('引脚写入失败');
        if (!await send(EpdCmd.INIT, [model])) {
          DeviceOperations.assert(owner);
          const restored = await send(EpdCmd.SET_PINS, previous);
          const saved = restored ? await readMigrationConfig(owner) : null;
          const verified = saved && previous.every((value, i) => saved[i === 7 ? 10 : i] === value);
          addLog(verified ? '驱动初始化失败，已恢复原引脚' : '驱动初始化失败，无法确认原引脚已恢复');
          return;
        }
        actual = await readMigrationConfig(owner);
      }
      DeviceOperations.assert(owner);
      addLog(matches(actual) ? '驱动配置已设置' : '设备回读与请求不一致，请检查引脚冲突和驱动型号');
    } catch (error) {
      if (DeviceOperations.current === owner) addLog('未能确认驱动配置已保存，请重新读取');
    }
  });
}

// 辅助函数：获取星期第一天设置
function getWeekStart() {
  const weekStartValue = document.getElementById('weekStart').value;
  return weekStartValue !== null && weekStartValue !== '' ? parseInt(weekStartValue) : 0;
}

// 辅助函数：构建时间数据包
function buildTimeData(mode = null) {
  const now = new Date();
  const offsetMinutes = -now.getTimezoneOffset();
  const timezoneHours = Math.trunc(offsetMinutes / 60);
  // The existing wire field stores whole hours. Carry the remaining minutes
  // in the epoch so the device still receives the exact local wall clock.
  const timestamp = Math.floor(now.getTime() / 1000) + (offsetMinutes - timezoneHours * 60) * 60;
  const payload = [
    (timestamp >> 24) & 0xFF,
    (timestamp >> 16) & 0xFF,
    (timestamp >> 8) & 0xFF,
    timestamp & 0xFF,
    timezoneHours
  ];
  if (mode !== null && mode !== undefined) payload.push(mode);
  return new Uint8Array(payload);
}

// 辅助函数：发送时间同步命令
async function sendTimeCommand(mode, modeName) {
  return runDeviceOperation('mode', owner => sendModeOperation(mode, modeName, owner));
}

async function sendModeOperation(mode, modeName, owner) {
  if (!deviceModeSupported(mode)) {
    addLog(`当前设备不支持${modeName}，命令未发送。`);
    return false;
  }
  if (!EpdFirmwarePolicy.isNewFirmware(appVersion)) {
    addLog(`${modeName}需要固件 0x${NEW_WEB_MIN_FIRMWARE_VERSION.toString(16).toUpperCase()} 或更高，请使用对应网页`);
    return false;
  }
  const weekStart = getWeekStart();
  const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  let clockBase;
  const payload = () => {
    const bytes = new Uint8Array(8);
    bytes[0] = mode;
    bytes[2] = weekStart;
    bytes.set(buildTimeData(), 3);
    clockBase = window.ClockDrift?.beginSync(bytes.subarray(3));
    return bytes;
  };
  if (await write(EpdCmd.SET_MODE, payload, true, true, true, owner)) {
    window.ClockDrift?.confirm(clockBase);
    lastWeekStartSent = weekStart;
    addLog(`${modeName}已由设备接受，星期第一天为${weekDays[weekStart]}。`);
    addLog('设备正在刷新屏幕，无需断开蓝牙；请等待刷新完成。');
    return true;
  }
  addLog(`${modeName}未被设备接受，请稍后重试。`);
  return false;
}

function recordDataLength(value) {
  if (!Number.isInteger(value) || value < 20 || value > 244) return;
  negotiatedDataLength = value;
  document.getElementById('mtusize').value = value;
}

function currentMtuValue() {
  const mtu = parseInt(document.getElementById('mtusize').value, 10);
  return Number.isFinite(mtu) ? mtu : 0;
}

async function waitForNegotiatedMtu(timeoutMs = 2000) {
  if (negotiatedDataLength > 0) {
    return true;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 100));
    if (negotiatedDataLength > 0) {
      return true;
    }
  }
  return negotiatedDataLength > 0;
}

async function syncBeforeDisconnect(owner) {
  const waiter = { generation: connectionGeneration };
  waiter.promise = new Promise(resolve => { waiter.resolve = resolve; });
  // Arm at the head of the GATT queue, before even a synchronous notification.
  const payload = () => {
    const bytes = buildTimeData();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    waiter.expected = view.getUint32(0) + view.getInt8(4) * 3600;
    waiter.sentAt = Date.now();
    waiter.clockBase = window.ClockDrift?.beginSync(bytes);
    timeWaiter = waiter;
    return bytes;
  };
  try {
    const sent = write(EpdCmd.SYNC_TIME_SILENT, payload, true, true, true, owner);
    const confirmed = await withTimeout(sent.then(ok => ok && waiter.promise), 8000, '等待设备确认校时超时');
    if (confirmed) window.ClockDrift?.confirm(waiter.clockBase);
    return confirmed;
  } catch (error) {
    addLog(error.message);
    return false;
  } finally {
    if (timeWaiter === waiter) timeWaiter = null;
  }
}

async function disconnectFromConsole() {
  const device = bleDevice;
  if (!device?.gatt.connected) return false;
  return runDeviceOperation('disconnecting', async owner => {
    if (!modeTimeConfirmed && EpdFirmwarePolicy.isNewFirmware(appVersion)) {
      addLog('断开前正在校时，等待设备回传时间…');
      const confirmed = await syncBeforeDisconnect(owner);
      DeviceOperations.assert(owner);
      if (!confirmed) {
        const message = '未确认设备时间，已保留连接。请稍后再次点击「断开」。';
        addLog(message);
        showToast(message, 5000);
        return false;
      }
      addLog('设备已回传校准后的时间，正在断开。');
    }
    if (device !== bleDevice || !device.gatt.connected) return false;
    manualDisconnectDevice = device;
    try { device.gatt.disconnect(); }
    catch (error) { manualDisconnectDevice = null; throw error; }
    return true;
  });
}

function displayModeName(mode) {
  if (mode === 1) return '日历模式';
  if (mode === 3) return '全屏时钟';
  if (mode === 4) return '待办+日历';
  if (mode === 5) return '全屏待办';
  return '时钟+日历';
}

async function displaySavedTodo(mode, owner) {
  if (confirmedDisplayMode === mode && lastWeekStartSent === getWeekStart())
    return syncBeforeDisconnect(owner);
  const accepted = await sendModeOperation(mode, displayModeName(mode), owner);
  window.FirstUseGuide?.modeResult(mode, accepted);
  return accepted;
}

async function syncTime(mode) {
  const modeName = displayModeName(mode);
  let confirmMsg = `确认切换到${modeName}？`;
  if (mode === 2 || mode === 3) {
    confirmMsg += '\n\n⚠️ 警告：分钟刷新会加速屏幕老化导致损坏！\n• 请勿长时间使用\n• 费电';
  }
  if (!confirm(confirmMsg)) return false;

  const accepted = await sendTimeCommand(mode, modeName);
  window.FirstUseGuide?.modeResult(mode, accepted);
  return accepted;
}

// 全屏时钟 (MODE_CLOCK=3，仅适用于 UC8179 7.5 寸)
async function syncTimeLegacy() {
  if (!confirm('确认切换到全屏时钟？\n\n⚠️ 警告：分钟刷新会加速屏幕老化导致损坏！\n• 请勿长时间使用\n• 此模式仅适用于UC8179 7.5寸屏幕\n• 费电')) return;

  await sendTimeCommand(3, '全屏时钟');
}

async function clearScreen() {
  if (confirm('确认清除屏幕内容?')) {
    return runDeviceOperation('control', async owner => {
      if (!await write(EpdCmd.CLEAR, null, true, true, true, owner)) return false;
      DeviceOperations.assert(owner);
      addLog(EpdFirmwarePolicy.isNewFirmware(appVersion) ? '设备已确认清屏完成。' : '清屏指令已发送，请等待屏幕刷新完成。');
    });
  }
}

async function restartDevice() {
  return runDeviceOperation('restarting', async owner => {
    if (!gattServer?.connected || !bleDevice?.gatt.connected)
      throw new Error('请先连接设备再重启');
    const device = bleDevice;
    let disconnected = false, resolveDisconnect;
    const disconnectedPromise = new Promise(resolve => { resolveDisconnect = resolve; });
    const onDisconnect = () => { disconnected = true; resolveDisconnect(); };
    device.addEventListener('gattserverdisconnected', onDisconnect);
    try {
      addLog('正在发送系统重启指令…');
      const sent = await write(EpdCmd.SYS_RESET, null, true, true, true, owner);
      if (!disconnected && owner.generation !== connectionGeneration) return false;
      if (!disconnected) {
        try { await withTimeout(disconnectedPromise, 5000, '等待重启断连超时'); }
        catch (_) { /* GATT acceptance does not confirm that the MCU rebooted. */ }
      }
      if (device !== bleDevice || (owner.generation !== connectionGeneration &&
          (gattServer?.connected || isConnecting || DeviceOperations.current))) return false;
      const message = disconnected
        ? '设备已断开，请稍后点击“重连”确认重启后的状态。'
        : sent ? '系统重启指令已发送，尚未检测到断连，请稍后重连确认。'
          : '系统重启指令发送失败，请检查蓝牙连接后重试。';
      addLog(message);
      showToast(message, 4200);
      return sent || disconnected;
    } finally {
      device.removeEventListener('gattserverdisconnected', onDisconnect);
    }
  });
}

async function sendcmd() {
  const cmdTXT = document.getElementById('cmdTXT').value;
  if (cmdTXT == '') return;
  if (!confirm('确认发送命令？此操作可能影响设备状态。')) return;
  const bytes = hex2bytes(cmdTXT);
  return runDeviceOperation('control', async owner => {
    if (await writeRawPacket(bytes, owner)) addLog("命令已发送");
  });
}

function convertUC8159(blackWhiteData, redWhiteData) {
  const halfLength = blackWhiteData.length;
  let payloadData = new Uint8Array(halfLength * 4);
  let payloadIdx = 0;
  let black_data, color_data, data;
  for (let i = 0; i < halfLength; i++) {
    black_data = blackWhiteData[i];
    color_data = redWhiteData[i];
    for (let j = 0; j < 8; j++) {
      if ((color_data & 0x80) == 0x00) data = 0x04;  // red
      else if ((black_data & 0x80) == 0x00) data = 0x00;  // black
      else data = 0x03;  // white
      data = (data << 4) & 0xFF;
      black_data = (black_data << 1) & 0xFF;
      color_data = (color_data << 1) & 0xFF;
      j++;
      if ((color_data & 0x80) == 0x00) data |= 0x04;  // red
      else if ((black_data & 0x80) == 0x00) data |= 0x00;  // black
      else data |= 0x03;  // white
      black_data = (black_data << 1) & 0xFF;
      color_data = (color_data << 1) & 0xFF;
      payloadData[payloadIdx++] = data;
    }
  }
  return payloadData;
}

async function sendimg() {
  return runDeviceOperation('image', sendImageOperation);
}

async function sendImageOperation(owner) {
  if (cropManager.isCropMode()) {
    alert("请先完成图片裁剪！发送已取消。");
    return;
  }

  if (!prepareCanvasExport()) return;

  const ditherMode = document.getElementById('ditherMode').value;
  if (ditherMode === 'sixColor' || ditherMode === 'fourColor') {
    // 现有固件支持黑白和黑白红，其他颜色模式保留预览与数组导出。
    const message = ditherMode === 'sixColor'
      ? '当前固件不支持发送六色图片；可下载预览或导出数组。'
      : '当前固件不支持发送四色图片；可下载预览或导出数组。';
    addLog(message); showToast(message); return;
  }
  const epdDriverSelect = document.getElementById('epddriver');
  const selectedOption = epdDriverSelect.options[epdDriverSelect.selectedIndex];
  const driverSize = selectedOption.getAttribute('data-size');

  const native = nativeCanvasSize();
  let expectedWidth = native.width;
  let expectedHeight = native.height;
  if (driverSize) {
    const parts = driverSize.split('_');
    if (parts.length >= 3) {
      expectedWidth = parseInt(parts[1], 10);
      expectedHeight = parseInt(parts[2], 10);
    }
  }

  if (native.width !== expectedWidth || native.height !== expectedHeight) {
    const message = `当前方向需要 ${native.width}×${native.height} 的屏幕，请将屏幕原生尺寸设为 ${expectedWidth}×${expectedHeight}。`;
    addLog(message);
    showToast(message);
    return;
  }
  if (deviceIsLite420BW() && ditherMode !== 'blackWhiteColor') {
    addLog('当前黑白屏不支持红色图层，请先切换为黑白模式');
    return;
  }
  if (selectedOption.getAttribute('data-color') !== ditherMode) {
    if (!confirm("警告：颜色模式和驱动不匹配，是否继续？")) return;
  }

  const operationStartedAt = new Date().getTime();
  startTime = operationStartedAt;
  const status = document.getElementById("status");
  status.operation = owner;
  const progress = document.getElementById('imageTransferProgress');
  if (progress) progress.hidden = true;
  setStatus('正在准备图片，请保持页面在前台…');
  status.parentElement.style.display = "block";
  const hideStatusBar = () => {
    if (owner.generation === connectionGeneration && status.operation === owner) status.parentElement.style.display = "none";
  };

  const processedData = processImageData(panelImageData(), ditherMode);
  updateButtonStatus(true);

  const mtuReady = await waitForNegotiatedMtu();
  DeviceOperations.assert(owner);
  if (!mtuReady) {
    addLog("尚未收到MTU，发送一次INIT用于协商（不作为常规传图步骤）");
    if (!await write(EpdCmd.INIT, epdDriverSelect.value, true, true, true, owner)) {
      addLog("屏幕初始化失败，取消发送");
      updateButtonStatus();
      hideStatusBar();
      return;
    }
    if (!await waitForNegotiatedMtu()) {
      addLog("未收到有效的蓝牙可用长度，取消发送");
      updateButtonStatus();
      hideStatusBar();
      return;
    }
  }

  if (typeof BleTransfer === 'undefined') {
    addLog('CRC 传图模块未加载，请刷新网页后重试');
    updateButtonStatus();
    hideStatusBar();
    return;
  }
  addLog("使用CRC校验传输模式");

  const layers = [];
  if (ditherMode === 'fourColor') {
    layers.push([processedData, 'color']);
  } else if (ditherMode === 'threeColor') {
    const halfLength = Math.floor(processedData.length / 2);
    const blackWhiteData = processedData.slice(0, halfLength);
    const redWhiteData = processedData.slice(halfLength);
    if (epdDriverSelect.value === '08' || epdDriverSelect.value === '09') {
      layers.push([convertUC8159(blackWhiteData, redWhiteData), 'bw']);
    } else {
      layers.push([blackWhiteData, 'bw'], [redWhiteData, 'red']);
    }
  } else if (ditherMode === 'blackWhiteColor') {
    if (epdDriverSelect.value === '08' || epdDriverSelect.value === '09') {
      const emptyData = new Uint8Array(processedData.length).fill(0xFF);
      layers.push([convertUC8159(processedData, emptyData), 'bw']);
    } else {
      layers.push([processedData, 'bw']);
    }
  } else {
    addLog("当前固件不支持此颜色模式。");
    updateButtonStatus();
    hideStatusBar();
    return;
  }

  const transferStartedAt = new Date().getTime();
  try {
    // Check every layer before the first RESET. In particular, a highly
    // compressible black plane does not guarantee that the red one fits.
    const plans = layers.map(([data, step]) => BleTransfer.planLayer(data, step));
    const size = layers.reduce((sum, [data]) => sum + data.length, 0);
    const estimate = imagePacketEstimator();
    let laterBlocks = plans.reduce((sum, blocks) => sum + blocks.length, 0);
    let offset = 0;
    for (const [i, [data, step]] of layers.entries()) {
      laterBlocks -= plans[i].length;
      await writeImageCRC(data, step, owner, plans[i], offset, size, estimate, laterBlocks);
      offset += data.length;
    }
  } catch (e) {
    if (DeviceOperations.current !== owner) return;
    showToast('图片传输失败，请检查连接后重新发送。详情见操作日志。', 4600);
    addLog(`传图失败: ${e.message || e}`);
    updateButtonStatus();
    hideStatusBar();
    return;
  }

  DeviceOperations.assert(owner);
  const transferFinishedAt = new Date().getTime();
  const transferTime = ((transferFinishedAt - transferStartedAt) / 1000).toFixed(3);
  const transferCompletion = `传图完成！传图耗时: ${transferTime}s，等待屏幕刷新…`;
  addLog(transferCompletion);
  if (progress) progress.hidden = true;
  setStatus(transferCompletion);
  const confirmsRefresh = EpdFirmwarePolicy.isNewFirmware(appVersion);
  const refreshStartedAt = new Date().getTime();
  const refreshOk = await write(EpdCmd.REFRESH, null, true, true, true, owner);
  const refreshFinishedAt = new Date().getTime();
  DeviceOperations.assert(owner);
  updateButtonStatus();
  const isConnectedNow = !!(gattServer && gattServer.connected && bleDevice && bleDevice.gatt && bleDevice.gatt.connected);
  if (!refreshOk) {
    if (!isConnectedNow) {
      const disconnectedTip = '发送完成后设备连接已断开，请点击“重连”继续操作。';
      addLog(disconnectedTip);
      showToast(disconnectedTip);
    } else {
      addLog('刷新指令发送失败，图片数据可能已过期，请重新发送完整图片。');
      showToast('屏幕刷新未确认，请重新发送完整图片。', 4600);
    }
    hideStatusBar();
    return;
  }

  const refreshTime = ((refreshFinishedAt - refreshStartedAt) / 1000).toFixed(3);
  const totalTime = ((refreshFinishedAt - operationStartedAt) / 1000).toFixed(3);
  const completion = confirmsRefresh
    ? `图片刷新完成！传图耗时: ${transferTime}s · 刷新耗时: ${refreshTime}s · 总耗时: ${totalTime}s`
    : `图片发送完成！传图耗时: ${transferTime}s · 刷新指令已发送，屏幕刷新中。`;
  addLog(completion);
  setStatus(completion);
  if (confirmsRefresh) {
    owner.refreshConfirmed = true;
    showToast('图片已刷新到屏幕');
  }
  if (!confirmsRefresh) addLog("屏幕刷新完成前请不要操作。");
  // 刷新确认后主动让面板进入睡眠以省电：命令无响应等待，失败只记录日志，
  // 不改变本次图片发送已成功的结果。旧固件（无 0xAB 刷新确认）不发。
  if (confirmsRefresh && isConnectedNow && DeviceOperations.current === owner) {
    if (!await write(EpdCmd.SLEEP, null, false, false, true, owner))
      addLog('面板睡眠指令发送失败，不影响本次图片发送结果。');
  }
  if (!isConnectedNow) {
    const disconnectedTip = '图片已发送，设备连接已断开，请点击“重连”继续操作。';
    addLog(disconnectedTip);
    showToast(disconnectedTip);
  }
  setTimeout(() => {
    hideStatusBar();
  }, 5000);
}

function downloadDataArray() {
  if (cropManager.isCropMode()) {
    alert("请先完成图片裁剪！下载已取消。");
    return;
  }

  if (!prepareCanvasExport()) return;
  const mode = document.getElementById('ditherMode').value;
  const imageData = panelImageData();
  const processedData = processImageData(imageData, mode);

  if (mode === 'sixColor' && processedData.length !== canvas.width * canvas.height) {
    console.log(`错误：预期${canvas.width * canvas.height}字节，但得到${processedData.length}字节`);
    addLog('数组大小不匹配。请检查图像尺寸和模式。');
    return;
  }

  const dataLines = [];
  for (let i = 0; i < processedData.length; i++) {
    const hexValue = (processedData[i] & 0xff).toString(16).padStart(2, '0');
    dataLines.push(`0x${hexValue}`);
  }

  const formattedData = [];
  for (let i = 0; i < dataLines.length; i += 16) {
    formattedData.push(dataLines.slice(i, i + 16).join(', '));
  }

  const colorModeValue = mode === 'sixColor' ? 0 : mode === 'fourColor' ? 1 : mode === 'blackWhiteColor' ? 2 : 3;
  const arrayContent = [
    'const uint8_t imageData[] PROGMEM = {',
    formattedData.join(',\n'),
    '};',
    `const uint16_t imageWidth = ${imageData.width};`,
    `const uint16_t imageHeight = ${imageData.height};`,
    `const uint8_t colorMode = ${colorModeValue};`
  ].join('\n');

  const blob = new Blob([arrayContent], { type: 'text/plain' });
  const link = document.createElement('a');
  link.download = 'imagedata.h';
  link.href = URL.createObjectURL(blob);
  link.click();
  URL.revokeObjectURL(link.href);
}

function updateModeButtons(disabled = false) {
  for (const [id, mode] of [['calendarmodebutton', 1], ['clockmodebutton', 2],
       ['legacyclockbutton', 3], ['todocalendarmodebutton', 4], ['todofullmodebutton', 5]]) {
    const button = document.getElementById(id);
    if (!button) continue;
    const modelOk = mode !== 3 || ['06', '07'].includes(document.getElementById('epddriver')?.value);
    const supported = deviceModeSupported(mode) && modelOk;
    button.disabled = !!disabled || !supported || (mode >= 4 && !EpdFirmwarePolicy.isNewFirmware(appVersion));
    button.style.display = supported ? (mode === 3 ? 'inline-block' : '') : 'none';
  }
}

function rgbLedPinsAvailable() {
  return !lastDeviceConfig || (lastDeviceConfig[9] === 18 &&
    ![...lastDeviceConfig.slice(0, 7), lastDeviceConfig[8], lastDeviceConfig[10]]
      .some(pin => pin >= 16 && pin <= 18));
}

function stopRgbEffect() {
  if (rgbEffect) clearTimeout(rgbEffect.timer);
  rgbEffect = null;
}

function cancelRgbTimer() {
  clearTimeout(rgbOffTimer);
  rgbOffTimer = rgbDeadline = null;
}

function resetRgbLed() {
  if (rgbOffRequest && (rgbOffRequest.waiting || !rgbLedSupported || !rgbLedPinsAvailable())) {
    rgbOffRequest.resolve(false);
    rgbOffRequest = null;
  }
  stopRgbEffect();
  cancelRgbTimer();
  rgbLedMask = 0;
  rgbPacket = [0];
  rgbUnconfirmed = false;
}

// Keep the selected color stable even during the dark half of a blink.
function rgbSelection() {
  return rgbEffect?.kind === 'blink' ? rgbEffect.on : rgbPacket;
}

function rgbMask(packet) {
  return packet.length === 1 ? packet[0] :
    packet.slice(1).reduce((mask, value, i) => value ? mask | (1 << i) : mask, 0);
}

function updateRgbTimerHint() {
  const seconds = Number(document.getElementById('rgbTimeout').value);
  const idle = liteIdleTimeout;
  let hint = rgbTimerSupported ? '设备独立计时。' :
    '当前固件需要网页保持前台才能定时关灯。';
  if (idle > 0 && (!seconds || seconds >= idle))
    hint += `蓝牙空闲约 ${idle} 秒会断开，常亮或呼吸灯可能提前熄灭。`;
  else if (idle === null && liteIdleTimeoutSupported)
    hint += '尚未读到空闲断开时长，灯光可能提前熄灭。';
  document.getElementById('rgbTimerHint').textContent = hint;
}

function updateRgbLedControls(disabled) {
  const controls = document.getElementById('rgbLedControls');
  if (!controls) return;
  controls.hidden = !rgbLedSupported;
  const available = rgbLedPinsAvailable();
  if (!available || !rgbLedSupported) resetRgbLed();
  if (!rgbLedSupported) return;
  document.getElementById('rgbPwmControls').hidden = !rgbPwmSupported;
  document.getElementById('rgbTimeout').disabled = disabled || !available;
  updateRgbTimerHint();
  const selected = rgbSelection();
  const mask = rgbMask(selected);
  for (const button of document.querySelectorAll('#rgbLedControls button')) {
    button.disabled = !available || (button.id === 'rgbOff'
      ? !gattServer?.connected || isConnecting || !!rgbOffRequest
      : disabled);
    if (button.dataset.rgbChannel)
      button.setAttribute('aria-pressed', String(!!(mask & Number(button.dataset.rgbChannel))));
    if (button.dataset.rgbMask)
      button.setAttribute('aria-pressed', String(selected[0] === Number(button.dataset.rgbMask)));
  }
  document.getElementById('rgbStatus').textContent = !available ? '引脚冲突' :
    rgbOffRequest ? (rgbOffRequest.waiting ? '等待关灯' : '关灯中') :
    rgbUnconfirmed ? '状态未确认' :
    rgbEffect ? (rgbEffect.kind === 'blink' ? '闪烁中' : '七彩循环中') :
    rgbPacket[0] === 9 ? '呼吸中' : rgbPacket[0] === 8 ? '自定义颜色' : rgbLedMask ? '常亮' : '已关闭';
}

async function sendRgbPacket(packet) {
  if (!rgbLedSupported || !rgbLedPinsAvailable()) return false;
  return runDeviceOperation('control', async owner => {
    const recoverOff = !!rgbEffect || packet[0] === 0;
    // Each frame carries only the remaining time. A suspended tab must
    // never restart an expired effect when the browser resumes.
    let seconds = Number(document.getElementById('rgbTimeout').value);
    if (rgbEffect && rgbDeadline) {
      // Some browsers pause the monotonic clock during system sleep. Wall
      // time can shorten the deadline, but clock corrections cannot extend it.
      seconds = rgbDeadline.remaining = Math.min(rgbDeadline.remaining,
        Math.ceil((rgbDeadline.monotonic - performance.now()) / 1000),
        Math.ceil((rgbDeadline.wall - Date.now()) / 1000));
    }
    if (seconds <= 0 && rgbEffect && rgbDeadline) {
      stopRgbEffect();
      packet = [0];
    }
    const data = rgbTimerSupported && packet[0] && seconds > 0
      ? [...packet, seconds & 255, seconds >> 8] : packet;
    // Older firmware can still report a low-voltage shutdown.
    const protectionBeforeWrite = rgbProtectionCount;
    const ok = await write(EpdCmd.SET_LED, data, true, !rgbEffect, true, owner);
    DeviceOperations.assert(owner);
    if (!ok) {
      if (rgbOffRequest?.waiting) return false; // The queued OFF owns recovery.
      // The protection event may arrive before the GATT write promise settles.
      if (protectionBeforeWrite !== rgbProtectionCount) return false;
      // A lost ACK can leave the last frame lit. Retry OFF once on this connection only.
      const recovered = recoverOff && await write(EpdCmd.SET_LED, [0], true, false, true, owner);
      DeviceOperations.assert(owner);
      if (protectionBeforeWrite !== rgbProtectionCount) return false;
      if (recovered) {
        resetRgbLed();
        if (packet[0] !== 0) setStatus('灯效中断，已关灯。');
        return packet[0] === 0;
      }
      rgbUnconfirmed = true;
      setStatus('指示灯状态未确认，请重试关灯或断开蓝牙。');
      return false;
    }
    rgbUnconfirmed = false;
    rgbPacket = packet;
    rgbLedMask = rgbMask(packet);
    return true;
  });
}

async function changeRgbTimeout() {
  updateRgbTimerHint();
  if (rgbUnconfirmed) return;
  scheduleRgbOff();
  if (rgbTimerSupported && rgbLedMask) await sendRgbPacket(rgbPacket);
}

function scheduleRgbOff() {
  cancelRgbTimer();
  const seconds = Number(document.getElementById('rgbTimeout').value);
  if (!seconds || (!rgbLedMask && !rgbEffect && !rgbUnconfirmed)) return;
  rgbDeadline = { remaining: seconds, monotonic: performance.now() + seconds * 1000,
    wall: Date.now() + seconds * 1000 };
  rgbOffTimer = setTimeout(() => setRgbLed(0), seconds * 1000);
}

async function selectRgbPacket(packet) {
  stopRgbEffect();
  // An old deadline must not queue OFF while the replacement waits for its ACK.
  cancelRgbTimer();
  const ok = await sendRgbPacket(packet);
  if (!rgbOffRequest && (ok || rgbUnconfirmed)) scheduleRgbOff();
  return ok;
}

function setRgbLed(mask) {
  if (mask) return selectRgbPacket([mask]);
  if (rgbOffRequest) return rgbOffRequest.promise;
  if (!rgbLedSupported || !rgbLedPinsAvailable() || !gattServer?.connected || isConnecting) return false;
  stopRgbEffect();
  cancelRgbTimer();
  // Stop generating frames immediately. Keep the in-flight ACK slot intact,
  // then take the next operation on this connection, even during an upload.
  const owner = DeviceOperations.current;
  const request = rgbOffRequest = { waiting: !!owner };
  request.promise = new Promise(resolve => { request.resolve = resolve; });
  async function sendOff() {
    if (rgbOffRequest !== request) return;
    request.waiting = false;
    const ok = await sendRgbPacket([0]);
    if (rgbOffRequest === request) {
      rgbOffRequest = null;
      updateButtonStatus();
    }
    request.resolve(ok);
  }
  if (owner) {
    owner.onRelease = sendOff;
    updateRgbLedControls(true);
  } else sendOff();
  return request.promise;
}

function toggleRgbLed(channel) {
  if ([1, 2, 4].includes(channel)) return setRgbLed(rgbMask(rgbSelection()) ^ channel);
}

function applyRgbColor(breathe) {
  if (!rgbPwmSupported) return;
  const hex = document.getElementById('rgbColor').value;
  const brightness = Number(document.getElementById('rgbBrightness').value);
  const rgb = [1, 3, 5].map(i => Math.round(parseInt(hex.slice(i, i + 2), 16) * brightness / 100));
  return rgb.some(Boolean) ? selectRgbPacket([breathe ? 9 : 8, ...rgb]) : setRgbLed(0);
}

function startRgbEffect(kind) {
  const selected = rgbSelection();
  const on = selected[0] ? selected : [7];
  const frames = kind === 'blink' ? [on[0] === 9 ? [8, ...on.slice(1)] : on, [0]] :
    [[1], [3], [2], [6], [4], [5], [7]];
  stopRgbEffect();
  const effect = rgbEffect = { kind, on: frames[0], timer: null };
  let index = 0;
  // Schedule after ACK so slow links and image transfers cannot build a backlog.
  async function tick() {
    if (effect !== rgbEffect) return;
    if (!DeviceOperations.current) {
      const ok = await sendRgbPacket(frames[index]);
      if (effect !== rgbEffect) return;
      if (!ok) {
        stopRgbEffect();
        updateButtonStatus();
        return;
      }
      index = (index + 1) % frames.length;
    }
    effect.timer = setTimeout(tick, Number(document.getElementById('rgbInterval').value));
  }
  scheduleRgbOff();
  return tick();
}

function updateButtonStatus(forceDisabled = false) {
  const connected = !!(gattServer != null && gattServer.connected);
  window.ClockDrift?.setReady(connected && !isConnecting && !forceDisabled && !DeviceOperations.current);
  window.CalendarSync?.updateConnection({ connected, ready: connected && !isConnecting,
    busy: !!(forceDisabled || DeviceOperations.current), generation: connectionGeneration, deviceId: bleDevice?.id || '',
    lite: !!(deviceCapabilities & (1 << 9)),
    liteCapacity: liteCalendarCapacity,
    name: bleDevice?.name, profile: deviceProfileLabel(),
    resolution: deviceIsLite420() ? '400 × 300' : deviceCapabilitiesKnown && (deviceCapabilities >>> 14) < 2 ? '800 × 480' : '',
    mode: confirmedDisplayMode == null ? '' : displayModeName(confirmedDisplayMode),
    timeState: () => deviceTimeStatus?.needsSync ? '需要校时' :
      modeTimeConfirmed || deviceTimeStatus ? '设备时间已确认' : '',
    broadcastMs: savedBroadcastInterval == null ? null : savedBroadcastInterval * 0.625,
    idleSeconds: liteIdleTimeout, modern: EpdFirmwarePolicy.isNewFirmware(appVersion),
    tasks: deviceSupports(3), labels: deviceSupports(4),
    syncClock: owner => syncBeforeDisconnect(owner),
    readInventory: async owner => {
      if (!(deviceCapabilities & (1 << 9))) return readCalendarInventory(owner);
      const holiday = await loadHolidayStatus(owner);
      DeviceOperations.assert(owner);
      const calendar = liteCalendarSyncSupported ? await litePersonalState(LITE_CALENDAR_RECORD, owner) : null;
      DeviceOperations.assert(owner);
      return readCalendarInventory(owner, holiday, calendar);
    },
    saveAnnual: (table, owner) => deviceCapabilities & (1 << 9)
      ? uploadHolidayTableValue(table, owner) : window.ChinaHolidayUI.saveAnnual(table, owner),
    full: EpdFirmwarePolicy.isNewFirmware(appVersion) && deviceSupports(5),
    saveLite: liteCalendarSyncSupported ? uploadLiteCalendar : null });
  window.ChinaHolidayUI?.updateConnection({
    inventory: calendarInventory,
    connected, ready: connected && !isConnecting, generation: connectionGeneration,
    deviceId: bleDevice?.id || '', supported: EpdFirmwarePolicy.isNewFirmware(appVersion),
    busy: !!(forceDisabled || DeviceOperations.current),
    capabilities: typeof deviceCapabilities === 'number' &&
      (deviceCapabilities || (typeof deviceCapabilitiesKnown !== 'undefined' && deviceCapabilitiesKnown))
      ? deviceCapabilities : null,
    saveHolidayTable: typeof uploadHolidayTableValue === 'function'
      ? value => runDeviceOperation('holiday', owner => uploadHolidayTableValue(value, owner)) : null,
  });
  const status = forceDisabled || DeviceOperations.current ? 'disabled' : (connected ? null : 'disabled');
  updateRgbLedControls(!!status || isConnecting);
  const reconnect = document.getElementById('reconnectbutton');
  if (reconnect) {
    reconnect.disabled = connected || isConnecting || (!bleDevice && !lastAuthorizedId());
    reconnect.textContent = !bleDevice && !reconnect.disabled ? '重连上次设备' : '重连';
  }
  updateImageActions(!!status);
  for (const id of ['sendcmdbutton', 'calendarmodebutton', 'clockmodebutton',
                    'clearscreenbutton', 'restartbutton', 'setDriverbutton']) {
    const button = document.getElementById(id);
    if (button) button.disabled = !!status;
  }
  const clock = document.getElementById('legacyclockbutton');
  if (clock) clock.disabled = !!status;
  const dfu = document.getElementById('openDfuPageButton');
  if (dfu) dfu.disabled = !!(forceDisabled || isConnecting || DeviceOperations.current);
  for (const button of document.querySelectorAll('[data-device-operation]')) button.disabled = !!status;
  for (const button of document.querySelectorAll('[data-device-capability]'))
    button.disabled = !!status || !deviceSupports(Number(button.dataset.deviceCapability));
  if (window.TodoCalendar?.controls) window.TodoCalendar.controls(forceDisabled);
  window.CalendarAnnotations?.setCompactPreview?.(connected && deviceUsesLitePersonal(4), connected && deviceIsLite420BW());
  updateModeButtons(!!status);
  updateFirmwareVersionDisplay(appVersion);
  const lite = gattServer?.connected && (deviceCapabilities >>> 14) === 1;
  const modeHint = document.getElementById('quickStartModeHint');
  if (modeHint) modeHint.textContent = lite
    ? '精简版支持日历和图片：选择日历模式，或在图片工作台创作后发送。'
    : '在「设备控制」选择日历、时钟或待办布局，设备会按所选模式刷新屏幕。';
  const storageHint = document.getElementById('quickStartStorageHint');
  if (storageHint) storageHint.textContent = lite
    ? '精简版使用内置字体与固定布局；年度节假日表和蓝牙广播可在「设备连接」设置。'
    : '设备离线时仍会按已同步的内容刷新；外置 Flash 中的日历、布局和字模可在「设备资源」工作区更新。';
  const broadcast = document.getElementById('liteBroadcastSettings');
  if (broadcast) broadcast.hidden = !(deviceCapabilities & (1 << 10));
  const demandSupported = deviceOnDemandWakeSupported();
  const demandOption = document.getElementById('liteOnDemandOption');
  if (demandOption) demandOption.hidden = demandOption.disabled = !demandSupported;
  const broadcastMode = document.getElementById('liteBroadcastMode');
  if (broadcastMode) {
    for (const id of ['broadcastDaily', 'broadcastOff']) {
      const option = document.getElementById(id);
      option.hidden = option.disabled = !broadcastScheduleSupported;
    }
    if (!broadcastScheduleSupported && !demandSupported) broadcastMode.value = '0';
    broadcastMode.disabled = !!status || !(demandSupported || broadcastScheduleSupported);
    updateBroadcastFields(!!status);
  }
  const wakeupLabel = document.getElementById('liteWakeupPinLabel');
  if (wakeupLabel) wakeupLabel.hidden = !demandSupported;
  const wakeupPin = document.getElementById('liteWakeupPin');
  if (wakeupPin) {
    wakeupPin.hidden = !demandSupported;
    wakeupPin.disabled = !!status || !demandSupported;
  }
  const broadcastHint = document.getElementById('liteBroadcastHint');
  if (broadcastHint) broadcastHint.textContent = demandSupported
    ? '间隔越长，发现设备通常越慢。按需模式需要已接好的唤醒按键，GPIO 高电平唤醒；窗口结束后须按键才能再次连接。设置在下一次广播时生效。'
    : '间隔越长越省电，发现设备越慢。';
  updateLiteIdleControls(forceDisabled);
  const holiday = document.getElementById('liteHolidaySettings');
  if (holiday) holiday.hidden = !(deviceCapabilities & (1 << 9));
  for (const id of ['uploadHolidayButton', 'downloadHolidayButton']) {
    const button = document.getElementById(id);
    if (button) button.disabled = !!status;
  }
  if (window.ConsoleUI && typeof window.ConsoleUI.updateConnection === 'function') {
    window.ConsoleUI.updateConnection({
      connected,
      connecting: isConnecting,
      phase: connectionPhase, disconnectHint, idleSeconds: liteIdleTimeout,
      busy: !!(forceDisabled || DeviceOperations.current),
      deviceId: bleDevice?.id || '',
      deviceName: bleDevice && bleDevice.name ? bleDevice.name : '',
      operation: DeviceOperations.current ? DeviceOperations.current.kind : '',
    });
  }
}

function disconnect() {
  const isInternalRetryDisconnect = internalDisconnectInProgress || Date.now() < internalDisconnectSuppressUntil;
  const supportsIdleDisconnect = !!(deviceCapabilities & (1 << 13));
  const idleEnabled = supportsIdleDisconnect && liteIdleTimeout !== 0;
  const operation = manualDisconnectDevice && manualDisconnectDevice === bleDevice
    ? 'disconnecting' : DeviceOperations.current?.kind;
  if (!isInternalRetryDisconnect) {
    disconnectHint = manualDisconnectDevice ? '已主动断开，可点击「重连」再次连接。'
      : operation === 'restarting' ? '设备正在重启，请稍后点击「重连」。'
      : DeviceOperations.current?.refreshConfirmed ? '图片已刷新，蓝牙连接已断开。'
      : operation === 'image' ? '传图期间连接断开，刷新结果未确认。请重连后检查屏幕。'
      : idleEnabled ? '连接已断开，可能是空闲省电或信号中断。请点击「重连」。'
      : '连接已断开，请确认设备供电和广播状态，再点击「重连」。';
    if (operation === 'image' || (!isConnecting && !operation && bleDevice))
      showToast(disconnectHint, 4800);
  }
  resetVariables();
  updateButtonStatus();
  updateBatteryVoltageDisplay(null);
  updateFirmwareVersionDisplay(null);
  if (!isInternalRetryDisconnect) {
    lastWeekStartSent = null;
    addLog(operation === 'disconnecting' || operation === 'restarting' ? disconnectHint : idleEnabled
      ? '设备已断开；支持空闲省电断连，继续操作请点击“重新连接”。'
      : '已断开连接.');
    if (supportsIdleDisconnect) setStatus('设备已断开，请点击“重新连接”继续操作。');
  }
  document.getElementById("connectbutton").innerHTML = '连接';

  // 隐藏全屏时钟按钮
  const legacyBtn = document.getElementById('legacyclockbutton');
  if (legacyBtn) legacyBtn.style.display = 'none';
}

async function openDfuPage() {
  if (isConnecting || DeviceOperations.current || document.getElementById('openDfuPageButton')?.disabled) {
    showToast('设备操作进行中，请等待完成后再进入固件升级。', 3600);
    return false;
  }
  try {
    return await navigateToDevicePage('dfu.html');
  } catch (error) {
    addLog(error.message || String(error));
    showToast('蓝牙断开失败，请重试后再进入固件升级。', 3600);
    return false;
  }
}

function showLegacyFirmwareDialog(version) {
  const dialog = document.getElementById('legacyFirmwareDialog');
  document.getElementById('legacyFirmwareMessage').textContent =
    `设备固件为 0x${version.toString(16)}，低于新版网页支持的 0x${NEW_WEB_MIN_FIRMWARE_VERSION.toString(16)}，请使用旧版网页连接设备。`;
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
    dialog.showModal();
  });
}

async function navigateToDevicePage(page, device = bleDevice) {
  if (page === LEGACY_PAGE_URL) {
    if (device !== bleDevice) throw new Error('设备已变化，已取消页面跳转');
    window.location.href = page;
    return true;
  }
  const connectedDevice = device?.gatt?.connected ? device : null;
  const handoff = {
    source: 'index',
    fromUrl: window.location.pathname,
    createdAt: Date.now(),
    hadConnectedDevice: !!connectedDevice,
    deviceName: connectedDevice?.name || '',
    deviceId: connectedDevice?.id || '',
    disconnectedBeforeNavigate: false
  };

  try {
    if (connectedDevice) {
      internalDisconnectInProgress = true;
      internalDisconnectSuppressUntil = Date.now() + 4000;
      device.gatt.disconnect();
      if (device.gatt.connected) throw new Error('蓝牙尚未断开，已取消页面跳转，请重试');
      handoff.disconnectedBeforeNavigate = true;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (device !== bleDevice) throw new Error('设备已变化，已取消页面跳转');
    if (gattServer || epdCharacteristic) disconnect();
    if (page === 'dfu.html') {
      try {
        sessionStorage.setItem(DFU_PAGE_HANDOFF_KEY, JSON.stringify(handoff));
      } catch (_) { }
    }
    if (page === 'dfu.html') window.FirstUseGuide?.handoff('dfu');
    if (page) window.location.href = page;
    return true;
  } finally {
    internalDisconnectInProgress = false;
  }
}

function updateDeviceFilterButton() {
  const button = document.getElementById('deviceFilterToggle');
  if (!button) return;
  button.innerText = enableDeviceFilter ? '不过滤设备' : '启用NRF_EPD过滤';
  button.title = enableDeviceFilter ? '当前仅显示NRF_EPD设备，点击后显示全部蓝牙设备' : '当前显示全部蓝牙设备，点击后仅显示NRF_EPD设备';
}

function toggleDeviceFilter() {
  enableDeviceFilter = !enableDeviceFilter;
  updateDeviceFilterButton();
  if (enableDeviceFilter) {
    addLog(`设备过滤已启用，仅显示 ${EPD_DEVICE_NAME_PREFIX} 开头设备`);
  } else {
    addLog('设备过滤已关闭，将显示全部蓝牙设备');
  }
}

function showDeviceSelectModal(candidates, refreshCandidatesFn = null) {
  const modal = document.getElementById('deviceSelectModal');
  const list = document.getElementById('deviceModalList');
  const hint = document.getElementById('deviceModalHint');
  const cancelBtn = document.getElementById('deviceModalCancel');
  const refreshBtn = document.getElementById('deviceModalRefresh');

  if (!modal || !list || !hint || !cancelBtn || !refreshBtn) {
    addLog('设备选择弹窗不可用，请刷新页面后重试');
    return Promise.resolve({
      selected: null,
      refreshAttempted: false,
      latestCount: candidates.length,
      lastScanStatus: 'ok'
    });
  }

  let currentCandidates = candidates.slice();
  // Native <dialog> when available; older DOM stubs / browsers fall back to the
  // previous display:flex overlay path.
  const dialogSupported = typeof modal.showModal === 'function' && typeof modal.close === 'function';
  // Focus and page-scroll state are captured before the modal opens and
  // restored on every close path (candidate, cancel, Esc, backdrop).
  const previousFocus = typeof document.activeElement !== 'undefined' ? document.activeElement : null;
  const htmlStyle = document.documentElement && document.documentElement.style;
  const bodyStyle = document.body && document.body.style;
  const previousOverflow = { html: htmlStyle ? htmlStyle.overflow : '', body: bodyStyle ? bodyStyle.overflow : '' };
  const lockPageScroll = () => {
    if (htmlStyle) htmlStyle.overflow = 'hidden';
    if (bodyStyle) bodyStyle.overflow = 'hidden';
  };
  const unlockPageScroll = () => {
    if (htmlStyle) htmlStyle.overflow = previousOverflow.html;
    if (bodyStyle) bodyStyle.overflow = previousOverflow.body;
  };

  return new Promise((resolve) => {
    let settled = false;
    let nativeOpened = false;
    let pendingResult = null;
    let refreshAttempted = false;
    let lastScanStatus = 'ok';
    let firstItem = null;

    const updateHint = () => {
      hint.innerText = `检测到 ${currentCandidates.length} 个 ${EPD_DEVICE_NAME_PREFIX} 设备（已按信号强度排序，越靠前越强）`;
    };

    const focusElement = (element) => {
      if (element && typeof element.focus === 'function') {
        try { element.focus({ preventScroll: true }); } catch (_) {
          // Older focus() implementations reject the options object.
          try { element.focus(); } catch (_) { /* Not focusable. */ }
        }
      }
    };

    const restoreFocus = () => {
      if (!previousFocus || typeof previousFocus.focus !== 'function' || previousFocus.disabled) return;
      if (typeof document.contains === 'function' && !document.contains(previousFocus)) return;
      focusElement(previousFocus);
    };

    const cleanup = () => {
      if (typeof modal.removeEventListener === 'function') {
        modal.removeEventListener('click', onOverlayClick);
        modal.removeEventListener('close', onNativeClose);
        modal.removeEventListener('cancel', onNativeCancel);
      }
      if (typeof cancelBtn.removeEventListener === 'function') cancelBtn.removeEventListener('click', onCancel);
      if (typeof refreshBtn.removeEventListener === 'function') refreshBtn.removeEventListener('click', onRefresh);
      if (typeof document.removeEventListener === 'function') document.removeEventListener('keydown', onDocumentKeydown);
    };

    const finish = (selected) => {
      if (settled) return;
      settled = true;
      cleanup();
      unlockPageScroll();
      refreshBtn.disabled = false;
      refreshBtn.innerText = '刷新扫描';
      if (!dialogSupported) {
        // Keep the old fallback usable in stubs/browsers without <dialog>.
        if (modal.style) modal.style.display = 'none';
        if (typeof modal.removeAttribute === 'function') modal.removeAttribute('open');
      } else if (typeof modal.close === 'function' && modal.open) {
        try { modal.close(); } catch (_) { /* Already closed. */ }
      }
      restoreFocus();
      resolve({
        selected,
        refreshAttempted,
        latestCount: currentCandidates.length,
        lastScanStatus
      });
    };

    // Close through modal.close() so the native close event is the single
    // resolve path; fallback stubs resolve directly.
    const requestClose = (selected) => {
      pendingResult = selected;
      if (dialogSupported && nativeOpened) {
        try { modal.close(); } catch (_) { finish(selected); }
        return;
      }
      finish(selected);
    };

    const renderCandidateList = () => {
      firstItem = null;
      if (typeof document.createElement !== 'function') return;
      if (typeof list.innerHTML === 'string' || 'innerHTML' in list) list.innerHTML = '';
      if (typeof list.appendChild !== 'function') return;
      if (currentCandidates.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'device-modal-empty';
        empty.innerText = `未扫描到 ${EPD_DEVICE_NAME_PREFIX} 设备，请点击“刷新扫描”重试`;
        list.appendChild(empty);
        return;
      }
      currentCandidates.forEach((candidate, index) => {
        const rssiText = Number.isFinite(candidate.rssi) ? `${candidate.rssi} dBm` : 'RSSI未知';
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'device-modal-item';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'name';
        nameSpan.textContent = `${index + 1}. ${candidate.name}`;
        item.appendChild(nameSpan);

        if (index === 0) {
          const recommendedSpan = document.createElement('span');
          recommendedSpan.className = 'recommended';
          recommendedSpan.textContent = '推荐';
          item.appendChild(recommendedSpan);
        }

        const rssiSpan = document.createElement('span');
        rssiSpan.className = 'rssi';
        rssiSpan.textContent = rssiText;
        item.appendChild(rssiSpan);

        item.addEventListener('click', () => requestClose(candidate));
        if (index === 0) firstItem = item;
        list.appendChild(item);
      });
    };

    const firstCandidateButton = () => firstItem ||
      (typeof list.querySelector === 'function' ? list.querySelector('.device-modal-item') : null);

    const onCancel = () => requestClose(null);
    const onOverlayClick = (event) => {
      // For <dialog>, a click on the ::backdrop targets the dialog element itself.
      if (event.target === modal) requestClose(null);
    };
    const onNativeClose = () => finish(pendingResult);
    const onNativeCancel = (event) => {
      // Esc / cancel: report "no selection" and close through requestClose so
      // there is exactly one resolve.
      if (typeof event.preventDefault === 'function') event.preventDefault();
      requestClose(null);
    };
    const onDocumentKeydown = (event) => {
      if (event.key === 'Escape' && !dialogSupported) {
        // Native dialogs fire cancel -> our single close path; only the
        // fallback overlay needs a manual Escape handler.
        event.preventDefault();
        requestClose(null);
        return;
      }
      if (event.key !== 'Tab') return;
      // Keep sequential focus inside the modal. Native modal dialogs already
      // make the page inert, but Chromium can still move focus to <body> for
      // one step after the last control; wrap explicitly so it never leaves.
      if (typeof modal.querySelectorAll !== 'function') return;
      const focusables = Array.from(modal.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      )).filter(element => !element.disabled &&
        (typeof element.offsetParent === 'undefined' || element.offsetParent !== null));
      if (!focusables.length) return;
      const first = focusables[0], last = focusables[focusables.length - 1];
      const active = document.activeElement;
      const inside = typeof modal.contains === 'function' && active && modal.contains(active);
      if (!inside) {
        event.preventDefault();
        focusElement(first);
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        focusElement(last);
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        focusElement(first);
      }
    };
    const onRefresh = async () => {
      if (!refreshCandidatesFn) return;
      refreshAttempted = true;
      refreshBtn.disabled = true;
      refreshBtn.innerText = '扫描中...';
      hint.innerText = `正在扫描 ${EPD_DEVICE_NAME_PREFIX} 设备，请稍候...`;
      try {
        const refreshed = await refreshCandidatesFn();
        if (refreshed && refreshed.status === 'ok') {
          lastScanStatus = 'ok';
          currentCandidates = refreshed.candidates || [];
          updateHint();
          renderCandidateList();
        } else if (refreshed && refreshed.status === 'unsupported') {
          lastScanStatus = 'unsupported';
          hint.innerText = `当前浏览器不支持信号扫描排序，请改用“不过滤设备”或系统筛选`;
        }
      } finally {
        refreshBtn.disabled = false;
        refreshBtn.innerText = '刷新扫描';
      }
    };

    if (typeof cancelBtn.addEventListener === 'function') cancelBtn.addEventListener('click', onCancel);
    if (typeof refreshBtn.addEventListener === 'function') refreshBtn.addEventListener('click', onRefresh);
    if (typeof modal.addEventListener === 'function') {
      modal.addEventListener('click', onOverlayClick);
      if (dialogSupported) {
        modal.addEventListener('close', onNativeClose);
        modal.addEventListener('cancel', onNativeCancel);
      }
    }
    if (typeof document.addEventListener === 'function') document.addEventListener('keydown', onDocumentKeydown);

    updateHint();
    renderCandidateList();

    // Open: native modal dialog keeps the rest of the page inert; the fallback
    // keeps the previous display:flex overlay behaviour.
    if (dialogSupported) {
      if (modal.style) modal.style.display = '';
      try {
        modal.showModal();
        nativeOpened = true;
      } catch (_) {
        // showModal can throw (e.g. already open); fall back but keep the
        // native close path when the dialog is in fact open.
        nativeOpened = dialogSupported && modal.open === true;
      }
    }
    if (!nativeOpened) {
      if (modal.style) modal.style.display = 'flex';
      if (typeof modal.setAttribute === 'function') modal.setAttribute('open', '');
    }
    lockPageScroll();
    // Focus the first candidate (or 取消 when the list is empty) inside the dialog.
    focusElement(firstCandidateButton() || cancelBtn);
  });
}

async function scanFilteredDevices() {
  if (!navigator.bluetooth.requestLEScan) {
    return { status: 'unsupported', candidates: [] };
  }

  const discovered = new Map();
  const onAdvertisement = (event) => {
    const name = event.device?.name || '';
    if (!name.startsWith(EPD_DEVICE_NAME_PREFIX)) return;
    discovered.set(event.device.id, {
      device: event.device,
      name: name,
      rssi: event.rssi
    });
  };

  let scan;
  try {
    scan = await navigator.bluetooth.requestLEScan({
      acceptAllAdvertisements: true,
      keepRepeatedDevices: true
    });
    navigator.bluetooth.addEventListener('advertisementreceived', onAdvertisement);
    addLog(`正在扫描 ${EPD_DEVICE_NAME_PREFIX} 设备(${SCAN_DURATION_MS / 1000}s)...`);
    await new Promise(resolve => setTimeout(resolve, SCAN_DURATION_MS));
  } catch (e) {
    console.error(e);
    addLog(`蓝牙扫描不可用，将退回系统设备选择: ${e.message}`);
    return { status: 'unsupported', candidates: [] };
  } finally {
    navigator.bluetooth.removeEventListener('advertisementreceived', onAdvertisement);
    if (scan) scan.stop();
  }

  const candidates = Array.from(discovered.values())
    .sort((a, b) => (Number.isFinite(b.rssi) ? b.rssi : -999) - (Number.isFinite(a.rssi) ? a.rssi : -999));

  if (candidates.length === 0) {
    addLog(`扫描完成，未发现 ${EPD_DEVICE_NAME_PREFIX} 设备`);
  } else {
    const best = candidates[0];
    const bestRssiText = Number.isFinite(best.rssi) ? `${best.rssi} dBm` : 'RSSI未知';
    addLog(`扫描完成，发现 ${candidates.length} 个目标设备，最强信号: ${best.name}(${bestRssiText})`);
  }
  return { status: 'ok', candidates };
}

async function requestBleDevice() {
  if (!enableDeviceFilter) {
    addLog('设备过滤已关闭，打开系统蓝牙选择窗口(全部设备)');
    return await navigator.bluetooth.requestDevice({
      optionalServices: ['62750001-d828-918d-fb46-b6c11c675aec'],
      acceptAllDevices: true
    });
  }

  const scanResult = await scanFilteredDevices();
  if (scanResult.status === 'unsupported') {
    addLog(`使用系统蓝牙选择窗口，仅筛选 ${EPD_DEVICE_NAME_PREFIX} 设备（当前浏览器不支持按信号排序）`);
    return await navigator.bluetooth.requestDevice({
      optionalServices: ['62750001-d828-918d-fb46-b6c11c675aec'],
      filters: [{ namePrefix: EPD_DEVICE_NAME_PREFIX }]
    });
  }
  const modalResult = await showDeviceSelectModal(scanResult.candidates, scanFilteredDevices);
  const selected = modalResult ? modalResult.selected : null;
  if (!selected) {
    const shouldShowNotFoundAlert = modalResult &&
      modalResult.latestCount === 0 &&
      modalResult.refreshAttempted &&
      modalResult.lastScanStatus === 'ok';
    if (shouldShowNotFoundAlert) {
      addLog(`未扫描到 ${EPD_DEVICE_NAME_PREFIX} 设备，请先让设备进入配对模式后重试`);
      alert(
        `未发现 ${EPD_DEVICE_NAME_PREFIX} 开头设备。\n\n请先让设备进入配对模式并重新搜索。\n如果再次搜索仍没有目标设备，请点击“不过滤设备”按钮，显示所有蓝牙设备后再连接。`
      );
    }
    return null;
  }
  const rssiText = Number.isFinite(selected.rssi) ? `${selected.rssi} dBm` : 'RSSI未知';
  addLog(`已选择目标设备: ${selected.name} (${rssiText})`);
  return selected.device;
}

async function preConnect() {
  if (isConnecting) {
    addLog('正在连接或重试，请稍候。');
    return false;
  }
  if (!webBluetoothSupported()) {
    addLog(BLE_UNSUPPORTED_MESSAGE);
    if (typeof showToast === 'function') showToast(BLE_UNSUPPORTED_SHORT, 4600);
    return false;
  }
  if (gattServer != null && gattServer.connected) {
    return disconnectFromConsole();
  }
  else {
    resetVariables();
    isConnecting = true;
    try {
      showConnectionPhase('请选择要连接的墨水屏');
      const selected = await requestBleDevice();
      if (!selected) return;
      if (selected !== bleDevice) {
        bleDevice?.removeEventListener?.('gattserverdisconnected', disconnect);
        bleDevice = selected;
      }
    } catch (e) {
      if (e && (e.name === 'NotFoundError' || (e.message && e.message.toLowerCase().includes('cancel')))) {
        addLog('已取消蓝牙设备选择');
        window.FirstUseGuide?.connectionError('已取消选择。请重新点「连接设备」并选择目标墨水屏。');
        return;
      }
      console.error(e);
      if (e.message) addLog("requestDevice: " + e.message);
      window.FirstUseGuide?.connectionError(e.message || '请检查蓝牙和浏览器权限。');
      addLog("请检查蓝牙是否已开启，且使用的浏览器支持蓝牙！建议使用以下浏览器：");
      addLog("• 电脑: Chrome/Edge");
      addLog("• Android: Chrome/Edge");
      addLog("• iOS: Bluefy 浏览器");
      return;
    } finally {
      isConnecting = false;
      connectionPhase = '';
      updateButtonStatus();
    }

    bleDevice.addEventListener('gattserverdisconnected', disconnect);
    await connect();
  }
}

async function reConnect(selectedId = '') {
  if (selectedId && (gattServer?.connected || DeviceOperations.current)) return false;
  if (isConnecting) {
    addLog('正在连接或重试，请稍候。');
    return false;
  }
  if (!webBluetoothSupported()) {
    addLog(BLE_UNSUPPORTED_MESSAGE);
    if (typeof showToast === 'function') showToast(BLE_UNSUPPORTED_SHORT, 4600);
    return false;
  }
  if (!bleDevice || (selectedId && selectedId !== bleDevice.id)) {
    const id = selectedId || lastAuthorizedId();
    if (!id) return preConnect();
    isConnecting = true;
    try {
      showConnectionPhase(selectedId ? '正在查找所选设备' : '正在查找上次授权的设备');
      const devices = await withTimeout(navigator.bluetooth.getDevices(), 5000, '授权列表读取超时');
      const saved = devices.find(device => device.id === id && device.gatt);
      if (!saved) throw new Error('未找到上次授权的设备');
      saved.addEventListener('gattserverdisconnected', disconnect);
      bleDevice?.removeEventListener?.('gattserverdisconnected', disconnect);
      bleDevice = saved;
    } catch (error) {
      disconnectHint = '无法重连，请点击「连接设备」重新选择。';
      addLog(error.message || disconnectHint);
      showToast(disconnectHint, 4200);
      return false;
    } finally {
      isConnecting = false;
      connectionPhase = '';
      updateButtonStatus();
    }
  }
  if (bleDevice?.gatt.connected && gattServer?.connected) {
    isConnecting = true;
    try {
      bleDevice.gatt.disconnect();
      await new Promise(resolve => setTimeout(resolve, 300));
    } finally {
      isConnecting = false;
    }
  }
  resetVariables();
  addLog("正在重连");
  await connect();
}

function handleNotify(value) {
  const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (data[0] === 0xaf && (data.length === 12 || data.length === 20)) {
    window.ClockDrift?.reply(value);
    return;
  }
  if (data.length === 2 && data[0] === 0xAE && data[1] === EpdCmd.SET_LED && rgbLedSupported) {
    ++rgbProtectionCount;
    resetRgbLed();
    updateButtonStatus();
    setStatus('电压过低或测量失败，设备已保护关灯。');
    return;
  }
  if (data[0] === 0xad) {
    if (data.length >= 5 && broadcastWaiter && data[2] === broadcastWaiter.record &&
        broadcastWaiter.generation === connectionGeneration && broadcastWaiter.token === data[3] &&
        broadcastWaiter.op === data[1]) broadcastWaiter.resolve(Uint8Array.from(data));
    if (data.length >= 5 && holidayWaiter && data[2] === holidayWaiter.record &&
        holidayWaiter.generation === connectionGeneration && holidayWaiter.token === data[3] &&
        holidayWaiter.op === data[1]) {
      /* A delayed retry ACK may share a session token with the next DATA/GET.
       * Its offset must match before it can resolve that next request. */
      if (!data[4] && holidayWaiter.offset != null &&
          (data.length < 9 || (data[5] | data[6] << 8) !== holidayWaiter.offset)) return;
      if (!data[4] && holidayWaiter.received != null &&
          (data.length !== 7 || (data[5] | data[6] << 8) < holidayWaiter.received)) return;
      holidayWaiter.resolve(Uint8Array.from(data));
    }
    return;
  }

  if (calendarReader && data[0] === 0xa7) { calendarReader.receive(data); return; }
  if (window.ExternalResourceInstaller && window.ExternalResourceInstaller.notification(data)) return;

  if (data.length === 17 && data[0] === 0xA9) {
    if (configReadWaiter && configReadWaiter.generation === connectionGeneration &&
        configReadWaiter.token === data[1]) {
      const config = data[2] === 0 ? Uint8Array.from(data.slice(3)) : null;
      if (config) lastDeviceConfig = Uint8Array.from(config);
      if (config) { applyDriverCodeFromConfig(config); updateButtonStatus(); }
      configReadWaiter.resolve(config);
    }
    return;
  }

  if (data.length >= 5 && data[0] === 0xA6) {
    if (initWaiter && initWaiter.generation === connectionGeneration &&
        initWaiter.token === data[1]) {
      driverInitHasPinAck = data.length === 6 && data[5] === 1;
      if (data[2] === 0) recordDataLength(data[3] | (data[4] << 8));
      initWaiter.resolve(data[2] === 0);
    }
    return;
  }

  if (data.length === 4 && data[0] === 0xAA) {
    if (modeWaiter && modeWaiter.generation === connectionGeneration &&
        modeWaiter.token === data[1] && modeWaiter.mode === data[3]) {
      modeWaiter.resolve(data[2] === 0);
    }
    return;
  }

  if (data.length === 4 && data[0] === 0xAB) {
    if (displayWaiter && displayWaiter.generation === connectionGeneration &&
        displayWaiter.token === data[1] && displayWaiter.command === data[3]) {
      if (data[2] !== 0 && data[3] !== EpdCmd.SET_LED)
        addLog(`设备刷新失败（状态 ${data[2]}），请检查屏幕或稍后重试`);
      displayWaiter.resolve(data[2] === 0);
    }
    return;
  }

  // Route CRC transfer responses to BleTransfer module
  if (data.length >= 1 && (data[0] === 0xA0 || data[0] === 0xA1)) {
    if (typeof BleTransfer !== 'undefined') {
      BleTransfer.handleNotification(value);
    }
    return;
  }
  if (data.length >= 1 && data[0] === 0xA2 && window.CalendarAnnotations) {
    window.CalendarAnnotations.handleNotification(value);
    return;
  }
  if (data.length === 12 && data[0] === 0xA8) {
    if (data[1] === 3 && window.CalendarAnnotations) {
      window.CalendarAnnotations.handleNotification(value);
    } else if (data[1] === 2) {
      const revision = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(4, true);
      addLog(data[2] === 0 ? `配置已写入设备存储（revision ${revision}）` :
             `配置写入设备存储失败（状态 ${data[2]}）`);
    }
    return;
  }
  if (textDecoder == null) textDecoder = new TextDecoder();
  const msg = textDecoder.decode(data);

  // 固件可能在配置包前发送日志，也可能因为平台时序导致通知顺序变化。
  // 先按协议前缀解析字符串通知，不再依赖“第 0 个通知就是配置”。
  if (msg.startsWith('mtu=') && msg.length > 4) {
    addLog(msg, '⇓');
    const mtuSize = parseInt(msg.substring(4), 10);
    if (Number.isFinite(mtuSize)) {
      recordDataLength(mtuSize);
      addLog(`MTU 已更新为: ${mtuSize}`);
    }
    // 新固件 INIT 后发送 "mtu=<n> rle=1" 表示支持按块 RLE 压缩；旧固件只有
    // "mtu=<n>"，保持原文传输。能力在每次传图层开始时由 BleTransfer 读取。
    if (typeof BleTransfer !== 'undefined') BleTransfer.setRleSupport(msg.includes('rle=1'));
    return;
  }

  if (msg.startsWith('v=') && msg.length > 2) {
    const voltageMv = parseInt(msg.substring(2), 10);
    if (Number.isFinite(voltageMv)) {
      updateBatteryVoltageDisplay(voltageMv);
      addLog(msg, '⇓');
    }
    return;
  }

  if (/^u=\d+$/.test(msg)) {
    window.ClockDrift?.uptime(Number(msg.slice(2)));
    return;
  }

  if (/^t=\d+$/.test(msg)) {
    const reported = Number(msg.slice(2));
    if (!timeWaiter) window.ClockDrift?.read(reported);
    // INIT also sends t=. Ignore an old clock or a different connection.
    if (timeWaiter && timeWaiter.generation === connectionGeneration) {
      const elapsed = Math.ceil((Date.now() - timeWaiter.sentAt) / 1000);
      if (reported >= timeWaiter.expected && reported <= timeWaiter.expected + elapsed)
        timeWaiter.resolve(true);
    }
    const t = reported + new Date().getTimezoneOffset() * 60;
    addLog(`远端时间: ${new Date(t * 1000).toLocaleString()}`);
    addLog(`本地时间: ${new Date().toLocaleString()}`);
    return;
  }

  // 显式 opcode 优先于 14 B 配置兜底；未知版本不能污染配置缓存。
  if (data[0] === 0xac) {
    if (data.length !== 20 || data[1] > 2 || data[8] !== 1) return;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const generation = view.getUint16(10, true);
    if (deviceTimeStatus && ((generation - deviceTimeStatus.generation) & 0xffff) > 0x7fff) return;
    deviceTimeStatus = { state: data[1], needsSync: !!data[2], hasDate: !!data[3],
      lastDate: view.getUint32(4, true), generation, token: data[12] };
    window.ClockDrift?.status(data[1] === 2 && !deviceTimeStatus.needsSync);
    if (deviceTimeStatus.needsSync) {
      addLog('设备需要校时：最后日期不代表当前日期；图片画面保持不变。');
      showToast('请选择显示模式或点击「断开」校时，恢复日历自动跨日', 4500);
    } else {
      addLog('设备时间有效，日历可自动跨日。');
    }
    return;
  }

  // 当前固件配置包固定为 epd_config_t 的 14 字节二进制数据。
  if (data.length === 14) {
    lastDeviceConfig = Uint8Array.from(data);
    addLog(`收到配置：${bytes2hex(data)}`);
    const epdpins = document.getElementById("epdpins");
    const epddriver = document.getElementById("epddriver");
    epdpins.value = bytes2hex(data.slice(0, 7));
    if (data.length > 10) epdpins.value += bytes2hex(data.slice(10, 11));
    // 配置回读后纠正 debug 驱动下拉；未知型号保留当前选择，不再强行改写。
    const driverSupported = applyDriverCodeFromConfig(data);
    if (data.length > 12) {
      const weekStartEl = document.getElementById('weekStart');
      const weekStart = data[12];
      if (weekStart < 7) {
        if (weekStartEl) weekStartEl.value = String(weekStart);
        lastWeekStartSent = weekStart;
      }
    }
    if (driverSupported) updateDitcherOptions();

    // 解析并显示设备型号和尺寸
    const driverCode = bytes2hex(data.slice(7, 8));
    const selectedOption = epddriver.querySelector(`option[value="${driverCode}"]`);
    if (selectedOption) {
      const screenInfo = selectedOption.textContent.trim();
      const sizeData = selectedOption.getAttribute('data-size');
      const colorMode = selectedOption.getAttribute('data-color');

      // 解析尺寸信息 (格式: "7.5_800_480")
      let sizeInfo = '';
      if (sizeData) {
        const [size, width, height] = sizeData.split('_');
        sizeInfo = `${size}英寸 ${width}x${height}`;
      }

      // 解析颜色模式
      const colorModeText = {
        'blackWhiteColor': '黑白',
        'threeColor': '三色(黑白红)',
        'fourColor': '四色'
      }[colorMode] || colorMode;

      addLog(`📱 屏幕型号: ${screenInfo}`);
      addLog(`📐 屏幕尺寸: ${sizeInfo}`);
      addLog(`🎨 颜色模式: ${colorModeText}`);

    }
    updateButtonStatus();
  } else {
    addLog(msg, '⇓');
  }
}

async function connect() {
  let setupOperation = null;
  if (isConnecting) {
    addLog('连接流程进行中，请稍候...');
    return;
  }
  if (bleDevice == null || epdCharacteristic != null) return;
  isConnecting = true;
  const targetDevice = bleDevice;
  if (!targetDevice.gatt) {
    addLog('连接失败: 设备GATT不可用');
    isConnecting = false;
    return;
  }

  const MAX_CONNECT_RETRIES = 4;
  const RETRY_DELAY_MS = 1200;
  const CONNECT_TIMEOUT_MS = 9000;
  const SERVICE_TIMEOUT_MS = 12000;
  const CHARACTERISTIC_TIMEOUT_MS = 7000;
  disconnectHint = '';
  try {
    for (let retry = 0; retry < MAX_CONNECT_RETRIES; retry++) {
      let phase = '建立 GATT 连接';
      let startedAt;
      try {
        if (retry > 0) {
          addLog(`重试连接 (${retry}/${MAX_CONNECT_RETRIES - 1})...`);
          await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
          if (targetDevice !== bleDevice || !targetDevice.gatt) {
            addLog('连接已取消或设备状态已变化');
            return;
          }
        }

        showConnectionPhase(retry ? '正在重试连接 ' + (retry + 1) + '/' + MAX_CONNECT_RETRIES : '正在建立蓝牙连接');
        startedAt = Date.now();
        addLog("正在连接: " + targetDevice.name);
        if (targetDevice.gatt.connected) {
          // 设备端已连接时优先复用连接，避免重复connect导致状态冲突。
          gattServer = targetDevice.gatt;
          addLog('  复用已有 GATT 连接');
        } else {
          gattServer = await withTimeout(
            targetDevice.gatt.connect(),
            CONNECT_TIMEOUT_MS,
            `连接超时(${CONNECT_TIMEOUT_MS}ms)`
          );
        }
        addLog('  找到 GATT Server');
        phase = '等待连接稳定';

        // 等待连接稳定（部分平台刚连上会短暂抖动）
        await new Promise(r => setTimeout(r, 220));

        // 检查连接是否仍然有效
        if (!gattServer || !gattServer.connected) {
          throw new Error('Connection lost after connect');
        }

        // Some browsers leave discovery pending after a disconnect.
        // Reject this attempt immediately and ignore any late GATT result.
        const server = gattServer;
        let onLost;
        const lost = new Promise((_, reject) => {
          onLost = () => reject(new Error('Connection lost after connect'));
        });
        targetDevice.addEventListener?.('gattserverdisconnected', onLost);
        try {
          phase = '发现 EPD 服务';
          showConnectionPhase('正在查找设备服务');
          const service = await withTimeout(
            Promise.race([lost, server.getPrimaryService('62750001-d828-918d-fb46-b6c11c675aec')]),
            SERVICE_TIMEOUT_MS, `获取服务超时(${SERVICE_TIMEOUT_MS}ms)`
          );
          addLog('  找到 EPD Service');
          phase = '发现 EPD 特征';
          const characteristic = await withTimeout(
            Promise.race([lost, service.getCharacteristic('62750002-d828-918d-fb46-b6c11c675aec')]),
            CHARACTERISTIC_TIMEOUT_MS, `获取特征超时(${CHARACTERISTIC_TIMEOUT_MS}ms)`
          );
          if (!server.connected || server !== gattServer || targetDevice !== bleDevice)
            throw new Error('Connection lost after connect');
          epdService = service;
          epdCharacteristic = characteristic;
        } finally {
          targetDevice.removeEventListener?.('gattserverdisconnected', onLost);
        }
        addLog('  找到 Characteristic');

        // 连接成功，跳出重试循环
        break;
      } catch (e) {
        const errMsg = e && e.message ? e.message : String(e);
        const elapsed = Date.now() - startedAt;
        addLog(`第 ${retry + 1} 次尝试在「${phase}」失败，尝试耗时 ${elapsed} ms，GATT ${targetDevice.gatt?.connected ? '仍显示连接' : '已断开'}`);
        const isTransientConnectError =
          errMsg.includes('Connection lost after connect') ||
          errMsg.includes('GATT Server is disconnected') ||
          errMsg.includes('超时');
        if (retry < MAX_CONNECT_RETRIES - 1) {
          if (!isTransientConnectError) {
            console.error(e);
          }
          addLog(`连接失败: ${errMsg}，准备重试...`);
          // 清理状态准备重试
          gattServer = null;
          epdService = null;
          epdCharacteristic = null;
          if (targetDevice.gatt && targetDevice.gatt.connected) {
            try {
              const shouldForceReset = errMsg.includes('超时') ||
                errMsg.includes('GATT Server is disconnected') ||
                errMsg.includes('Connection lost after connect');
              if (shouldForceReset) {
                internalDisconnectInProgress = true;
                internalDisconnectSuppressUntil = Date.now() + 1500;
                targetDevice.gatt.disconnect();
                await new Promise(r => setTimeout(r, 260));
              }
            } catch (_) { }
            finally {
              internalDisconnectInProgress = false;
            }
          }
        } else {
          // 最后一次重试也失败
          console.error(e);
          if (errMsg) addLog("connect: " + errMsg);
          window.FirstUseGuide?.connectionError(errMsg || '请检查供电和广播状态。');
          if (targetDevice.gatt.connected) targetDevice.gatt.disconnect();
          addLog('若设备已停播，请确认设备已重启，并在启动后 120 秒内选中设备。');
          internalDisconnectInProgress = false;
          internalDisconnectSuppressUntil = 0;
          disconnect();
          disconnectHint = '连接失败，请检查设备是否在广播，或重新选择设备。';
          showToast(disconnectHint, 4600);
          return;
        }
      }
    }

    const connectedCharacteristic = epdCharacteristic;
    const generation = connectionGeneration;
    showConnectionPhase('正在读取固件版本和设备型号');
    setupOperation = DeviceOperations.begin('connecting');
    const ensureConnected = () => {
      if (generation !== connectionGeneration || targetDevice !== bleDevice ||
          connectedCharacteristic !== epdCharacteristic || !gattServer || !gattServer.connected) {
        throw new Error('连接初始化已中断，请重新连接设备');
      }
    };
    let panelOnDemand = false, clockProbe = false, clockId = false;
    try {
      const versionCharacteristic = await epdService.getCharacteristic('62750003-d828-918d-fb46-b6c11c675aec');
      const versionData = await versionCharacteristic.readValue();
      applyDeviceIdentity(versionData);
      clockId = versionData.byteLength >= 6 && !!(versionData.getUint8(5) & 0x80);
      clockProbe = versionData.byteLength >= 6 && !!(versionData.getUint8(5) & 0x20);
      panelOnDemand = (deviceCapabilities >>> 14) === 1 ||
        ((deviceCapabilities >>> 14) === 0 && versionData.byteLength >= 6 && !!(versionData.getUint8(5) & 0x10));
      updateFirmwareVersionDisplay(appVersion);
      updateButtonStatus();
      addLog(`固件版本: 0x${appVersion.toString(16)}`);
      addLog(`APP版本: v${APP_VERSION} (${APP_BUILD_DATE})`);
    } catch (e) {
      throw new Error(`无法读取固件版本，请使用与设备固件匹配的网页：${e.message || e}`);
    }
    ensureConnected();
    showConnectionPhase('正在初始化设备并读取设置');
    if (appVersion < NEW_WEB_MIN_FIRMWARE_VERSION) {
      window.SiteStats?.connected(targetDevice.name, appVersion);
      const action = await showLegacyFirmwareDialog(appVersion);
      const page = action === 'legacy' ? LEGACY_PAGE_URL : action === 'upgrade' ? 'dfu.html' : null;
      await navigateToDevicePage(page, targetDevice);
      if (!page) addLog('已取消连接。');
      return;
    }

    // 在订阅通知前初始化传图模块：固件可能在 CCCD 启用/INIT 后立即推送
    // "mtu=<n> rle=1"，而 init() 会复位 RLE 能力，不能晚于该通知执行。
    if (typeof BleTransfer !== 'undefined') {
      BleTransfer.init();
    }

    try {
      // 必须先挂监听器，再开启通知。固件会在 CCCD 写入完成时立即推送
      // 配置/MTU/电压，否则首批通知可能在 startNotifications() 返回前丢失。
      updateBatteryVoltageDisplay(null, '等待上报');
      window.ClockDrift?.connect(targetDevice, `${appVersion}/${firmwareRevision}`, !!(deviceCapabilities & (1 << 11)), clockProbe, clockTrimSupported, clockId);
      epdCharacteristic.addEventListener('characteristicvaluechanged', (event) => {
        if (generation === connectionGeneration && event.target === epdCharacteristic) {
          handleNotify(event.target.value);
        }
      });
      await epdCharacteristic.startNotifications();
      ensureConnected();
      // Lazy-loaded resource scripts may not be registered yet; the shared hook
      // binds now when available and can be called again after late loading.
      rebindResourceInstaller();

      // On-demand devices report status on subscription. Uploads can wake the panel on block zero or request INIT for MTU recovery.
      if (!panelOnDemand &&
          !await write(EpdCmd.INIT, null, true, true, true, setupOperation)) {
        throw new Error('连接后初始化失败：INIT 命令未完成');
      }
    } catch (e) {
      console.error(e);
      throw e;
    }

    ensureConnected();
    if (deviceCapabilities & (1 << 11)) {
      await write(0x27, [0, 1, 1, 1], true, true, true, setupOperation);
      ensureConnected();
    }
    if (await waitForNegotiatedMtu()) {
      addLog(`传图MTU已就绪: ${currentMtuValue()}`);
    } else {
      addLog('尚未收到设备MTU，发图前会再等待一次');
    }
    ensureConnected();

    if (clockProbe && window.ClockDrift) {
      await window.ClockDrift.measure(payload => write(0x95, payload, true, false, true, setupOperation));
      ensureConnected();
    }
    if (clockTrimSupported && window.ClockDrift && document.body.classList.contains('debug-mode')) {
      await window.ClockDrift.readTrim(setupOperation);
      ensureConnected();
    }
    if (window.CalendarAnnotations && deviceSupports(4) && EpdFirmwarePolicy.isNewFirmware(appVersion)) {
      await window.CalendarAnnotations.loadFromDevice(setupOperation, { automatic: true });
      ensureConnected();
    }
    if (window.ExternalResourceInstaller && deviceSupports(5) && EpdFirmwarePolicy.isNewFirmware(appVersion)) {
      await window.ExternalResourceInstaller.refresh(setupOperation);
      ensureConnected();
    }
    if (deviceCapabilities & (1 << 10)) {
      await loadBroadcastSettings(setupOperation, LITE_PANEL_REPLY_TIMEOUT_MS);
      ensureConnected();
    }
    let holidayState, calendarState;
    if (deviceCapabilities & (1 << 9)) {
      holidayState = await loadHolidayStatus(setupOperation, LITE_PANEL_REPLY_TIMEOUT_MS);
      ensureConnected();
      if (liteCalendarSyncSupported) {
        try {
          const state = await litePersonalState(LITE_CALENDAR_RECORD, setupOperation, 5000);
          ensureConnected();
          liteCalendarCapacity = state.max;
          calendarState = state;
        } catch (error) {
          ensureConnected();
          addLog(`读取历法容量失败，同步时会重试：${error.message}`);
        }
      }
    }
    if (liteIdleTimeoutSupported) {
      applyLiteIdleTimeout(null);
      try {
        const timeout = await requestLiteIdleTimeout(0, [], setupOperation, LITE_PANEL_REPLY_TIMEOUT_MS);
        ensureConnected();
        applyLiteIdleTimeout(timeout);
      } catch (error) {
        ensureConnected();
        addLog(`读取空闲断开设置失败：${error.message}`);
      }
    }

    if (document.getElementById('chinaHolidayAuto')?.checked &&
        (holidayState || deviceSupports(5)) && window.CalendarSync) {
      try {
        if (liteCalendarSyncSupported && !calendarState) throw new Error('未取得历法覆盖表状态');
        const inventory = await readCalendarInventory(setupOperation, holidayState, calendarState);
        ensureConnected();
        calendarInventory = inventory;
      } catch (error) {
        ensureConnected();
        calendarInventory = { error: error.message };
        addLog('未能核对设备日历：' + error.message);
      }
    }
    ensureConnected();
    disconnectHint = '';
    try {
      if (targetDevice.id) {
        window.localStorage?.setItem(LAST_DEVICE_KEY, targetDevice.id);
        window.ConsoleUI?.rememberDevice?.(targetDevice.id, targetDevice.name || '墨水屏', deviceProfileLabel());
      }
    } catch (_) { /* Same-page reconnect is still available. */ }

    document.getElementById("connectbutton").innerHTML = '断开';
    window.SiteStats?.connected(targetDevice.name, appVersion, deviceCapabilitiesKnown ? deviceCapabilities : null, deviceModelId);
    if (deviceCapabilities & (1 << 13)) {
      const description = liteIdleDescription();
      addLog(description);
      setStatus(`已连接。${description}`);
    }
    updateButtonStatus();
  } catch (e) {
    addLog(`连接初始化失败: ${e.message || e}`);
    window.FirstUseGuide?.connectionError(e.message || String(e));
    if (targetDevice === bleDevice) {
      if (targetDevice.gatt && targetDevice.gatt.connected) {
        try { targetDevice.gatt.disconnect(); }
        catch (error) { addLog(`断开蓝牙失败: ${error.message || error}`); }
      }
      if (gattServer || epdCharacteristic) disconnect();
      disconnectHint = '设备初始化失败，请检查操作日志后重连。';
      showToast(disconnectHint, 4600);
    }
  } finally {
    isConnecting = false;
    connectionPhase = '';
    if (setupOperation) DeviceOperations.end(setupOperation);
    updateButtonStatus();
  }
}

function setStatus(statusText) {
  document.getElementById("status").innerHTML = statusText;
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

function initConsoleLogPreference() {
  try {
    const params = new URLSearchParams(window.location.search);
    const urlFlag = params.get('consoleLog');
    if (urlFlag === 'true' || urlFlag === '1') {
      logToConsole = true;
      localStorage.setItem(LOG_CONSOLE_STORAGE_KEY, '1');
      return;
    }
    if (urlFlag === 'false' || urlFlag === '0') {
      logToConsole = false;
      localStorage.setItem(LOG_CONSOLE_STORAGE_KEY, '0');
      return;
    }
    const stored = localStorage.getItem(LOG_CONSOLE_STORAGE_KEY);
    if (stored === '0') {
      logToConsole = false;
      return;
    }
  } catch (_) {
    // 忽略本地存储不可用等异常，默认开启console日志
    logToConsole = true;
  }
}

function setConsoleLogEnabled(enabled) {
  logToConsole = !!enabled;
  try {
    localStorage.setItem(LOG_CONSOLE_STORAGE_KEY, logToConsole ? '1' : '0');
  } catch (_) { }
  addLog(`Console日志输出已${logToConsole ? '开启' : '关闭'}`);
}

function addLog(logTXT, action = '') {
  const log = document.getElementById("log");
  const message = String(logTXT == null ? '' : logTXT);
  const level = /失败|超时|错误|异常|Error|failed|invalid/i.test(message) ? 'error'
    : /警告|注意|电压过低|断开|disconnected|warn|warning/i.test(message) ? 'warn'
    : /成功|完成|已连接|已保存|success|connected/i.test(message) ? 'success' : 'info';
  if (!log) {
    if (logToConsole) console[level === 'error' || level === 'warn' ? 'warn' : 'log']('[EPD]', message);
    return;
  }
  if (level === 'error' && typeof log.closest === 'function') {
    const details = log.closest('details');
    if (details) details.open = true;
  }
  // 只有用户当前停留在底部附近时才自动滚动，避免查看历史日志被强制拉回底部。
  const autoFollow = (log.scrollHeight - (log.scrollTop + log.clientHeight)) < 24;
  const now = new Date();
  const time = String(now.getHours()).padStart(2, '0') + ":" +
    String(now.getMinutes()).padStart(2, '0') + ":" +
    String(now.getSeconds()).padStart(2, '0') + " ";

  const logEntry = document.createElement('div');
  const timeSpan = document.createElement('span');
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
  logEntry.appendChild(document.createTextNode(message));

  log.appendChild(logEntry);

  if (logToConsole) {
    const line = `${time}${action}${message}`;
    const isErr = level === 'error' || level === 'warn';
    if (isErr) {
      console.warn('[EPD]', line);
    } else {
      console.log('[EPD]', line);
    }
  }

  // 增加日志条数限制，方便手机端排查问题（例如查看CRC传输过程）
  while (log.childNodes.length > 200) {
    log.removeChild(log.firstChild);
  }

  if (autoFollow) {
    log.scrollTop = log.scrollHeight;
  }
}

function clearLog() {
  const log = document.getElementById('log');
  if (log) log.innerHTML = '';
}

function fillCanvas(style) {
  ctx.fillStyle = style;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

function canvasLoadMessage() {
  if (pendingImage) return '正在读取图片';
  if (paintManager?.pendingCanvasRestore) return '正在恢复画布';
  return '';
}

function updateImageActions(deviceDisabled = !gattServer?.connected || !!DeviceOperations.current) {
  const message = canvasLoadMessage();
  const send = document.getElementById('sendimgbutton');
  if (send) {
    send.disabled = !!message || deviceDisabled;
    send.textContent = message ? message + '…' : '发送图片';
  }
  for (const id of ['downloadPreviewButton', 'downloadDataArrayButton']) {
    const button = document.getElementById(id);
    if (button) button.disabled = !!message;
  }
}

function finishImageLoad() {
  if (!pendingImage) return;
  pendingImage = null;
  updateImageActions();
}

function resetImageFile() {
  const imageFile = document.getElementById('imageFile');
  if (imageFile) imageFile.value = '';
  window.ConsoleUI?.refreshImageFileName?.();
}

function cancelImageLoad() {
  if (!pendingImage) return;
  finishImageLoad();
  resetImageFile();
}

function prepareCanvasExport() {
  const message = canvasLoadMessage();
  if (message) {
    showToast(message + '，请稍后再试。');
    return false;
  }
  flushImageAdjustments();
  if (paintManager && typeof paintManager.prepareExport === 'function') paintManager.prepareExport();
  return true;
}

function nativeCanvasSize() {
  return screenQuarterTurns % 2
    ? { width: canvas.height, height: canvas.width }
    : { width: canvas.width, height: canvas.height };
}

// Invert the panel's physical turn once, after compositing all visible layers.
// Copy whole RGBA pixels before row padding (300 px would otherwise take 38 bytes).
function panelImageData() {
  const { width, height } = canvas;
  const image = ctx.getImageData(0, 0, width, height);
  if (!screenQuarterTurns) return image;
  const native = nativeCanvasSize();
  const output = new ImageData(native.width, native.height);
  const src = new Uint32Array(image.data.buffer);
  const dst = new Uint32Array(output.data.buffer);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (screenQuarterTurns === 1) dst[(width - 1 - x) * height + y] = src[i];
      else if (screenQuarterTurns === 3) dst[x * height + height - 1 - y] = src[i];
      else dst[src.length - 1 - i] = src[i];
    }
  }
  return output;
}

function captureCanvasOrientation() {
  return screenQuarterTurns;
}

function restoreCanvasOrientation(turns, preset) {
  screenQuarterTurns = [1, 2, 3].includes(turns) ? turns : 0;
  const native = nativeCanvasSize();
  const matches = canvasSizes.filter(size => size.width === native.width && size.height === native.height);
  const sizeSelect = document.getElementById('canvasSize');
  const matched = matches.find(size => size.name === preset) || matches[0];
  if (matched && sizeSelect) sizeSelect.value = matched.name;
  updateOrientationBadge();
}

function setCanvasTitle(title) {
  const canvasTitle = document.querySelector('.canvas-title');
  if (canvasTitle) {
    canvasTitle.innerText = title;
    canvasTitle.style.display = title && title !== '' ? 'block' : 'none';
  }
}

function updateImage() {
  const imageFile = document.getElementById('imageFile');
  if (!imageFile || !canvas || !ctx) return;
  flushImageAdjustments();
  finishImageLoad();
  if (!imageFile.files || imageFile.files.length === 0) return;
  const file = imageFile.files[0];
  if (window.ConsoleUI && typeof window.ConsoleUI.validateImageFile === 'function') {
    const validationError = window.ConsoleUI.validateImageFile(file);
    if (validationError) {
      showToast(validationError, 4000);
      addLog(validationError);
      resetImageFile();
      return;
    }
  }
  // Only captureBaseImage on successful decode supersedes a pending cache restore.
  const image = new Image();
  pendingImage = image;
  updateImageActions();
  let imageUrl;
  const releaseImageUrl = () => {
    if (imageUrl) { URL.revokeObjectURL(imageUrl); imageUrl = null; }
  };
  const reportImageError = () => {
    releaseImageUrl();
    if (pendingImage !== image) return;
    cancelImageLoad();
    const message = '图片读取失败，请选择有效的 PNG、JPG、BMP 或 WebP 图片。';
    showToast(message, 4000);
    addLog(message);
    if (typeof window !== 'undefined' && window.CanvasView) window.CanvasView.refresh();
  };
  image.onload = function () {
    releaseImageUrl();
    if (pendingImage !== image) return;
    if (!image.width || !image.height) { reportImageError(); return; }
    try {
      if (cropManager.isCropMode()) cropManager.exitCropMode();
      paintManager.photo = { source: image, turns: 0, mirrored: false };
      renderPhoto();
      convertDithering();
      updateOrientationBadge();
      paintManager.refreshCanvasView();
      window.ConsoleUI?.rememberImage?.(file, image);
    } finally {
      finishImageLoad();
    }
  };
  image.onerror = reportImageError;
  try {
    imageUrl = URL.createObjectURL(file);
    image.src = imageUrl;
  } catch (_) {
    reportImageError();
  }
}

function updateOrientationBadge() {
  if (!canvas || !paintManager) return;
  const orientation = document.getElementById('screenOrientation');
  const fit = document.getElementById('imageFit');
  const native = nativeCanvasSize();
  const shape = (w, h) => w === h ? '方屏' : w > h ? '横屏' : '竖屏';
  const turned = shape(native.height, native.width);
  const names = [shape(native.width, native.height), turned + '向右', '倒置', turned + '向左'];
  if (orientation) {
    const suffixes = ['', ' ↷', ' 180°', ' ↶'];
    for (const option of orientation.options || []) {
      option.textContent = names[option.value] + suffixes[option.value];
    }
    orientation.value = String(screenQuarterTurns);
  }
  if (fit) fit.value = paintManager.imageFit;
  const badge = document.getElementById('orientationBadge');
  if (badge) badge.innerText = `${names[screenQuarterTurns]} · ${canvas.width} × ${canvas.height}`;
  const edit = document.getElementById('editCrop');
  if (edit) edit.disabled = !paintManager.baseImageData;
  const options = document.getElementById('imageFitOptions');
  const actions = document.getElementById('cropActions');
  if (options) {
    options.hidden = !!cropManager?.isCropMode();
    for (const button of options.querySelectorAll?.('[data-fit]') || [])
      button.setAttribute('aria-pressed', String(button.dataset.fit === paintManager.imageFit));
  }
  if (actions) actions.hidden = !cropManager?.isCropMode();
  const hint = document.getElementById('imageLayoutHint');
  if (hint) {
    const placement = ['按屏幕原方向放置', '将屏幕顺时针转 90°，原上边朝右', '将屏幕旋转 180°', '将屏幕逆时针转 90°，原上边朝左'];
    const sizing = {
      contain: '等比居中，空白处可添加文字',
      cover: cropManager?.isCropMode() ? '拖动或缩放照片后点击“完成裁剪”' : '等比铺满，超出部分会裁去，可拖动裁剪调整取景',
      stretch: '填满屏幕，照片比例可能改变'
    };
    hint.textContent = `${placement[screenQuarterTurns]}。${sizing[paintManager.imageFit]}。`;
  }
}

// Keep the decoded photo separate from its fitted bitmap. Switching layout or
// rotating the photo must not scale a previous crop, its margins, or the ink.
function photoPlacement(photo, fit, width, height) {
  const ratio = photo.aspect || photo.source.width / photo.source.height;
  const aspect = photo.turns % 2 ? 1 / ratio : ratio;
  const cover = fit === 'cover';
  let w = width, h = height;
  if (fit !== 'stretch') {
    h = cover ? Math.max(height, width / aspect) * (photo.zoom || 1) : Math.min(height, width / aspect);
    w = h * aspect;
  }
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  const x = Math.round((width - w) * (cover ? photo.focusX ?? 0.5 : 0.5));
  const y = Math.round((height - h) * (cover ? photo.focusY ?? 0.5 : 0.5));
  return { x, y, w, h, aspect };
}

// Use full image bounds, including the part outside a cover crop, to move ink.
// A crop preview may change many times before the user commits it.
function reflowImageLayout(oldWidth = canvas.width, oldHeight = canvas.height) {
  const { width, height } = canvas;
  const photo = paintManager.photo;
  const bounds = photo && photoPlacement(photo, paintManager.imageFit, width, height);
  paintManager.resizeElements(oldWidth, oldHeight, width, height, photo?.bounds, bounds);
  if (photo) photo.bounds = bounds;
  renderPhoto(cropManager.isCropMode(), bounds);
}

function renderPhoto(preview = false, bounds = null) {
  const photo = paintManager.photo;
  if (!photo) return;
  const { width, height } = canvas;
  const placement = bounds || photoPlacement(photo, paintManager.imageFit, width, height);
  const { x, y, w, h, aspect } = placement;
  fillCanvas('white');
  ctx.save();
  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate(photo.turns * Math.PI / 2);
  if (photo.mirrored) ctx.scale(-1, 1);
  const [dw, dh] = photo.turns % 2 ? [h, w] : [w, h];
  ctx.drawImage(photo.source, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
  if (preview) return;
  photo.bounds = placement;
  paintManager.captureBaseImage();
  // Persist only the visible region. Strip letterboxing on reload so it is
  // never counted as part of the photo on subsequent changes of orientation.
  paintManager.photoFrame = {
    x: Math.max(0, x), y: Math.max(0, y), width: Math.min(w, width), height: Math.min(h, height),
    aspect: paintManager.imageFit === 'cover' ? width / height : aspect
  };
}

function ensurePhotoSource() {
  if (!paintManager.photo && paintManager.baseImageData) {
    const image = paintManager.baseImageData;
    const frame = paintManager.photoFrame || { x: 0, y: 0, width: image.width, height: image.height };
    const source = document.createElement('canvas');
    source.width = frame.width;
    source.height = frame.height;
    source.getContext('2d').putImageData(image, -frame.x, -frame.y);
    const bounds = { x: frame.x, y: frame.y, w: frame.width, h: frame.height };
    paintManager.photo = { source, aspect: frame.aspect, turns: 0, mirrored: false, bounds };
  }
}

function updateImageFit(fit = document.getElementById('imageFit').value) {
  flushImageAdjustments();
  if (fit === paintManager.imageFit) return;
  if (cropManager.isCropMode()) cropManager.exitCropMode();
  ensurePhotoSource();
  paintManager.imageFit = fit;
  reflowImageLayout();
  convertDithering();
  updateOrientationBadge();
}

function editImageCrop() {
  flushImageAdjustments();
  ensurePhotoSource();
  if (!paintManager.photo || cropManager.isCropMode()) return;
  paintManager.setActiveTool(null, '');
  cropManager.initializeCrop();
  updateOrientationBadge();
  const actions = document.getElementById('cropActions');
  if (actions?.scrollIntoView) {
    actions.style.scrollMarginTop = (document.querySelector('.image-action-bar').offsetHeight + 12) + 'px';
    actions.scrollIntoView({ block: 'start' });
  }
}

function cancelImageCrop() {
  if (!cropManager.isCropMode()) return;
  const resized = cropManager.cancelCrop();
  if (resized) reflowImageLayout();
  const latest = imageAdjustmentSettings();
  const changed = Object.keys(latest).some(key => paintManager.imageAdjustments?.[key] !== latest[key]);
  if (resized || changed) convertDithering();
  else paintManager.redrawAll();
  updateOrientationBadge();
}

function updateScreenOrientation() {
  const turns = Number(document.getElementById('screenOrientation').value);
  if (turns === screenQuarterTurns) return;
  flushImageAdjustments();
  screenQuarterTurns = turns;
  updateCanvasSize();
}

function updateCanvasSize(layoutChanged = true) {
  const selectedSizeName = document.getElementById('canvasSize').value;
  const selectedSize = canvasSizes.find(size => size.name === selectedSizeName);
  if (!selectedSize) return;
  flushImageAdjustments();
  const { width: oldWidth, height: oldHeight } = canvas;
  const width = screenQuarterTurns % 2 ? selectedSize.height : selectedSize.width;
  const height = screenQuarterTurns % 2 ? selectedSize.width : selectedSize.height;
  const resized = width !== oldWidth || height !== oldHeight;
  if (resized) {
    ensurePhotoSource();
    canvas.width = width;
    canvas.height = height;
    reflowImageLayout(oldWidth, oldHeight);
  }
  // A config read after reconnect must not undo the chosen panel orientation
  // or replace an in-progress crop with a resized copy of the preview.
  if (!cropManager.isCropMode()) {
    const colorChanged = paintManager.imageAdjustments?.mode !== imageAdjustmentSettings().mode;
    convertDithering(resized || layoutChanged || colorChanged);
  }
  updateOrientationBadge();
  paintManager.refreshCanvasView();
}

// 配置回读后把 debug 驱动下拉纠正为固件实际型号（config[7] = model_id）。
// 仅当列表中存在对应 option 时选中并记录日志；未知型号保留当前选择并警告。
// 只在配置回读（14 字节配置通知 / GET_CONFIG 响应）后调用，不干扰用户手动选择。
function applyDriverCodeFromConfig(config) {
  if (!config || config.length < 8) return false;
  const epddriver = document.getElementById('epddriver');
  if (!epddriver) return false;
  const model = config[7] === 0xff && deviceIsLite420BW() ? deviceModelId : config[7];
  const driverCode = bytes2hex(Uint8Array.of(model));
  const options = epddriver.options || [];
  const supported = Array.prototype.some.call(options, option => option && option.value === driverCode);
  if (!supported) {
    addLog(`警告：设备型号 ${driverCode} 不在驱动列表中，保留当前驱动选择。`);
    return false;
  }
  if (epddriver.value === driverCode) return true;
  epddriver.value = driverCode;
  addLog(`已按设备型号纠正驱动选择: ${driverCode}`);
  return true;
}

function updateDitcherOptions() {
  // Finish any slider gesture while its original panel and palette are still selected.
  flushImageAdjustments();
  const epdDriverSelect = document.getElementById('epddriver');
  const selectedOption = epdDriverSelect.options[epdDriverSelect.selectedIndex];
  const colorMode = selectedOption.getAttribute('data-color');
  const canvasSize = selectedOption.getAttribute('data-size');
  const sizeSelect = document.getElementById('canvasSize');
  // The 3.97 and 7.5 inch presets share a resolution but have distinct identities.
  const presetChanged = !!canvasSize && sizeSelect.value !== canvasSize;

  if (colorMode) document.getElementById('ditherMode').value = colorMode;
  if (presetChanged) sizeSelect.value = canvasSize;

  updateCanvasSize(presetChanged);
  updateModeButtons(!gattServer?.connected || !!DeviceOperations.current);
}

function applyCanvasTransform(transformType) {
  if (cropManager.isCropMode()) {
    showToast('请先完成图片裁剪。');
    return;
  }
  flushImageAdjustments();
  ensurePhotoSource();
  const photo = paintManager.photo;
  if (transformType === 'rotate90') {
    if (!photo) { showToast('请先选择照片。屏幕方向可在“屏幕摆放”中调整。'); return; }
    // The image turns within the fixed viewport. Rotate the crop focus with it.
    photo.turns = (photo.turns + 1) % 4;
    [photo.focusX, photo.focusY] = [1 - (photo.focusY ?? 0.5), photo.focusX ?? 0.5];
  } else {
    // Mirror/flip still act on the complete composition, including editable layers.
    const horizontal = transformType === 'mirror';
    if (photo) {
      photo.mirrored = !photo.mirrored;
      if (horizontal === Boolean(photo.turns % 2)) photo.turns = (photo.turns + 2) % 4;
      if (horizontal) photo.focusX = 1 - (photo.focusX ?? 0.5);
      else photo.focusY = 1 - (photo.focusY ?? 0.5);
    }
    paintManager.transformElements(transformType, canvas.width, canvas.height, canvas.width, canvas.height);
  }
  renderPhoto();
  convertDithering();
  updateOrientationBadge();
}

function rotateCanvas() {
  applyCanvasTransform('rotate90');
}

function mirrorCanvas() {
  applyCanvasTransform('mirror');
}

function flipCanvas() {
  applyCanvasTransform('flip');
}

function clearCanvas() {
  if (confirm('清除画布内容?')) {
    flushImageAdjustments();
    finishImageLoad();
    resetImageFile();
    fillCanvas('white');
    paintManager.clearElements(); // Clear stored text positions and line segments
    paintManager.clearCanvasCache(); // Clear cached data from localStorage
    paintManager.clearScheduleCache(); // Clear schedule cache
    if (cropManager.isCropMode()) cropManager.exitCropMode();
    paintManager.saveToHistory(); // Save cleared canvas to history
    updateOrientationBadge();
    if (typeof window !== 'undefined' && window.CanvasView) window.CanvasView.refresh();
    return true;
  }
  return false;
}

const IMAGE_PRESETS = {
  photo: { algorithm: 'floydSteinberg', strength: 1, contrast: 1.2 },
  text: { algorithm: 'none', strength: 1, contrast: 1.6 },
  comic: { algorithm: 'atkinson', strength: 0.8, contrast: 1.4 },
  qr: { algorithm: 'none', strength: 1, contrast: 1 },
};

function applyImagePreset(name) {
  const preset = IMAGE_PRESETS[name];
  if (!preset) return;
  flushImageAdjustments();
  const settings = imageAdjustmentSettings();
  if (!Object.keys(preset).every(key => settings[key] === preset[key])) {
    restoreImageAdjustments(preset);
    rememberImageAdjustments();
    applyDither();
  }
  if (cropManager?.isCropMode()) showToast('完成裁剪后应用效果。');
}

const IMAGE_PREFERENCES_KEY = 'epd.imageAdjustments.v1';

function rememberImageAdjustments() {
  try {
    const { algorithm, contrast, strength } = imageAdjustmentSettings();
    window.localStorage?.setItem(IMAGE_PREFERENCES_KEY, JSON.stringify({ algorithm, contrast, strength }));
  } catch (_) { /* Editing still works when storage is unavailable. */ }
}

function loadImageAdjustments() {
  try {
    const saved = JSON.parse(window.localStorage?.getItem(IMAGE_PREFERENCES_KEY) || 'null');
    if (!saved) return;
    const options = document.getElementById('ditherAlg').options;
    if (![...options].some(option => option.value === saved.algorithm) ||
        !Number.isFinite(saved.strength) || saved.strength < 0 || saved.strength > 5 ||
        !Number.isFinite(saved.contrast) || saved.contrast < 0.5 || saved.contrast > 2) return;
    // The driver owns the color mode. Never restore it from another screen.
    restoreImageAdjustments({ algorithm: saved.algorithm, strength: saved.strength, contrast: saved.contrast });
  } catch (_) { /* Ignore damaged preferences. */ }
}

function imageAdjustmentSettings() {
  const number = (id, min, max, fallback) => {
    const value = Number(document.getElementById(id)?.value);
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  };
  return { algorithm: document.getElementById('ditherAlg').value,
    strength: number('ditherStrength', 0, 5, 1), contrast: number('ditherContrast', 0.5, 2, 1.2),
    mode: document.getElementById('ditherMode').value };
}

function restoreImageAdjustments(settings) {
  const values = { ditherAlg: settings.algorithm, ditherStrength: settings.strength,
    ditherContrast: settings.contrast, ditherMode: settings.mode };
  for (const [id, value] of Object.entries(values)) {
    const node = document.getElementById(id);
    if (node && value !== undefined) node.value = value;
  }
  syncImageAdjustmentControls();
}

function syncImageAdjustmentControls() {
  const settings = imageAdjustmentSettings();
  document.getElementById('ditherStrengthValue').textContent = settings.strength.toFixed(1);
  document.getElementById('ditherContrastValue').textContent = settings.contrast.toFixed(1);
  document.getElementById('ditherStrength').disabled = settings.algorithm === 'none';
  for (const button of document.querySelectorAll?.('[data-image-preset]') || []) {
    const preset = IMAGE_PRESETS[button.dataset.imagePreset];
    button.setAttribute('aria-pressed', String(Object.keys(preset).every(key => preset[key] === settings[key])));
  }
  const hint = document.getElementById('imageAdjustmentHint');
  if (hint) hint.textContent = settings.mode === 'sixColor'
    ? '六色模式支持预览和数组导出，当前固件不能发送。'
    : settings.algorithm === 'none' && settings.contrast === 1
      ? '二维码建议完整显示，保留四周白边。发送前请用手机扫码检查。'
      : '预设只调整算法、强度和对比度，不改变颜色模式。参数保存在当前浏览器。';
}

// Only live slider previews are speculative. Export, undo and change still
// flush synchronously using the exact same renderer and the latest controls.
let previewWorker = null, previewSource = null, previewBusy = false, previewFailed = false;
let previewIdleTimer;
function releasePreviewWorker() {
  previewWorker?.terminate();
  previewWorker = previewSource = null;
  previewBusy = false;
}
function previewImageAdjustments() {
  if (!imageAdjustmentPending || cropManager.isCropMode() || previewBusy) return;
  const source = paintManager.baseImageData;
  if (!source || previewFailed || typeof Worker === 'undefined') return convertDithering(false);
  const settings = imageAdjustmentSettings();
  const revision = paintManager.workspaceRevision;
  const fallback = () => {
    releasePreviewWorker();
    previewFailed = true;
    if (imageAdjustmentPending && !cropManager.isCropMode()) convertDithering(false);
  };
  try {
    if (!previewWorker) {
      previewWorker = new Worker(document.getElementById('ditherScript').src);
      previewWorker.onerror = previewWorker.onmessageerror = fallback;
    }
    clearTimeout(previewIdleTimer);
    previewBusy = true;
    previewWorker.onmessage = ({ data }) => {
      previewBusy = false;
      previewWorker.onmessage = null;
      previewIdleTimer = setTimeout(releasePreviewWorker, 15000);
      if (!imageAdjustmentPending || cropManager.isCropMode()) return;
      const latest = imageAdjustmentSettings();
      if (paintManager.workspaceRevision !== revision || paintManager.baseImageData !== source) {
        previewImageAdjustments();
        return;
      }
      paintManager.processedBaseImageData = data;
      paintManager.imageAdjustments = settings;
      paintManager.workspaceRevision++;
      paintManager.redrawAll();
      // During a long drag, display completed frames and coalesce the queue
      // to the newest setting. A committed change invalidates pending frames.
      if (Object.keys(settings).some(key => settings[key] !== latest[key])) previewImageAdjustments();
    };
    previewWorker.postMessage({ source: previewSource === source ? null : source,
      settings, frame: paintManager.photoFrame });
    previewSource = source;
  } catch (_) { fallback(); }
}

function convertDithering(saveHistory = true) {
  // The source bitmap stays intact; vectors are composed after its preview.
  const settings = imageAdjustmentSettings(), previous = paintManager.imageAdjustments;
  const unchanged = previous && Object.keys(settings).every(key => settings[key] === previous[key]);
  if (!unchanged || !paintManager.processedBaseImageData)
    paintManager.processedBaseImageData = paintManager.baseImageData
      ? renderImageAdjustments(paintManager.baseImageData, settings, paintManager.photoFrame) : null;
  paintManager.imageAdjustments = settings;
  paintManager.workspaceRevision++;
  paintManager.redrawAll();
  if (saveHistory) paintManager.saveToHistory();
}

function flushImageAdjustments() {
  if (imageAdjustmentFrame !== null) { cancelAnimationFrame(imageAdjustmentFrame); imageAdjustmentFrame = null; }
  if (imageAdjustmentTimer !== null) { clearTimeout(imageAdjustmentTimer); imageAdjustmentTimer = null; }
  if (!imageAdjustmentPending) return;
  imageAdjustmentPending = false;
  if (!cropManager?.isCropMode() && paintManager) convertDithering();
}

function applyDither(finishCrop = false) {
  if (!canvas || !ctx || !paintManager || !cropManager) return;
  syncImageAdjustmentControls();
  if (!cropManager.isCropMode()) {
    imageAdjustmentPending = false;
    if (imageAdjustmentFrame !== null) { cancelAnimationFrame(imageAdjustmentFrame); imageAdjustmentFrame = null; }
    if (imageAdjustmentTimer !== null) { clearTimeout(imageAdjustmentTimer); imageAdjustmentTimer = null; }
    convertDithering();
    return;
  }
  if (finishCrop) cropManager.finishCrop(() => {
    reflowImageLayout();
    convertDithering();
    updateOrientationBadge();
  });
}

function initEventHandlers() {
  loadImageAdjustments();
  syncImageAdjustmentControls();
  for (const id of ['ditherAlg', 'ditherStrength', 'ditherContrast'])
    document.getElementById(id).addEventListener('change', rememberImageAdjustments);
  for (const id of ['ditherStrength', 'ditherContrast']) {
    const input = document.getElementById(id);
    input.addEventListener('input', () => {
      syncImageAdjustmentControls();
      if (cropManager.isCropMode()) return;
      imageAdjustmentPending = true;
      if (imageAdjustmentFrame === null) imageAdjustmentFrame = requestAnimationFrame(() => {
        imageAdjustmentFrame = null;
        previewImageAdjustments();
      });
      if (imageAdjustmentTimer !== null) clearTimeout(imageAdjustmentTimer);
      imageAdjustmentTimer = setTimeout(flushImageAdjustments, 300);
    });
    input.addEventListener('change', flushImageAdjustments);
  }
  document.addEventListener('pointerdown', event => {
    if (!['ditherStrength', 'ditherContrast'].includes(event.target?.id)) flushImageAdjustments();
  }, true);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushImageAdjustments(); });
  window.addEventListener?.('pagehide', flushImageAdjustments);
}

function checkDebugMode() {
  const link = document.getElementById('debug-toggle');
  const urlParams = new URLSearchParams(window.location.search);
  const debugMode = urlParams.get('debug');

  if (debugMode === 'true') {
    document.body.classList.add('debug-mode');
    if (link) {
      link.innerHTML = '正常模式';
      urlParams.delete('debug');
      link.setAttribute('href', window.location.pathname + (urlParams.toString() ? '?' + urlParams.toString() : '') + (window.location.hash || ''));
    }
    addLog("注意：开发模式功能已开启！不懂请不要随意修改，否则后果自负！");
  } else {
    document.body.classList.remove('debug-mode');
    if (link) {
      link.innerHTML = '开发模式';
      urlParams.set('debug', 'true');
      link.setAttribute('href', window.location.pathname + '?' + urlParams.toString() + (window.location.hash || ''));
    }
  }
}

function updateFooterInfo() {
  const footerCopy = document.getElementById('footerCopy');
  const footerVersion = document.getElementById('footerVersion');

  if (footerVersion) {
    footerVersion.innerText = `总版本: v${APP_VERSION} | 更新时间: ${APP_BUILD_DATE}`;
  }

  if (footerCopy) {
    const yearFromBuildDate = APP_BUILD_DATE && APP_BUILD_DATE.length >= 4
      ? APP_BUILD_DATE.substring(0, 4)
      : `${new Date().getFullYear()}`;
    footerCopy.innerHTML = `&copy;Source from tsl0922, modify by DYC ${yearFromBuildDate}.`;
  }
}

let consoleInitialized = false;
function initConsole() {
  if (consoleInitialized) return;
  consoleInitialized = true;
  textDecoder = null;
  canvas = document.getElementById('canvas');
  ctx = canvas.getContext("2d", { willReadFrequently: true });

  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  paintManager = new PaintManager(canvas, ctx);
  cropManager = new CropManager(canvas, paintManager);

  paintManager.initPaintTools();
  cropManager.initCropTools();
  initEventHandlers();
  initConsoleLogPreference();
  window.setConsoleLogEnabled = setConsoleLogEnabled;
  applyWebBluetoothSupport();
  updateDeviceFilterButton();
  updateButtonStatus();
  updateFooterInfo();
  updateOrientationBadge();
  updateBatteryVoltageDisplay();
  checkDebugMode();
  if (window.ClockDrift && document.body.classList.contains('debug-mode')) window.ClockDrift.init();
  if (window.CalendarAnnotations) {
    window.CalendarAnnotations.init();
  }
  if (typeof initDfuPanel === 'function') {
    initDfuPanel();
  }
  if (window.ConsoleUI && typeof window.ConsoleUI.init === 'function') {
    window.ConsoleUI.init();
  }
}

// main.js 提前提供版本策略；界面等其余 defer 脚本就绪后初始化。
// Device controls must not wait for optional third-party requests to finish.
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading' || document.readyState === 'interactive') {
    document.addEventListener('DOMContentLoaded', initConsole, { once: true });
  } else if (document.readyState === 'complete') {
    initConsole();
  }
}
