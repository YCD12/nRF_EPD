(function () {
  'use strict';

  const CONTROL_UUID = '8ec90001-f315-4f60-9fb8-838830daea50';
  const PACKET_UUID = '8ec90002-f315-4f60-9fb8-838830daea50';
  const BUTTON_UUID = '8ec90003-f315-4f60-9fb8-838830daea50';
  const EPD_NOTIFY_UUID = '62750002-d828-918d-fb46-b6c11c675aec';
  const EPD_VERSION_UUID = '62750003-d828-918d-fb46-b6c11c675aec';
  const EPD_APP_SERVICE_UUID = '62750001-d828-918d-fb46-b6c11c675aec';
  const DFU_SERVICE_UUID = 0xFE59;
  const LITTLE_ENDIAN = true;
  const COMPAT_PACKET_SIZE = 20;
  const DEFAULT_PRN = 16;
  const COMPAT_PRN = 12;
  const PRN_TIMEOUT_MS = 4000;
  const SLOW_PRN_MS = 100;
  const MAX_OBJECT_RETRIES = 2;
  const MAX_CONSECUTIVE_PRN_FAILURES = 3;
  const PROGRESS_INTERVAL_MS = 100;
  const DFU_RESPONSE_TIMEOUT_MS = 10000;
  const CONNECT_TIMEOUT_MS = 5000;
  const FIRST_APP_CONNECT_TIMEOUT_MS = 8000;
  const GATT_SETTLE_MS = 300;
  const SERVICE_TIMEOUT_MS = 6000;
  const CHARS_TIMEOUT_MS = 5000;
  const PACKET_WRITE_TIMEOUT_MS = 5000;
  const BATTERY_REPORT_TIMEOUT_MS = 1500;
  const LOW_BATTERY_THRESHOLD_MV = 2800;
  const CRITICAL_BATTERY_SHUTDOWN_MV = 2700;
  const DFU_OBJECT_EXECUTE_SETTLE_MS = 180;
  const APP_FLASH_START_ADDR = 0x19000;
  const APP_FLASH_SIZE_BYTES = 0xE000;
  // Approximate spare DFU cache space for the current flash layout.
  // This is only a heuristic for combo-package precheck and should be kept
  // aligned with the linker/bootloader layout when the project changes.
  const DFU_APP_CACHE_ESTIMATE_BYTES = 0xE000;
  const DFU_APP_FILTERS = [
    { services: [EPD_APP_SERVICE_UUID] },
    { namePrefix: 'NRF_EPD' }
  ];
  const PROFILE_420 = '4.2 寸 SSD1619 Lite';
  const PROFILE_420_BW = '4.2 寸 SSD1619 Lite 黑白';
  const PRODUCT_LITE = 1;
  const LITE_PERSONAL_TODO = (1 << 8) | (1 << 3);

  const OP = {
    BUTTON_COMMAND: [0x01],
    BUTTON_SET_NAME: 0x02,
    SET_PRN: [0x02],
    CREATE_COMMAND: [0x01, 0x01],
    CREATE_DATA: [0x01, 0x02],
    CALCULATE_CHECKSUM: [0x03],
    EXECUTE: [0x04],
    SELECT_COMMAND: [0x06, 0x01],
    SELECT_DATA: [0x06, 0x02],
    RESPONSE: 0x60,
    BUTTON_RESPONSE: 0x20
  };

  const RESPONSE_MSG = {
    0x00: 'Invalid opcode',
    0x01: 'Operation successful',
    0x02: 'Opcode not supported',
    0x03: 'Missing or invalid parameter value',
    0x04: 'Not enough memory for the data object',
    0x05: 'Object does not match requirements or signature invalid',
    0x07: 'Not a valid object type for Create',
    0x08: 'Operation not permitted in current DFU state',
    0x0A: 'Operation failed',
    0x0B: 'Extended error'
  };

  const EXTENDED_ERROR_MSG = {
    0x00: 'No extended error code set',
    0x01: 'Invalid error code',
    0x02: 'Wrong command format',
    0x03: 'Unsupported or unknown command',
    0x04: 'Invalid init command',
    0x05: 'Firmware version too low',
    0x06: 'Hardware version mismatch',
    0x07: 'SoftDevice FWID mismatch',
    0x08: 'Init packet has no signature',
    0x09: 'Unsupported hash type',
    0x0A: 'Firmware hash calculation failed',
    0x0B: 'Unsupported signature type',
    0x0C: 'Firmware hash mismatch',
    0x0D: 'Insufficient device storage'
  };

  let dfuPackage = null;
  let packageLoadGeneration = 0;
  let dfuBusy = false;
  let pendingManualSession = null;
  let packageReady = false;
  let appHandoff = null;
  let verificationDevice = null;
  let expectedApplication = null;
  let selfCheckPassed = false, transferConfirmed = false, dfuError = '';
  const pendingNames = new Map();

  function getDfuPageState() {
    return {
      busy: dfuBusy,
      packageReady,
      hasPendingSession: !!pendingManualSession,
      applicationName: pendingManualSession?.appDevice?.name || appHandoff?.deviceName || '',
      expectedName: pendingManualSession?.expectedName || '',
      bootloaderName: pendingManualSession?.device?.name || '',
      hasBootloader: !!pendingManualSession?.device,
      nameConfirmed: !!pendingManualSession?.nameConfirmed,
      canVerify: !!verificationDevice,
      selfCheckPassed, transferConfirmed, error: dfuError
    };
  }

  function getDfuOptions() {
    const prn = document.getElementById('dfuPrnValue');
    const size = document.getElementById('dfuPacketSize');
    return { prn: prn ? Number(prn.value) : DEFAULT_PRN, packetSize: Number(size?.value) };
  }

  function notifyDfuPageStateChange() {
    const fileEl = document.getElementById('dfuPackageFile');
    if (fileEl) fileEl.disabled = !!(dfuBusy || pendingManualSession);
    window.onDfuPageStateChange?.(getDfuPageState());
  }

  function setPendingManualSession(session) {
    pendingManualSession = session;
    notifyDfuPageStateChange();
  }

  function getErrorMessage(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    if (err.message) return err.message;
    return String(err);
  }

  function isPickerCancelled(err) {
    if (!err) return false;
    if (err.name === 'NotFoundError') return true;
    return /User cancelled|cancelled|canceled/i.test(getErrorMessage(err));
  }

  function emitLog(message) {
    const line = `[DFU] ${message}`;
    if (typeof addLog === 'function') addLog(line);
    else console.log(line);
  }

  function setDfuStatus(message, isError) {
    dfuError = isError ? message : '';
    const statusEl = document.getElementById('dfuStatus');
    if (!statusEl) return;
    statusEl.textContent = `状态：${message}`;
    statusEl.classList.toggle('error', !!isError);
    if (!dfuBusy) window.FirstUseGuide?.dfuChanged(getDfuPageState());
  }

  function setDfuRetryInfo(text) {
    const el = document.getElementById('dfuRetryInfo');
    if (!el) return;
    if (!text) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    el.style.display = 'block';
    el.textContent = text;
  }

  function setDfuPrecheck(text, warn = false) {
    const el = document.getElementById('dfuPrecheck');
    if (!el) return;
    if (!text) {
      el.style.display = 'none';
      el.textContent = '';
      el.classList.remove('warn');
      return;
    }
    el.style.display = 'block';
    el.textContent = text;
    el.classList.toggle('warn', !!warn);
  }

  function formatVersionValue(v) {
    if (!Number.isFinite(v)) return '未知';
    return `0x${v.toString(16)} (${v})`;
  }

  function formatBytes(v) {
    if (!Number.isFinite(v)) return '未知';
    if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
    if (v >= 1024) return `${(v / 1024).toFixed(2)} KB`;
    return `${v} B`;
  }

  function parseVarint(u8, start) {
    let value = 0;
    let shift = 0;
    let i = start;
    while (i < u8.length) {
      const b = u8[i++];
      if (shift === 28 && b > 0x0f) break;
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return { value: value >>> 0, next: i };
      }
      shift += 7;
      if (shift > 35) break;
    }
    return null;
  }

  function readProtoField(bytes, field, wireType) {
    for (let offset = 0; offset < bytes.length;) {
      const key = parseVarint(bytes, offset);
      if (!key) return null;
      offset = key.next;
      const wire = key.value & 7;
      if (wire === 0 || wire === 2) {
        const value = parseVarint(bytes, offset);
        if (!value) return null;
        offset = value.next;
        if (wire === 2 && value.value > bytes.length - offset) return null;
        if ((key.value >>> 3) === field && wire === wireType) {
          return wire === 0 ? value.value : bytes.subarray(offset, offset + value.value);
        }
        if (wire === 2) offset += value.value;
      } else if (wire === 1 || wire === 5) {
        offset += wire === 1 ? 8 : 4;
      } else {
        return null;
      }
    }
    return null;
  }

  function readInitCommand(initData) {
    // SDK dfu-cc.proto: Packet → SignedCommand → Command → InitCommand.fw_version.
    const signed = readProtoField(new Uint8Array(initData), 2, 2);
    const command = signed && readProtoField(signed, 1, 2);
    const init = command && readProtoField(command, 2, 2);
    return init;
  }

  function readPackageVersion(initData) {
    const init = readInitCommand(initData);
    return init ? readProtoField(init, 1, 0) : null;
  }

  async function checkApplicationImage(image) {
    const signed = readProtoField(new Uint8Array(image.initData), 2, 2);
    if (!signed || readProtoField(signed, 2, 0) !== 0 || readProtoField(signed, 3, 2)?.length !== 64)
      throw new Error('应用 DAT 缺少完整的 ECDSA P-256 签名字段');
    const init = readInitCommand(image.initData);
    if (!init || readProtoField(init, 4, 0) !== 0 || readPackageVersion(image.initData) == null)
      throw new Error('应用 DAT 格式、类型或 DFU 版本无效');
    if (readProtoField(init, 7, 0) !== image.imageData.byteLength)
      throw new Error('应用 DAT 与 BIN 长度不一致');
    const hash = readProtoField(init, 8, 2);
    const expected = hash && readProtoField(hash, 2, 2);
    if (expected?.length !== 32 || readProtoField(hash, 1, 0) !== 3)
      throw new Error('应用 DAT 缺少 SHA-256 校验值');
    if (!globalThis.crypto?.subtle) throw new Error('请通过 HTTPS 或 localhost 打开升级页以校验固件');
    // Nordic stores the digest little-endian. Signature validation stays in the bootloader.
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', image.imageData));
    if (!digest.reverse().every((byte, index) => byte === expected[index]))
      throw new Error('应用 DAT 与 BIN 的 SHA-256 校验不一致，请重新下载升级包');
  }

  function firmwareRevision(identity) {
    return identity.byteLength >= 10 && identity.getUint16(6) === 0x4657
      ? identity.getUint16(8, true) : null;
  }

  function applicationProfile(identity) {
    if (identity.byteLength < 4 || identity.getUint8(1) !== 1) return null;
    const capabilities = identity.getUint16(2, true);
    const product = capabilities >>> 14;
    if (product === 0) return '7.5 寸 UC8179 Full';
    if (product !== PRODUCT_LITE) return null;
    if ((capabilities & LITE_PERSONAL_TODO) !== LITE_PERSONAL_TODO) return '7.5 寸 UC8179 Lite';
    return identity.byteLength >= 5 && identity.getUint8(4) === 0x04 ? PROFILE_420_BW : PROFILE_420;
  }

  function readPackageProfile(image) {
    // These ASCII tags precede the actual BLE identity in the signed BIN.
    const contents = new TextDecoder('latin1').decode(image.imageData);
    const tags = ['EPD420ID', 'EPD420BW', 'EPD750ID'].filter(tag => contents.includes(tag));
    if (!tags.length) {
      throw new Error('应用镜像缺少产品标识，请选用当前工程重新构建的 OTA 包');
    }
    const [tag] = tags;
    const position = contents.indexOf(tag);
    const offset = position + tag.length;
    const identityLength = tag === 'EPD420BW' ? 5 : 4;
    if (tags.length > 1 || contents.includes(tag, position + 1) ||
        offset + identityLength > image.imageData.byteLength) {
      throw new Error('固件包的产品标识不完整或重复');
    }
    const identity = new DataView(image.imageData, offset);
    const profile = applicationProfile(identity);
    const profileMatches = tag === 'EPD420BW' ? profile === PROFILE_420_BW :
      tag === 'EPD420ID' ? profile === PROFILE_420 :
      profile !== PROFILE_420 && profile !== PROFILE_420_BW;
    if (!profile || !profileMatches) {
      throw new Error('固件包的产品标识与能力位不一致');
    }
    return { profile, protocol: identity.getUint8(0), revision: firmwareRevision(identity) };
  }

  async function readApplicationIdentity(server) {
    const service = await withTimeout(server.getPrimaryService(EPD_APP_SERVICE_UUID), SERVICE_TIMEOUT_MS, '未发现墨水屏应用服务');
    const characteristic = await withTimeout(service.getCharacteristic(EPD_VERSION_UUID), CHARS_TIMEOUT_MS, '未发现应用版本特征');
    const value = await withTimeout(characteristic.readValue(), CHARS_TIMEOUT_MS, '读取应用版本超时');
    if (!value.byteLength) throw new Error('设备返回的应用版本为空');
    return { service, identity: value };
  }

  async function readBatteryVoltage(device, service) {
    const characteristic = await withTimeout(service.getCharacteristic(EPD_NOTIFY_UUID),
      CHARS_TIMEOUT_MS, '获取电压通知特征超时', device);
    if (!characteristic.properties.notify && !characteristic.properties.indicate) return null;

    // Enabling notifications queues config, MTU and v=<mV>. Listen first, without sending INIT.
    let onValue;
    const report = new Promise(resolve => {
      const decoder = new TextDecoder();
      onValue = event => {
        const match = /^v=(\d{1,4})$/.exec(decoder.decode(event.target.value));
        if (!match) return;
        const mv = Number(match[1]);
        // EPD_ReadVoltage returns zero on ADC timeout and uses a 3600 mV full scale.
        resolve(mv > 0 && mv <= 3600 ? mv : null);
      };
    });
    characteristic.addEventListener('characteristicvaluechanged', onValue);
    try {
      await withTimeout(characteristic.startNotifications(), CHARS_TIMEOUT_MS, '开启电压通知超时', device);
      return await withTimeout(report, BATTERY_REPORT_TIMEOUT_MS, '未收到电压上报', device);
    } finally {
      characteristic.removeEventListener('characteristicvaluechanged', onValue);
    }
  }

  async function confirmApplicationTarget(device, { service, identity }) {
    window.SiteStats?.identity(device.name, identity);
    const packageProfile = dfuPackage.profile;
    const deviceProfile = applicationProfile(identity);
    const mismatch = packageProfile && deviceProfile && packageProfile !== deviceProfile;
    const name = device.name || '已选墨水屏';
    setDfuStatus(`已选择 ${name}，正在检查电池电量…`);
    const mv = await readBatteryVoltage(device, service).catch(() => null);
    if (!device.gatt.connected) throw new Error('检查电池电量时设备已断开，请重新选择设备');
    const low = mv !== null && mv <= LOW_BATTERY_THRESHOLD_MV;
    const voltage = mv === null ? '未读取到设备电压' : `设备电压 ${(mv / 1000).toFixed(2)} V（${mv} mV）`;
    if (mv !== null && mv < CRITICAL_BATTERY_SHUTDOWN_MV) {
      throw new Error(`设备电压 ${mv} mV，低于关机阈值 2700 mV，已阻止升级。请先恢复稳定供电，再从第 2 步重新选择设备。`);
    }
    emitLog(low ? `${voltage}，电量偏低，建议先充电或更换电池` : voltage);
    let target;
    if (mismatch) {
      target = `型号不同，请确认是否跨型号升级。\n设备 ${name}：${deviceProfile}\n升级包：${packageProfile}\n驱动、颜色或存储布局不同可能导致无法显示或原数据不可用。请先备份。`;
    } else if (identity.byteLength === 1 && identity.getUint8(0) === 0x20) {
      const packageInfo = packageProfile ? `固件包适用 ${packageProfile}。` : '已选择基础固件包。';
      target = `已选择 ${name}。固件 0x20 不支持上报型号。\n${packageInfo}`;
    } else if (packageProfile && deviceProfile) {
      target = `已选择 ${name}（${deviceProfile}）。`;
    } else {
      target = `设备 ${name}（${deviceProfile || '型号未上报'}），固件包 ${packageProfile || '基础固件包（没有应用型号）'}。请手动确认型号匹配。`;
    }
    const current = firmwareRevision(identity), next = dfuPackage.application?.revision;
    if (next != null) target += `\n固件修订号：${current == null ? '未上报' : 'r' + current} → r${next}`;
    const reminder = low
      ? '电池电量偏低，升级时可能断电。建议取消升级，先充电或更换电池。'
      : mv === null ? '请手动检查电池电量，确保升级期间供电稳定。' : '请确认电池电量充足，升级期间不要断电。';
    return window.confirm(`${target}\n${voltage}。\n\n${reminder}\n${low ? '仍要' : '现在'}进入升级模式吗？`);
  }

  function updateVersionPrecheck(baseImage, appImage, profile) {
    const pkg = appImage ? readPackageVersion(appImage.initData) : null;
    const pkgText = appImage ? `包内 DFU 应用版本: ${formatVersionValue(pkg)}` : '基础固件升级包';
    const profileText = profile ? ` | 适用型号: ${profile}` : '';
    let capacityWarn = false;
    let sizeError = '';
    let sizeText = '';
    let capacityHint = '';
    if (appImage && appImage.imageData) {
      const appSize = appImage.imageData.byteLength >>> 0;
      sizeText = ` | 应用镜像: ${formatBytes(appSize)} / 上限 ${formatBytes(APP_FLASH_SIZE_BYTES)} (起始 0x${APP_FLASH_START_ADDR.toString(16)})`;
      if (appSize > APP_FLASH_SIZE_BYTES) {
        sizeError = ` | 错误: 应用镜像超过工程配置应用区上限，当前MCU无法容纳该固件`;
      }
    }
    if (baseImage && baseImage.imageData) {
      const baseSize = baseImage.imageData.byteLength >>> 0;
      capacityHint = ` | 基础镜像(${baseImage.type}): ${formatBytes(baseSize)}`;
      if (baseSize > DFU_APP_CACHE_ESTIMATE_BYTES) {
        capacityWarn = true;
        capacityHint += ` | 提示: 该镜像已接近/超过当前工程常见可用 DFU 缓存估算 ${formatBytes(DFU_APP_CACHE_ESTIMATE_BYTES)}，能否放下还取决于设备当前固件实际占用`;
      } else {
        capacityHint += ` | 提示: 组合包是否能放下仍取决于设备当前固件实际占用，网页只能做近似预检查`;
      }
    }
    setDfuPrecheck(`${pkgText}${profileText}${sizeText}${capacityHint}${sizeError}`, !!(capacityWarn || sizeError));
    return { pkg, capacityWarn, sizeError, capacityHint };
  }

  function setDfuProgress(state) {
    const wrapEl = document.getElementById('dfuProgressWrap');
    const barEl = document.getElementById('dfuProgressBar');
    const textEl = document.getElementById('dfuProgressText');
    if (!wrapEl || !barEl || !textEl) return;

    if (!state) {
      wrapEl.style.display = 'none';
      barEl.style.width = '0%';
      textEl.textContent = '';
      return;
    }
    wrapEl.style.display = 'block';
    const totalBytes = Math.max(1, Number(state.totalBytes || 0));
    const currentBytes = Math.max(0, Number(state.currentBytes || 0));
    const percent = currentBytes >= totalBytes ? 100 : Math.min(99.9, (currentBytes / totalBytes) * 100);
    barEl.style.width = `${percent.toFixed(1)}%`;
    const label = state.object === 'firmware' ? '固件' : '初始化';
    const seconds = Math.ceil((totalBytes - currentBytes) / (1024 * state.speed));
    const eta = state.speed > 0 && seconds > 0 ? ` · 预计剩余 ${seconds} 秒` : '';
    const speed = state.speed ? ` · ${state.speed.toFixed(2)} KiB/s${eta}` : '';
    textEl.textContent = `${label} ${percent.toFixed(1)}% · ${currentBytes}/${totalBytes} B${speed}`;
  }

  function nowMs() {
    return globalThis.performance?.now() ?? Date.now();
  }

  function speedKiB(bytes, elapsedMs) {
    return elapsedMs > 0 ? bytes * 1000 / (1024 * elapsedMs) : 0;
  }

  class DfuTimeoutError extends Error {}

  async function withTimeout(promise, timeoutMs, message, device = null) {
    let timer = null;
    let onDisconnect;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DfuTimeoutError(message)), timeoutMs);
      if (device) {
        onDisconnect = () => reject(new Error('Device disconnected'));
        device.addEventListener('gattserverdisconnected', onDisconnect);
        if (!device.gatt.connected) onDisconnect();
      }
    });
    try {
      return await Promise.race([promise, guard]);
    } finally {
      clearTimeout(timer);
      if (onDisconnect) device.removeEventListener('gattserverdisconnected', onDisconnect);
    }
  }

  function makeCrc32() {
    const table = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) {
        c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1));
      }
      table[i] = c | 0;
    }
    return function crc32Buf(u8, previous = 0) {
      let crc = ~previous;
      for (let i = 0; i < u8.length; i++) {
        crc = (crc >>> 8) ^ table[(crc ^ u8[i]) & 0xFF];
      }
      return (crc ^ -1) | 0;
    };
  }

  async function inflateRaw(compressedBytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('浏览器不支持离线ZIP解压(DecompressionStream缺失)');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([compressedBytes]).stream().pipeThrough(ds);
    const out = await new Response(stream).arrayBuffer();
    return new Uint8Array(out);
  }

  function readLocalFileData(zipBytes, localOffset, compressedSize) {
    const sig = zipBytes[localOffset] |
      (zipBytes[localOffset + 1] << 8) |
      (zipBytes[localOffset + 2] << 16) |
      (zipBytes[localOffset + 3] << 24);
    if ((sig >>> 0) !== 0x04034b50) {
      throw new Error('ZIP本地头校验失败');
    }
    const fileNameLen = zipBytes[localOffset + 26] | (zipBytes[localOffset + 27] << 8);
    const extraLen = zipBytes[localOffset + 28] | (zipBytes[localOffset + 29] << 8);
    const dataStart = localOffset + 30 + fileNameLen + extraLen;
    return zipBytes.slice(dataStart, dataStart + compressedSize);
  }

  async function unzipEntries(arrayBuffer) {
    const zipBytes = new Uint8Array(arrayBuffer);
    let eocdOffset = -1;
    const minEOCD = 22;
    const maxSearch = Math.max(0, zipBytes.length - (0xFFFF + minEOCD));
    for (let i = zipBytes.length - minEOCD; i >= maxSearch; i--) {
      if (zipBytes[i] === 0x50 && zipBytes[i + 1] === 0x4b && zipBytes[i + 2] === 0x05 && zipBytes[i + 3] === 0x06) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) throw new Error('未找到ZIP中央目录');

    const dv = new DataView(arrayBuffer);
    const centralDirSize = dv.getUint32(eocdOffset + 12, true);
    const centralDirOffset = dv.getUint32(eocdOffset + 16, true);
    const centralEnd = centralDirOffset + centralDirSize;
    const textDecoder = new TextDecoder();
    const files = new Map();
    const crc32 = makeCrc32();
    if (centralEnd > eocdOffset) throw new Error('ZIP 中央目录越界');

    let ptr = centralDirOffset;
    while (ptr < centralEnd) {
      const sig = dv.getUint32(ptr, true);
      if (sig !== 0x02014b50) throw new Error('ZIP 中央目录无效');
      const compression = dv.getUint16(ptr + 10, true);
      const compressedSize = dv.getUint32(ptr + 20, true);
      const fileNameLen = dv.getUint16(ptr + 28, true);
      const extraLen = dv.getUint16(ptr + 30, true);
      const commentLen = dv.getUint16(ptr + 32, true);
      const localOffset = dv.getUint32(ptr + 42, true);

      const nameStart = ptr + 46;
      const fileName = textDecoder.decode(zipBytes.slice(nameStart, nameStart + fileNameLen));
      const compressedData = readLocalFileData(zipBytes, localOffset, compressedSize);
      let fileData;
      if (compression === 0) {
        fileData = compressedData;
      } else if (compression === 8) {
        fileData = await inflateRaw(compressedData);
      } else {
        throw new Error(`ZIP压缩方法不支持: ${compression} (${fileName})`);
      }
      if (files.has(fileName)) throw new Error(`ZIP 文件重名：${fileName}`);
      if (fileData.length !== dv.getUint32(ptr + 24, true) ||
          (crc32(fileData) >>> 0) !== dv.getUint32(ptr + 16, true))
        throw new Error(`ZIP 长度或 CRC 校验失败：${fileName}`);
      files.set(fileName, fileData);
      ptr = nameStart + fileNameLen + extraLen + commentLen;
    }
    if (ptr !== centralEnd || files.size !== dv.getUint16(eocdOffset + 10, true))
      throw new Error('ZIP 目录不完整');
    return files;
  }

  class LocalDfuPackage {
    constructor(file) {
      this.file = file;
      this.files = new Map();
      this.manifest = null;
    }

    async load() {
      const bytes = await this.file.arrayBuffer();
      this.files = await unzipEntries(bytes);
      const manifestBytes = this.files.get('manifest.json');
      if (!manifestBytes) throw new Error('未找到 manifest.json，固件包格式不正确');
      const manifestText = new TextDecoder().decode(manifestBytes);
      const parsed = JSON.parse(manifestText);
      if (!parsed.manifest) throw new Error('manifest.json 缺少 manifest 字段');
      this.manifest = parsed.manifest;
      return this;
    }

    getImage(types) {
      for (const type of types) {
        const entry = this.manifest[type];
        if (!entry) continue;
        const initBytes = this.files.get(entry.dat_file);
        const imageBytes = this.files.get(entry.bin_file);
        if (!initBytes?.length || !imageBytes?.length) {
          throw new Error(`固件包缺少文件: ${entry.dat_file || ''} ${entry.bin_file || ''}`);
        }
        return {
          type,
          initFile: entry.dat_file,
          imageFile: entry.bin_file,
          initData: initBytes.buffer.slice(initBytes.byteOffset, initBytes.byteOffset + initBytes.byteLength),
          imageData: imageBytes.buffer.slice(imageBytes.byteOffset, imageBytes.byteOffset + imageBytes.byteLength)
        };
      }
      return null;
    }

    getBaseImage() {
      return this.getImage(['softdevice', 'bootloader', 'softdevice_bootloader']);
    }

    getAppImage() {
      return this.getImage(['application']);
    }
  }

  class LocalSecureDfu {
    constructor(crc32Fn, bluetooth, delayMs = 0, options = {}) {
      this.crc32 = crc32Fn;
      this.bluetooth = bluetooth || (navigator && navigator.bluetooth);
      this.preferredPacketSize = [40, 60].includes(options.packetSize) ? options.packetSize : COMPAT_PACKET_SIZE;
      this.packetSize = COMPAT_PACKET_SIZE;
      this.forceWriteWithResponse = false;
      this.notifyFns = {};
      this.controlChar = null;
      this.packetChar = null;
      this.listeners = { log: [], progress: [] };
      this.connectedDevice = null;
      this.disconnectHandler = null;
      this.disconnectDevice = null;
      this.connectionGeneration = 0;
      this.connectedControlChar = null;
      this.connectedButtonChar = null;
      this.prn = options.prn ?? DEFAULT_PRN;
      // Control writes keep their settling time while data writes adapt independently.
      this.delay = delayMs > 0 ? delayMs : (this.prn > 0 ? 10 : 15);
      this.adaptive = delayMs <= 0 && this.prn > 0;
      this.initialPacketDelay = this.adaptive && this.prn > COMPAT_PRN ? 8 : this.delay;
      this.packetDelay = this.initialPacketDelay;
      this.goodReceipts = 0;
      this.writeRetries = 0;
      this.prnResolver = null;
      this.earlyPrn = null;
    }

    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }

    dispatchEvent(type, payload) {
      const list = this.listeners[type] || [];
      for (const fn of list) fn(payload);
    }

    log(message) {
      this.dispatchEvent('log', { message });
    }

    progress(transfer, currentBytes, force = false) {
      const now = nowMs();
      if (!force && now - transfer.lastProgress < PROGRESS_INTERVAL_MS) return;
      transfer.lastProgress = now;
      if (currentBytes < transfer.sampleOffset || now - transfer.sampleTime >= 500) {
        transfer.speed = speedKiB(Math.max(0, currentBytes - transfer.sampleOffset), now - transfer.sampleTime);
        transfer.sampleOffset = currentBytes;
        transfer.sampleTime = now;
      }
      this.dispatchEvent('progress', {
        object: transfer.objectName, totalBytes: transfer.buffer.byteLength, currentBytes, speed: transfer.speed
      });
    }

    async delayPromise(ms) {
      await new Promise(resolve => setTimeout(resolve, ms));
    }

    async discoverDfuCharacteristics(device, server) {
      // The transfer's disconnect handler is not bound until discovery succeeds.
      // Race each operation separately so a late service cannot start another read.
      let onDisconnect;
      const disconnected = new Promise((_, reject) => {
        onDisconnect = () => reject(new Error('发现 DFU 服务或特征期间连接已断开'));
      });
      const waitConnected = async (operation, timeout, message) => {
        const pending = Promise.race([operation, disconnected]);
        const result = await (timeout ? withTimeout(pending, timeout, message) : pending);
        if (!server.connected) throw new Error('发现 DFU 服务或特征期间连接已断开');
        return result;
      };
      device.addEventListener('gattserverdisconnected', onDisconnect);
      try {
        await waitConnected(this.delayPromise(GATT_SETTLE_MS));
        const service = await waitConnected(
          server.getPrimaryService(DFU_SERVICE_UUID),
          SERVICE_TIMEOUT_MS,
          `获取DFU服务超时(${SERVICE_TIMEOUT_MS}ms)`
        );
        return await waitConnected(
          service.getCharacteristics(),
          CHARS_TIMEOUT_MS,
          `获取DFU特征超时(${CHARS_TIMEOUT_MS}ms)`
        );
      } finally {
        device.removeEventListener('gattserverdisconnected', onDisconnect);
      }
    }

    async gattConnect(device, { application = false, maxAttempts = application ? 3 : 4 } = {}) {
      const role = application ? '应用' : 'Bootloader';
      const safeDisconnect = () => {
        try {
          device.gatt.disconnect();
        } catch (_) { }
      };

      let lastErr = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const started = nowMs();
        const timeout = application && attempt === 1 ? FIRST_APP_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS;
        try {
          // A timed-out connect can finish during backoff. Never reuse it on a retry.
          if (attempt > 1 && device.gatt.connected) {
            this.log(`${role}重试前仍有旧连接，先断开`);
            safeDisconnect();
            await this.delayPromise(GATT_SETTLE_MS);
            if (device.gatt.connected) throw new Error('旧 GATT 连接尚未释放');
          }
          const reuse = device.gatt.connected;
          const server = reuse
            ? device.gatt
            : await withTimeout(device.gatt.connect(), timeout, `GATT连接超时(${timeout}ms)`);
          if (!server.connected) throw new Error('GATT 连接已断开');
          const connected = nowMs();
          this.log(`${role} GATT ${reuse ? '复用已有连接' : '连接请求已返回'}（第 ${attempt}/${maxAttempts} 次，耗时 ${Math.round(connected - started)} ms）`);
          const chars = await this.discoverDfuCharacteristics(device, server);
          this.log(`${role} DFU 服务和特征已就绪，连接后等待 ${Math.round(nowMs() - connected)} ms`);
          return chars;
        } catch (err) {
          // The picker has already returned. Missing services must not look like a cancelled picker.
          lastErr = err?.name === 'NotFoundError' ? new Error(`${role}未找到 DFU 服务或特征`) : err;
          safeDisconnect();
          if (attempt < maxAttempts) {
            const retryDelay = 1000 + (attempt - 1) * 1000;
            this.log(`${role}连接或服务发现失败（第 ${attempt}/${maxAttempts} 次，耗时 ${Math.round(nowMs() - started)} ms），${retryDelay} ms 后重试，${getErrorMessage(lastErr)}`);
            await this.delayPromise(retryDelay);
            continue;
          }
        }
      }
      throw lastErr || new Error('Unable to find DFU service');
    }

    handleNotification = (event) => {
      const view = event.target.value;
      if (view.byteLength < 2) return;
      const response = view.getUint8(0);
      if (response !== OP.RESPONSE && response !== OP.BUTTON_RESPONSE) return;
      const operation = view.getUint8(1);

      // CRC_GET notifications are PRNs. Object verification uses SELECT, whose
      // distinct opcode cannot be confused with a delayed packet notification.
      if (response === OP.RESPONSE && operation === OP.CALCULATE_CHECKSUM[0]) {
        // Only one window is in flight. A notification may precede the write promise.
        if (this.prnResolver) this.prnResolver.resolve(view);
        else if (this.prn > 0) this.earlyPrn = view;
        return;
      }

      if (view.byteLength < 3) return;
      const target = this.notifyFns[operation];
      if (!target || (target.response != null && target.response !== response)) return;
      const result = view.getUint8(2);
      if (result === 0x01) {
        target.resolve(new DataView(view.buffer, view.byteOffset + 3, Math.max(0, view.byteLength - 3)));
      } else {
        const extended = result === 0x0B && view.byteLength > 3 ? view.getUint8(3) : null;
        const err = response === OP.BUTTON_RESPONSE
          ? `Buttonless DFU 响应 0x${result.toString(16)}`
          : extended === 0x05
            ? '固件包的 DFU 应用版本低于设备 Bootloader 记录的版本，请更换升级包'
            : `Error: ${extended != null ? EXTENDED_ERROR_MSG[extended] || 'Unknown extended error'
              : RESPONSE_MSG[result] || 'Unknown response error'}`;
        this.log(`notify: ${err}`);
        const error = new Error(err);
        error.dfuResult = result;
        target.reject(error);
      }
      delete this.notifyFns[operation];
    };

    bindDisconnectHandler(device) {
      if (!device) return;
      this.prnResolver?.reject(new Error('DFU connection changed'));
      this.earlyPrn = null;
      if (this.disconnectDevice && this.disconnectHandler) {
        try {
          this.disconnectDevice.removeEventListener('gattserverdisconnected', this.disconnectHandler);
        } catch (_) { }
      }
      this.connectionGeneration++;
      const handler = () => {
        if (this.disconnectHandler !== handler) return;
        this.connectionGeneration++;
        this.prnResolver?.reject(new Error('Device disconnected'));
        this.earlyPrn = null;
        const pending = this.notifyFns;
        this.notifyFns = {};
        for (const key of Object.keys(pending)) {
          const target = pending[key];
          if (!target || typeof target.reject !== 'function') continue;
          try {
            target.reject(new Error('Device disconnected'));
          } catch (_) { }
        }
        this.controlChar = null;
        this.packetChar = null;
        this.packetSize = COMPAT_PACKET_SIZE;
        this.forceWriteWithResponse = false;
        this.connectedDevice = null;
        this.connectedControlChar?.removeEventListener('characteristicvaluechanged', this.handleNotification);
        this.connectedButtonChar?.removeEventListener('characteristicvaluechanged', this.handleNotification);
        this.connectedControlChar = null;
        this.connectedButtonChar = null;
        device.removeEventListener('gattserverdisconnected', handler);
        this.disconnectDevice = null;
        this.disconnectHandler = null;
      };
      this.disconnectHandler = handler;
      this.disconnectDevice = device;
      device.addEventListener('gattserverdisconnected', handler);
      this.connectedDevice = device;
    }

    bindNotificationHandler(characteristic, kind) {
      if (!characteristic) return;
      if (kind === 'control') {
        if (this.connectedControlChar && this.connectedControlChar !== characteristic) {
          try {
            this.connectedControlChar.removeEventListener('characteristicvaluechanged', this.handleNotification);
          } catch (_) { }
        }
        try {
          characteristic.removeEventListener('characteristicvaluechanged', this.handleNotification);
        } catch (_) { }
        characteristic.addEventListener('characteristicvaluechanged', this.handleNotification);
        this.connectedControlChar = characteristic;
        return;
      }
      if (kind === 'button') {
        if (this.connectedButtonChar && this.connectedButtonChar !== characteristic) {
          try {
            this.connectedButtonChar.removeEventListener('characteristicvaluechanged', this.handleNotification);
          } catch (_) { }
        }
        try {
          characteristic.removeEventListener('characteristicvaluechanged', this.handleNotification);
        } catch (_) { }
        characteristic.addEventListener('characteristicvaluechanged', this.handleNotification);
        this.connectedButtonChar = characteristic;
      }
    }

    async connect(device) {
      const chars = await this.gattConnect(device);
      this.bindDisconnectHandler(device);
      this.log(`found ${chars.length} characteristic(s)`);
      this.packetChar = chars.find(c => c.uuid === PACKET_UUID);
      if (!this.packetChar) throw new Error('所选设备缺少 Nordic DFU 数据特征，请确认设备已进入升级模式');
      this.log('found packet characteristic');
      this.controlChar = chars.find(c => c.uuid === CONTROL_UUID);
      if (!this.controlChar) throw new Error('所选设备缺少 Nordic DFU 控制特征，请确认设备已进入升级模式');
      this.log('found control characteristic');
      if (!this.controlChar.properties.notify && !this.controlChar.properties.indicate) {
        throw new Error('Control characteristic does not allow notifications');
      }
      const generation = this.connectionGeneration;
      await withTimeout(this.controlChar.startNotifications(), CHARS_TIMEOUT_MS, '开启 DFU 控制通知超时', device);
      this.assertConnection(generation);
      this.bindNotificationHandler(this.controlChar, 'control');
      this.log('enabled control notifications');
      await this.configureTransport();
      return device;
    }

    async setPrn(value) {
      const prnView = new DataView(new ArrayBuffer(2));
      prnView.setUint16(0, value, LITTLE_ENDIAN);
      await this.sendControl(OP.SET_PRN, prnView.buffer);
      this.prn = value;
      this.earlyPrn = null;
      this.goodReceipts = 0;
      this.log(`已设置 PRN=${value}，分片间隔 ${this.packetDelay} ms`);
    }

    async configureTransport() {
      // Reconnecting at full speed can repeat the failure that interrupted the last page.
      this.packetDelay = Math.max(this.initialPacketDelay, this.packetDelay);
      await this.setPrn(this.prn);
      this.packetSize = COMPAT_PACKET_SIZE;
      this.log(`初始化分片 ${COMPAT_PACKET_SIZE} B，固件分片 ${this.preferredPacketSize} B`);
    }

    sendOperation(characteristic, operation, buffer, response = OP.RESPONSE) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let timeoutId = null;
        let pending;
        const generation = this.connectionGeneration;
        const device = this.connectedDevice;
        const sameConnection = () => this.connectionGeneration === generation &&
          this.connectedDevice === device && (!device || device.gatt.connected);
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          if (timeoutId) clearTimeout(timeoutId);
          if (this.notifyFns[operation[0]] === pending) delete this.notifyFns[operation[0]];
          fn(value);
        };
        const payload = new Uint8Array(operation.length + (buffer ? buffer.byteLength : 0));
        payload.set(operation);
        if (buffer) payload.set(new Uint8Array(buffer), operation.length);
        pending = {
          response,
          resolve: value => finish(resolve, value),
          reject: err => finish(reject, err)
        };
        this.notifyFns[operation[0]] = pending;
        timeoutId = setTimeout(() => {
          finish(reject, new Error(`DFU response timeout (${DFU_RESPONSE_TIMEOUT_MS}ms)`));
        }, DFU_RESPONSE_TIMEOUT_MS);
        const write = () => typeof characteristic.writeValueWithResponse === 'function'
          ? characteristic.writeValueWithResponse(payload)
          : characteristic.writeValue(payload);
        write().catch(async (e) => {
          if (settled) return;
          this.log(String(e));
          try {
            if (!sameConnection()) throw new Error('DFU connection changed');
            await this.delayPromise(500);
            if (settled) return;
            if (!sameConnection()) throw new Error('DFU connection changed');
            await write();
          } catch (retryErr) {
            finish(reject, retryErr);
          }
        });
      });
    }

    async sendControl(operation, buffer) {
      if (!this.controlChar) throw new Error('Device disconnected');
      const resp = await this.sendOperation(this.controlChar, operation, buffer);
      if (this.delay > 0) await this.delayPromise(this.delay);
      return resp;
    }

    checkCrc(buffer, length, crcValue) {
      if (!this.crc32) return true;
      return this.crc32(new Uint8Array(buffer, 0, length)) === crcValue;
    }

    slowDown() {
      this.goodReceipts = 0;
      if (this.adaptive) this.packetDelay = Math.min(15, Math.max(10, this.packetDelay + 4));
    }

    useCompatiblePackets() {
      this.packetSize = COMPAT_PACKET_SIZE;
      this.preferredPacketSize = COMPAT_PACKET_SIZE;
      this.log(`回退到 ${COMPAT_PACKET_SIZE} B 兼容分片`);
    }

    assertConnection(generation) {
      if (generation !== this.connectionGeneration || (this.connectedDevice && !this.connectedDevice.gatt.connected)) {
        throw new Error('Device disconnected');
      }
    }

    async writePacket(packet) {
      let attempts = 0;
      const maxAttempts = 3;
      const generation = this.connectionGeneration;
      const device = this.connectedDevice;

      while (attempts < maxAttempts) {
        this.assertConnection(generation);
        if (!this.packetChar) throw new Error('Device disconnected');
        const canWriteWithoutResponse = !this.forceWriteWithResponse &&
          this.packetChar.properties.writeWithoutResponse &&
          typeof this.packetChar.writeValueWithoutResponse === 'function';

        try {
          let write;
          if (canWriteWithoutResponse) {
            write = this.packetChar.writeValueWithoutResponse(packet);
          } else if (this.packetChar.properties.write && typeof this.packetChar.writeValueWithResponse === 'function') {
            write = this.packetChar.writeValueWithResponse(packet);
          } else {
            write = this.packetChar.writeValue(packet);
          }
          await withTimeout(write, PACKET_WRITE_TIMEOUT_MS, 'DFU 分片写入超时，请重新操作升级', device);
          this.assertConnection(generation);
          return;
        } catch (err) {
          this.assertConnection(generation);
          attempts++;
          const msg = getErrorMessage(err);

          if (msg.includes('already in progress') && attempts < maxAttempts) {
            this.slowDown();
            this.writeRetries++;
            this.log(`GATT 操作进行中，等待 50ms 并重试（第 ${attempts}/${maxAttempts} 次）...`);
            await this.delayPromise(50);
            continue;
          }

          if (canWriteWithoutResponse && this.packetSize === COMPAT_PACKET_SIZE) {
            const canFallbackToWriteWithResponse = this.packetChar.properties.write &&
              (typeof this.packetChar.writeValueWithResponse === 'function' || typeof this.packetChar.writeValue === 'function') &&
              /NotSupportedError|GATT operation failed|unknown reason/i.test(msg);
            if (canFallbackToWriteWithResponse) {
              this.forceWriteWithResponse = true;
              this.slowDown();
              this.writeRetries++;
              this.packetDelay = Math.max(this.packetDelay, 12);
              this.log(`writeWithoutResponse 不稳定，切换到 writeValue 模式: ${msg}`);
              attempts = Math.max(0, attempts - 1);
              continue;
            }
          }
          throw err;
        }
      }
    }

    waitForPrn() {
      if (this.earlyPrn) {
        const receipt = this.earlyPrn;
        this.earlyPrn = null;
        return Promise.resolve(receipt);
      }
      return new Promise((resolve, reject) => {
        const finish = (fn, value) => {
          clearTimeout(timer);
          this.prnResolver = null;
          fn(value);
        };
        const timer = setTimeout(() => finish(reject, new Error(`PRN 超时 (${PRN_TIMEOUT_MS} ms)`)), PRN_TIMEOUT_MS);
        this.prnResolver = {
          resolve: value => finish(resolve, value),
          reject: error => finish(reject, error)
        };
      });
    }

    async selectObject(type) {
      const response = await this.sendControl(type);
      if (response.byteLength < 12) throw new Error('DFU SELECT 响应长度无效');
      return {
        maxSize: response.getUint32(0, LITTLE_ENDIAN),
        offset: response.getUint32(4, LITTLE_ENDIAN),
        crc: response.getInt32(8, LITTLE_ENDIAN)
      };
    }

    async verifyReceipt(transfer, expectedOffset, expectedCrc) {
      const started = nowMs();
      try {
        const view = await this.waitForPrn();
        if (view.byteLength < 3) throw new Error('PRN 响应不完整');
        const result = view.getUint8(2);
        if (result !== 0x01) {
          const reason = result === 0x0B && view.byteLength > 3
            ? EXTENDED_ERROR_MSG[view.getUint8(3)] : RESPONSE_MSG[result];
          throw new Error(`PRN 错误 0x${result.toString(16)} ${reason || ''}`);
        }
        if (view.byteLength !== 11) throw new Error(`PRN 长度异常 (${view.byteLength} B)`);
        const offset = view.getUint32(3, LITTLE_ENDIAN);
        const crc = view.getInt32(7, LITTLE_ENDIAN);
        if (offset !== expectedOffset || (this.crc32 && crc !== expectedCrc)) {
          throw new Error(`PRN 校验异常，收到 offset=${offset}, CRC=0x${(crc >>> 0).toString(16)}`);
        }
      } catch (error) {
        this.assertConnection(transfer.generation);
        this.slowDown();
        transfer.prnFailures++;
        transfer.consecutiveFailures++;
        this.log(`${getErrorMessage(error)}，查询设备进度（预期 ${expectedOffset} B）`);
        // SELECT has a distinct opcode, so a late PRN cannot satisfy this query.
        const selected = await this.selectObject(transfer.selectType);
        this.assertConnection(transfer.generation);
        if (this.prn > COMPAT_PRN) await this.setPrn(COMPAT_PRN);
        if (selected.offset !== expectedOffset || (this.crc32 && selected.crc !== expectedCrc)) return false;
        if (transfer.consecutiveFailures >= MAX_CONSECUTIVE_PRN_FAILURES) {
          throw new Error('PRN 连续异常，请重新操作升级');
        }
        this.log(`设备已确认 ${expectedOffset} B，分片间隔调整为 ${this.packetDelay} ms`);
        return true;
      }

      transfer.consecutiveFailures = 0;
      const waitMs = nowMs() - started;
      const stats = transfer.pagePrn;
      stats.count++;
      stats.waitMs += waitMs;
      stats.maxMs = Math.max(stats.maxMs, waitMs);
      if (waitMs >= SLOW_PRN_MS) stats.slow++;
      if (this.adaptive && ++this.goodReceipts >= 4) {
        this.goodReceipts = 0;
        const minimum = this.prn <= COMPAT_PRN || this.forceWriteWithResponse ? 10 : 4;
        this.packetDelay = Math.max(minimum, this.packetDelay - 2);
      }
      return true;
    }

    async transferData(transfer, start, end, prefixCrc) {
      const { buffer, generation } = transfer;
      let cursor = start;
      let checked = start;
      let crc = prefixCrc;
      let packets = 0;
      while (cursor < end) {
        this.assertConnection(generation);
        const next = Math.min(cursor + this.packetSize, end);
        const needReceipt = this.prn > 0 && packets + 1 === this.prn;
        if (needReceipt) this.earlyPrn = null;
        try {
          await this.writePacket(buffer.slice(cursor, next));
        } catch (err) {
          this.assertConnection(generation);
          // A timed-out write can still reach the device. Reconnect and SELECT
          // before retrying, so it cannot land in a newly created object.
          if (err instanceof DfuTimeoutError || this.packetSize <= COMPAT_PACKET_SIZE) throw err;
          this.log(`${this.packetSize} B 分片写入失败，${getErrorMessage(err)}`);
          return false;
        }
        if (this.packetDelay > 0) await this.delayPromise(this.packetDelay);
        this.assertConnection(generation);
        cursor = next;
        packets++;
        if (transfer.probeSize) {
          // A successful browser write can still have been truncated by the link.
          // SELECT does not reset the peripheral's packet receipt counter.
          await this.delayPromise(100);
          this.assertConnection(generation);
          const probe = await this.selectObject(transfer.selectType);
          if (probe.offset !== cursor || !this.checkCrc(buffer, cursor, probe.crc)) {
            this.log(`首包校验失败，预期 ${cursor} B，收到 ${probe.offset} B，CRC=0x${(probe.crc >>> 0).toString(16)}`);
            return false;
          }
          transfer.probeSize = false;
          this.log(`设备已确认首个 ${cursor - start} B 固件分片`);
        }
        if (needReceipt) {
          // The device reports CRC over the whole image prefix, including prior pages.
          if (this.crc32) crc = this.crc32(new Uint8Array(buffer, checked, cursor - checked), crc);
          if (!await this.verifyReceipt(transfer, cursor, crc)) return false;
          checked = cursor;
          packets = 0;
        }
        if (cursor < end) this.progress(transfer, cursor);
      }
      return true;
    }

    async transferObject(transfer, start, end) {
      const { buffer, createType, selectType, generation } = transfer;
      const size = new DataView(new ArrayBuffer(4));
      size.setUint32(0, end - start, LITTLE_ENDIAN);
      const started = nowMs();
      const stats = { count: 0, waitMs: 0, maxMs: 0, slow: 0 };
      transfer.pagePrn = stats;
      for (let attempt = 0; attempt <= MAX_OBJECT_RETRIES; attempt++) {
        this.assertConnection(generation);
        if (attempt > 0) {
          // A refused or truncated probe says nothing about the 20-byte link's pacing.
          if (!transfer.probeSize) {
            this.slowDown();
            if (this.prn > COMPAT_PRN) await this.setPrn(COMPAT_PRN);
          }
          if (this.packetSize > COMPAT_PACKET_SIZE) this.useCompatiblePackets();
          transfer.probeSize = false;
          transfer.retries++;
          this.log(`从 ${start} B 重试当前对象（${attempt}/${MAX_OBJECT_RETRIES}），PRN=${this.prn}，间隔 ${this.packetDelay} ms`);
          this.progress(transfer, start, true);
        }
        await this.sendControl(createType, size.buffer);
        // CREATE rolls back to the last EXECUTE. Verify that prefix on every attempt.
        const prefix = await this.selectObject(selectType);
        if (prefix.offset !== start || !this.checkCrc(buffer, start, prefix.crc)) {
          throw new Error('DFU 已提交数据与固件不一致，请重新选择原升级包');
        }
        const received = await this.transferData(transfer, start, end, prefix.crc);
        await this.delayPromise(100);
        this.assertConnection(generation);
        if (!received) continue;
        const selected = await this.selectObject(selectType);
        if (selected.offset !== end || !this.checkCrc(buffer, end, selected.crc)) {
          this.log(`对象校验失败，预期 ${end} B，收到 ${selected.offset} B，CRC=0x${(selected.crc >>> 0).toString(16)}`);
          continue;
        }

        // An ambiguous EXECUTE must go through the normal resume path, never CREATE again here.
        this.assertConnection(generation);
        await this.sendControl(OP.EXECUTE);
        await this.delayPromise(Math.max(this.delay, DFU_OBJECT_EXECUTE_SETTLE_MS));
        this.progress(transfer, end, true);
        const rate = speedKiB(end - start, nowMs() - started);
        transfer.receipts += stats.count;
        transfer.waitMs += stats.waitMs;
        const wait = stats.count ? `，PRN ${stats.count} 次，平均等待 ${(stats.waitMs / stats.count).toFixed(1)} ms` +
          `，最长 ${stats.maxMs.toFixed(1)} ms，≥${SLOW_PRN_MS} ms 共 ${stats.slow} 次` : '';
        this.log(`written ${end} bytes，${rate.toFixed(2)} KiB/s，间隔 ${this.packetDelay} ms${wait}`);
        return;
      }
      throw new Error(`DFU object CRC校验失败，已重试 ${MAX_OBJECT_RETRIES} 次`);
    }

    async transfer(buffer, objectName, selectType, createType) {
      const generation = this.connectionGeneration;
      const started = nowMs();
      const { maxSize, offset, crc } = await this.selectObject(selectType);
      this.assertConnection(generation);
      const isCommand = selectType === OP.SELECT_COMMAND;
      if (!maxSize || !buffer.byteLength || (isCommand && buffer.byteLength > maxSize)) {
        throw new Error('DFU object size 无效');
      }
      if (!isCommand && offset > buffer.byteLength) {
        throw new Error('DFU offset 超出固件长度');
      }
      const prefixMatches = offset <= buffer.byteLength && this.checkCrc(buffer, offset, crc);
      let restartOffset = isCommand ? 0 : offset;
      if (offset > 0 && prefixMatches &&
          (offset === buffer.byteLength || (!isCommand && offset % maxSize === 0))) {
        // SELECT reports received bytes, including a full object that was never
        // executed. EXECUTE is also safe when that object was already committed.
        this.log(`${objectName}: committing ${offset} received bytes`);
        try {
          await this.sendControl(OP.EXECUTE);
        } catch (err) {
          // At a non-final boundary the next object may have been CREATEd but
          // received no bytes. The SDK rejects EXECUTE with 0x08 in that case;
          // recreating it below is safe after checking the committed prefix.
          if (isCommand || offset === buffer.byteLength || err.dfuResult !== 0x08) throw err;
        }
        await this.delayPromise(Math.max(this.delay, DFU_OBJECT_EXECUTE_SETTLE_MS));
        if (offset === buffer.byteLength) return;
      } else if (!isCommand && offset > 0 && offset % maxSize === 0) {
        // A corrupt, fully received object still belongs to the preceding page.
        // CREATE + SELECT below confirms that its committed prefix is intact.
        restartOffset -= maxSize;
      }
      const firstPage = restartOffset - (restartOffset % maxSize);
      if (!isCommand && this.preferredPacketSize > COMPAT_PACKET_SIZE) {
        this.packetSize = this.preferredPacketSize;
      }
      const transfer = {
        buffer, objectName, selectType, createType, generation,
        probeSize: !isCommand && this.packetSize > COMPAT_PACKET_SIZE && buffer.byteLength - firstPage > COMPAT_PACKET_SIZE,
        receipts: 0, waitMs: 0, retries: 0, prnFailures: 0, consecutiveFailures: 0,
        sampleOffset: firstPage, sampleTime: nowMs(), speed: 0
      };
      this.writeRetries = 0;
      this.progress(transfer, firstPage, true);
      for (let start = firstPage; start < buffer.byteLength; start += maxSize) {
        await this.transferObject(transfer, start, Math.min(start + maxSize, buffer.byteLength));
      }
      const elapsed = nowMs() - started;
      const bytes = buffer.byteLength - firstPage;
      const rate = speedKiB(bytes, elapsed);
      const receipts = transfer.receipts ? `，有效 PRN ${transfer.receipts} 次，累计等待 ${(transfer.waitMs / 1000).toFixed(2)} s` : '';
      this.log(`${objectName} transfer complete，${bytes} B，耗时 ${(elapsed / 1000).toFixed(2)} s，` +
        `平均 ${rate.toFixed(2)} KiB/s${receipts}，PRN 异常 ${transfer.prnFailures} 次，分片重试 ${this.writeRetries} 次，对象重试 ${transfer.retries} 次`);
    }

    requestDevice(filters) {
      return this.bluetooth.requestDevice({
        filters,
        optionalServices: [DFU_SERVICE_UUID, EPD_APP_SERVICE_UUID]
      });
    }

    async switchToDfuMode(device, useTemporaryName, confirmTarget) {
      let switching = false;
      try {
        const chars = await this.gattConnect(device, { application: true });
        this.bindDisconnectHandler(device);
        const generation = this.connectionGeneration;
        const application = await readApplicationIdentity(device.gatt).catch(error => {
          throw new Error(`无法读取设备型号：${getErrorMessage(error)}`);
        });
        const buttonChar = chars.find(c => c.uuid === BUTTON_UUID);
        if (!buttonChar || (!buttonChar.properties.notify && !buttonChar.properties.indicate)) {
          throw new Error('该设备缺少 Buttonless DFU 服务。设备已在升级模式时，请使用恢复入口');
        }
        if (!await confirmTarget(device, application)) return null;
        this.assertConnection(generation);
        setDfuStatus(`正在将 ${device.name || '墨水屏'} 切换到升级模式…`);
        this.bindNotificationHandler(buttonChar, 'button');
        await withTimeout(buttonChar.startNotifications(), CHARS_TIMEOUT_MS, '开启升级切换通知超时', device);
        this.assertConnection(generation);

        let name = '';
        let nameConfirmed = false;
        if (useTemporaryName) {
          name = pendingNames.get(device.id);
          if (!name) {
            const bytes = crypto.getRandomValues(new Uint8Array(4));
            const suffix = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
            name = `EPD-DFU-${suffix}`;
            pendingNames.set(device.id, name);
          }
          const nameBytes = new TextEncoder().encode(name);
          try {
            await this.sendOperation(buttonChar, [OP.BUTTON_SET_NAME, nameBytes.length], nameBytes.buffer, OP.BUTTON_RESPONSE);
            nameConfirmed = true;
            this.log(`设备已确认临时升级名称 ${name}`);
          } catch (error) {
            if (error.dfuResult === 0x06) {
              throw new Error('设备仍在保存升级名称，请稍后从第 2 步重新选择设备。');
            }
            if (error.dfuResult == null) {
              throw new Error(`临时名称未确认：${getErrorMessage(error)}。若旧设备反复断开，可改用兼容切换。`);
            }
            // A previous attempt may already have set this name.
            this.log(`设备未确认临时名称，可手动查找 DfuTarg（${getErrorMessage(error)}）`);
          }
        }

        let switchConfirmed = true;
        try {
          await this.sendOperation(buttonChar, OP.BUTTON_COMMAND, null, OP.BUTTON_RESPONSE);
        } catch (error) {
          if (error.dfuResult === 0x06) {
            throw new Error('设备正忙，请稍后从第 2 步重新选择设备。');
          }
          if (!nameConfirmed || device.gatt.connected || error.dfuResult != null) throw error;
          switchConfirmed = false;
        }
        pendingNames.delete(device.id);
        switching = true;
        return { name, nameConfirmed, switchConfirmed };
      } finally {
        if (!switching) this.releaseConnection();
      }
    }

    releaseConnection() {
      const device = this.disconnectDevice;
      // Invalidate outstanding writes even if the platform delays its event.
      this.disconnectHandler?.();
      if (device?.gatt.connected) device.gatt.disconnect();
    }

    async update(device, initData, firmwareData, beforeWrite) {
      this.releaseConnection();
      let writingFirmware = false;
      try {
        await this.connect(device);
        beforeWrite?.();
        this.log('transferring init');
        await this.transfer(initData, 'init', OP.SELECT_COMMAND, OP.CREATE_COMMAND);
        this.log('transferring firmware');
        writingFirmware = true;
        await this.transfer(firmwareData, 'firmware', OP.SELECT_DATA, OP.CREATE_DATA);
      } catch (error) {
        // A failed large write can tear down the link before in-place recovery.
        if (writingFirmware && this.preferredPacketSize > COMPAT_PACKET_SIZE) this.useCompatiblePackets();
        this.releaseConnection();
        throw error;
      }
    }
  }

  async function loadPackageFromFile(file) {
    // Keep the selected package fixed between the two Bluetooth pickers.
    if (dfuBusy || pendingManualSession) return;
    const generation = ++packageLoadGeneration;
    transferConfirmed = false;
    dfuError = '';
    dfuPackage = null;
    packageReady = false;
    verificationDevice = null;
    expectedApplication = null;
    notifyDfuPageStateChange();
    setDfuProgress(null);
    setDfuPrecheck('');
    setDfuRetryInfo('');
    if (!file) {
      setDfuStatus('未选择 DFU 固件包');
      return;
    }
    setDfuStatus('正在解析固件包...');
    try {
      const pkg = new LocalDfuPackage(file);
      await pkg.load();
      if (generation !== packageLoadGeneration) return;
      const appImage = pkg.getAppImage();
      const baseImage = pkg.getBaseImage();
      if (!appImage && !baseImage) throw new Error('固件包中未找到可升级镜像');
      pkg.application = appImage ? readPackageProfile(appImage) : null;
      pkg.profile = pkg.application?.profile || null;
      if (appImage && appImage.imageData.byteLength <= APP_FLASH_SIZE_BYTES) {
        await checkApplicationImage(appImage);
        if (generation !== packageLoadGeneration) return;
      }
      const revision = pkg.application?.revision;
      const precheck = updateVersionPrecheck(baseImage, appImage,
        revision == null ? pkg.profile : `${pkg.profile} | 固件修订号: r${revision}`);
      dfuPackage = pkg;
      packageReady = !precheck.sizeError;
      notifyDfuPageStateChange();
      if (!packageReady) {
        setDfuStatus(`${file.name} 的应用镜像超过设备容量。`, true);
        return;
      }
      setDfuStatus(`固件包已就绪：${file.name}`);
      emitLog(`固件包已加载: ${file.name}`);
    } catch (err) {
      if (generation !== packageLoadGeneration) return;
      const errMsg = getErrorMessage(err);
      setDfuStatus(`固件包加载失败: ${errMsg}`, true);
      emitLog(`固件包加载失败: ${errMsg}`);
    }
  }

  function newDfuSession() {
    const dfu = new LocalSecureDfu(makeCrc32(), navigator.bluetooth, 0, getDfuOptions());
    dfu.addEventListener('log', event => emitLog(event.message));
    dfu.addEventListener('progress', setDfuProgress);
    return {
      dfu,
      appDevice: null,
      matchedApplication: false,
      expectedName: '',
      nameConfirmed: false,
      device: null,
    };
  }

  function setBusy(busy) {
    dfuBusy = busy;
    notifyDfuPageStateChange();
  }

  function canStartDfu() {
    if (dfuBusy || pendingManualSession || !packageReady) return false;
    if (!navigator.bluetooth?.requestDevice) {
      setDfuStatus('请在支持 Web Bluetooth 的浏览器中，通过 HTTPS 或 localhost 打开本页', true);
      return false;
    }
    return true;
  }

  async function switchApplicationDevice(useTemporaryName) {
    if (!canStartDfu()) return;
    const session = newDfuSession();
    const filters = appHandoff?.deviceName ? [{ name: appHandoff.deviceName }] : DFU_APP_FILTERS;
    setDfuStatus('请在蓝牙列表中选择要升级的墨水屏');
    setDfuRetryInfo('');
    setBusy(true);
    try {
      const device = await session.dfu.requestDevice(filters);
      if (appHandoff?.deviceId && device.id !== appHandoff.deviceId) {
        throw new Error('所选设备与主界面记录的设备不同，请重新选择原设备');
      }
      session.appDevice = device;
      session.originalName = device.name;
      setDfuStatus(`正在连接 ${device.name || '墨水屏'} 并读取设备信息…`);
      const result = await session.dfu.switchToDfuMode(device, useTemporaryName, confirmApplicationTarget);
      if (!result) {
        setDfuStatus('已取消升级，设备未切换到升级模式');
        return;
      }
      session.expectedName = result.name;
      session.nameConfirmed = result.nameConfirmed;
      setPendingManualSession(session);
      setDfuStatus(result.switchConfirmed
        ? '切换指令已确认。请在第 3 步选择升级设备'
        : '设备已断开。请在第 3 步查找临时名称，确认是否已进入升级模式');
      setDfuRetryInfo(result.nameConfirmed
        ? '列表可能需要几秒显示重启后的设备，请选择页面显示的临时名称。'
        : '设备未确认临时名称，请在第 3 步查找 DfuTarg。');
    } catch (error) {
      if (!session.appDevice && isPickerCancelled(error)) {
        setDfuStatus('已取消选择应用设备，可以重新选择');
      } else {
        setDfuStatus(`切换失败：${getErrorMessage(error)}`, true);
        emitLog(getErrorMessage(error));
      }
    } finally {
      setBusy(false);
      if (pendingManualSession === session) document.getElementById('dfuStartButton').focus?.();
    }
  }

  async function selectBootloader(session, useFallback) {
    const expected = session.expectedName;
    let filters;
    if (session.nameConfirmed) {
      filters = [{ name: expected }];
    } else {
      filters = [{ name: 'DfuTarg' }];
      if (expected) filters.push({ name: expected });
      if (useFallback && !session.appDevice) {
        filters.push({ namePrefix: 'EPD-DFU-' }, { services: [DFU_SERVICE_UUID] });
      }
    }
    const device = await session.dfu.requestDevice(filters);
    if (expected && device.name === expected) return { device, matchedApplication: true };
    if (session.nameConfirmed) throw new Error(`请选择本次升级的 ${expected}`);
    if (session.appDevice && device.name !== 'DfuTarg') throw new Error('请选择本次设备广播的 DfuTarg');
    const name = device.name || '未命名设备';
    const packageProfile = dfuPackage.profile || '基础固件包（没有应用型号）';
    const message = `已选择 ${name}，固件包适用 ${packageProfile}。网页无法读取此升级设备的型号或确认它与原设备相同。请确认附近只有目标设备处于升级模式，并核对实物型号。\n\n升级模式下无法读取电压，请手动检查电池电量，确保升级期间供电稳定。\n现在写入固件吗？`;
    return window.confirm(message) ? { device, matchedApplication: false } : null;
  }

  async function performDfuTransfer(session, device, onWriteReady) {
    const { dfu } = session;
    const images = [dfuPackage.getBaseImage(), dfuPackage.getAppImage()].filter(Boolean);
    for (const [index, image] of images.entries()) {
      setDfuStatus(`正在写入固件 ${index + 1}/${images.length}（${image.imageFile}）…`);
      await dfu.update(device, image.initData, image.imageData, () => {
        // Only lock the session once its Control Point and Packet are present
        // and the link is ready to start writing this image.
        session.device = device;
        onWriteReady();
        notifyDfuPageStateChange();
      });
      if (index + 1 < images.length) {
        setDfuStatus('当前镜像已确认，正在等待同一台设备重启…');
        await dfu.delayPromise(2200);
      }
    }

    transferConfirmed = true;
    verificationDevice = session.matchedApplication ? session.appDevice : null;
    expectedApplication = verificationDevice ? dfuPackage.application : null;
    dfuPackage = null;
    packageReady = false;
    const input = document.getElementById('dfuPackageFile');
    if (input) input.value = '';
    setPendingManualSession(null);
    setDfuProgress(null);
    setDfuRetryInfo('');
    setDfuStatus(verificationDevice
      ? 'Bootloader 已确认全部固件。设备重启后，可在第 4 步确认应用已恢复。'
      : '所选 Bootloader 已确认全部固件。请在主界面连接实际升级的设备，核对其应用版本。');
    emitLog('Bootloader 已确认全部固件写入');
  }

  async function continueDfu(useFallback = false) {
    if (dfuBusy || (!pendingManualSession && (!useFallback || !canStartDfu()))) return;
    const session = pendingManualSession || newDfuSession();
    let started = false, selected = false;
    setDfuRetryInfo('');
    setBusy(true);
    try {
      const selection = await selectBootloader(session, useFallback);
      if (!selection) {
        setDfuStatus('已取消设备确认，可以重新选择');
        return;
      }
      selected = true;
      session.matchedApplication = selection.matchedApplication;
      setPendingManualSession(session);
      await performDfuTransfer(session, selection.device, () => { started = true; });
    } catch (error) {
      if (!selected && isPickerCancelled(error)) {
        setDfuStatus('未选中升级设备，可再次打开蓝牙列表');
        setDfuRetryInfo('请保持墨水屏供电并靠近电脑或手机。若它已恢复正常广播，请点「重新选择」并从第 2 步开始。');
      } else {
        const message = getErrorMessage(error);
        setDfuStatus(`升级未完成：${message}`, true);
        emitLog(message);
        if (started || !session.appDevice) {
          setPendingManualSession(null);
          setDfuProgress(null);
          setDfuRetryInfo('保持供电，重新操作升级。看到普通设备名请从第 2 步开始；看到 DfuTarg 或 EPD-DFU-… 请在第 3 步直接选择升级设备，使用同一个 ZIP。');
          const recovery = document.getElementById('dfuRecovery');
          if (recovery) recovery.open = true;
        }
      }
    } finally {
      setBusy(false);
      if (!pendingManualSession && verificationDevice) document.getElementById('dfuVerifyButton').focus?.();
      if (started) {
        const verifiedName = transferConfirmed && session.matchedApplication ? session.originalName : null;
        window.SiteStats?.transfer(verifiedName, transferConfirmed);
      }
    }
  }

  async function verifyApplication() {
    const device = verificationDevice;
    if (dfuBusy || !device) return;
    setBusy(true);
    setDfuStatus('正在重连原来的墨水屏，读取应用版本…');
    try {
      const server = await withTimeout(device.gatt.connect(), CONNECT_TIMEOUT_MS, '设备仍在重启或暂时无法连接');
      const { identity } = await readApplicationIdentity(server);
      window.SiteStats?.identity(device.name, identity);
      if (expectedApplication && (applicationProfile(identity) !== expectedApplication.profile ||
          identity.getUint8(0) !== expectedApplication.protocol)) {
        throw new Error('重连后的型号或协议版本与固件包不一致，请核对设备和升级包');
      }
      const revision = firmwareRevision(identity);
      if (expectedApplication?.revision != null && revision !== expectedApplication.revision)
        throw new Error(`预期固件 r${expectedApplication.revision}，设备${revision == null ? '未上报修订号' : '仍运行 r' + revision}`);
      setDfuStatus(`升级完成，已确认 ${device.name || '原设备'} 恢复运行。应用协议版本 ${formatVersionValue(identity.getUint8(0))}。${revision == null ? '' : '固件修订号 r' + revision}`);
      emitLog('升级后已读取原设备的应用协议版本');
      verificationDevice = null;
      expectedApplication = null;
    } catch (error) {
      setDfuStatus(`固件写入已确认，应用暂未验证：${getErrorMessage(error)}。可稍后重试。`, true);
    } finally {
      try { device.gatt.disconnect(); } finally { setBusy(false); }
    }
  }

  async function runDfuSelfCheck() {
    const checks = [];
    const secureContextOk = !!window.isSecureContext ||
      window.location.protocol === 'https:' ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1';
    checks.push({
      name: '安全上下文(HTTPS/localhost)',
      ok: secureContextOk,
      detail: `${window.location.protocol}//${window.location.host}`
    });

    const webBluetoothOk = !!navigator.bluetooth;
    checks.push({
      name: 'Web Bluetooth API',
      ok: webBluetoothOk,
      detail: webBluetoothOk ? 'navigator.bluetooth 可用' : 'navigator.bluetooth 不可用'
    });

    const decompressOk = typeof DecompressionStream !== 'undefined';
    checks.push({
      name: '离线ZIP解压(DecompressionStream)',
      ok: decompressOk,
      detail: decompressOk ? '支持' : '不支持'
    });

    const requestDeviceOk = !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
    checks.push({
      name: 'requestDevice 接口',
      ok: requestDeviceOk,
      detail: requestDeviceOk ? '可用' : '不可用'
    });

    if (navigator.bluetooth && typeof navigator.bluetooth.getAvailability === 'function') {
      try {
        const available = await navigator.bluetooth.getAvailability();
        checks.push({
          name: '系统蓝牙可用性',
          ok: !!available,
          detail: available ? '可用' : '不可用/已关闭'
        });
      } catch (err) {
        checks.push({
          name: '系统蓝牙可用性',
          ok: false,
          detail: `检测失败: ${getErrorMessage(err)}`
        });
      }
    } else {
      checks.push({
        name: '系统蓝牙可用性',
        ok: true,
        detail: '浏览器不支持 getAvailability，跳过'
      });
    }

    const failed = checks.filter(item => !item.ok);
    selfCheckPassed = failed.length === 0;
    for (const item of checks) {
      emitLog(`自检 ${item.ok ? '通过' : '失败'}: ${item.name} - ${item.detail}`);
    }

    if (failed.length === 0) {
      setDfuStatus('环境自检通过，可执行离线 DFU');
      if (typeof showToast === 'function') showToast('DFU 环境自检通过');
    } else {
      const failedNames = failed.map(item => item.name).join('、');
      setDfuStatus(`环境自检失败: ${failedNames}`, true);
      if (typeof showToast === 'function') showToast(`DFU 环境自检失败: ${failedNames}`, 3600);
    }
  }

  window.initDfuPanel = function (handoff = null) {
    appHandoff = handoff;
    const fileEl = document.getElementById('dfuPackageFile');
    if (fileEl.dataset.bound === '1') return;
    fileEl.dataset.bound = '1';
    fileEl.addEventListener('change', event => loadPackageFromFile(event.target.files[0]));
    document.getElementById('dfuSwitchModeButton').addEventListener('click', () => switchApplicationDevice(true));
    document.getElementById('dfuCompatSwitchButton').addEventListener('click', () => switchApplicationDevice(false));
    document.getElementById('dfuStartButton').addEventListener('click', () => continueDfu());
    document.getElementById('dfuManualPickButton').addEventListener('click', () => continueDfu(true));
    document.getElementById('dfuVerifyButton').addEventListener('click', verifyApplication);
    document.getElementById('dfuSelfCheckButton').addEventListener('click', runDfuSelfCheck);
    notifyDfuPageStateChange();
  };

  window.getDfuPageState = getDfuPageState;

  window.abandonPendingDfuSession = function () {
    if (dfuBusy || !pendingManualSession) return false;
    pendingManualSession.dfu.releaseConnection();
    setPendingManualSession(null);
    setDfuProgress(null);
    setDfuRetryInfo('');
    setDfuStatus('已清除设备选择。普通模式请从第 2 步开始，升级模式请从第 3 步开始');
    return true;
  };
})();
