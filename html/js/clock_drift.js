/* Read-only clock diagnostics. Device seconds include the local UTC offset. */
(() => {
  const prefix = 'epd.clock.v1.';
  const defaultPpm = -298; // main.c APP_CLOCK_CALIBRATION_PPM, not reported over BLE
  const day = 86400;
  const records = new Map();
  let session, selected, storageError = false;
  const el = id => document.getElementById(id);

  function accumulate(record, row, baseAt) {
    const total = record.total;
    // Reconnect without a confirmed sync: replace the earlier, overlapping reading.
    if (total.ppmApplied == null && total.baseAt === baseAt) {
      total.elapsed -= total.lastElapsed;
      total.error -= total.lastError;
    } else total.count++;
    total.baseAt = baseAt;
    total.lastElapsed = row.elapsed;
    total.lastError = row.error;
    total.elapsed += row.elapsed;
    total.error += row.error;
    if (total.elapsed < day) row.note = '累计不足 24 小时';
    else {
      const rate = total.error / total.elapsed;
      const applied = total.ppmApplied ?? defaultPpm;
      const ppm = applied + (1e6 + applied) * rate;
      if (Math.abs(ppm) > 2000) row.note = '超出补偿范围';
      else {
        row.daily = rate * day;
        row.ppm = Math.round(ppm);
      }
    }
    total.daily = row.daily;
    total.ppm = row.ppm;
  }

  function prepareTotal(record, firmware) {
    if (record.total?.firmware === firmware) return;
    const migrate = !record.total && record.base?.firmware === firmware;
    record.total = {firmware, count: 0, elapsed: 0, error: 0};
    if (!migrate) return;
    // Older records store the duration, so recover each sync timestamp in ms.
    const recent = [];
    for (const row of record.rows) {
      if (!Number.isFinite(row.elapsed) || !Number.isFinite(row.error) || !Number.isFinite(row.at)) break;
      if (row.elapsed >= 60) recent.push(row);
    }
    for (const row of recent.reverse()) {
      delete row.note;
      delete row.daily;
      delete row.ppm;
      accumulate(record, row, row.at - Math.round(row.elapsed * 1000));
    }
  }

  function load(key) {
    try {
      const record = JSON.parse(window.localStorage.getItem(key));
      if (record && Array.isArray(record.rows)) {
        if (!record.total && record.base) prepareTotal(record, record.base.firmware);
        records.set(key, record);
      }
    } catch { storageError = true; }
  }

  function save(refresh = true) {
    const {key, record} = session;
    records.set(key, record);
    try { window.localStorage.setItem(key, JSON.stringify(record)); }
    catch { storageError = true; }
    if (refresh) render();
    else queueMicrotask(render);
  }

  function connect(device, firmware, needsStatus, probe = false, trim = false) {
    session?.wait?.finish(null);
    session = null;
    if (!device.id) return;
    const key = prefix + device.id;
    load(key);
    const record = records.get(key) || {rows: []};
    prepareTotal(record, firmware);
    if (!probe && record.total.ppmApplied != null) {
      record.total = {firmware, count: 0, elapsed: 0, error: 0};
      record.base = null;
    }
    record.name = device.name || '墨水屏';
    selected = key;
    session = {key, record, firmware, probe, trim, valid: needsStatus ? null : true, open: !probe};
    records.set(key, record);
    render();
  }

  function storeRow(row) {
    const {record} = session;
    record.rows.unshift(row);
    record.rows.length = Math.min(record.rows.length, 30);
    save();
  }

  // Timestamp at the head of the GATT queue. Ignore stale replies, including
  // those arriving after disconnect or after the per-attempt deadline.
  let sequence = 0;
  function reply(view) {
    const wait = session?.wait;
    if (!wait || view.byteLength !== 12 || view.getUint8(0) !== 0xaf ||
        view.getUint8(1) !== wait.token) return;
    const rtt = performance.now() - wait.start;
    const boot = view.getUint32(2, true);
    const ppm = view.getInt16(10, true);
    const valid = boot && Math.abs(ppm) <= 2000 && rtt >= 0 && rtt <= 500 &&
      Math.abs(Date.now() - wait.at - rtt) < 50;
    wait.finish(valid ? {boot, ppm, ticks: view.getUint32(6, true),
      at: wait.at + rtt / 2, rtt} : null);
  }

  async function measure(send) {
    const current = session;
    if (!current?.probe || current.started) return;
    current.started = true;
    const samples = [];
    for (let i = 0; i < 5 && session === current; i++) {
      const token = sequence = sequence % 255 + 1;
      let resolve, timer;
      const response = new Promise(done => { resolve = done; });
      const finish = value => {
        clearTimeout(timer);
        current.wait = null;
        resolve(value);
      };
      try {
        const ok = await send(() => {
          current.wait = {token, finish, start: performance.now(), at: Date.now()};
          timer = setTimeout(() => finish(null), 600);
          return [token];
        });
        if (!ok || session !== current) break;
        const value = await response;
        if (value) samples.push(value);
        if (!samples.length && i >= 1) break;
      } catch { break; }
      finally { finish(null); }
    }
    if (session !== current) return;
    samples.sort((a, b) => a.rtt - b.rtt);
    // Check the other round trips agree with the winner within the two
    // half-RTTs and tick rounding. Do not update a baseline on a bad burst.
    current.finished = true;
    for (const best of samples) {
      const consistent = samples.filter(s => s.boot === best.boot && s.ppm === best.ppm &&
        Math.abs((s.ticks - best.ticks) * 1000 / 128 - (s.at - best.at)) <=
          (s.rtt + best.rtt) / 2 + 15);
      if (consistent.length >= 3) {
        best.samples = consistent.length;
        return observe(best);
      }
    }
    storeRow({at: Date.now(), failed: true, note: '有效查询不足 3 次，未计入'});
  }

  // Keep recent coverage independently of the 30 displayed rows. Merge
  // adjacent short intervals in the same hour to bound local storage.
  function addInterval(total, start, end, error) {
    const recent = total.recent ||= [];
    const last = recent.at(-1);
    if (last && last.end === start && Math.floor(start / 3600000) === Math.floor(end / 3600000)) {
      last.end = end;
      last.error += error;
    } else recent.push({start, end, error});
    while (recent.length > 1500 || recent[0].end <= end - 30 * day * 1000) recent.shift();
  }

  function trend(total, days) {
    const end = total.uptime.at, from = end - days * day * 1000;
    let ms = 0, error = 0, estimated = false;
    for (const part of total.recent || []) {
      const overlap = Math.min(end, part.end) - Math.max(from, part.start);
      if (overlap <= 0) continue;
      ms += overlap;
      error += part.error * overlap / (part.end - part.start);
      if (part.start < from) estimated = true;
    }
    return {daily: ms >= days * day * 1000 - 1000 ? error * day * 1000 / ms : null, estimated};
  }

  function observe(point) {
    const {record, firmware} = session;
    session.reading = point;
    const row = {...point};
    if (record.total.ppmApplied !== point.ppm) {
      record.total = {firmware, ppmApplied: point.ppm, count: 0, elapsed: 0, error: 0, anomalies: 0};
      record.base = null;
    }
    const total = record.total;
    const prev = total.uptime;
    if (!prev) row.note = '已建立多次采样基准';
    else if (prev.boot !== point.boot) {
      row.note = '设备重启，已跳过跨启动区间';
      total.recent = [];
    }
    else {
      const elapsed = (point.at - prev.at) / 1000;
      const error = (point.ticks - prev.ticks) / 128 - elapsed;
      const tolerance = (point.rtt + prev.rtt) / 2000 + 0.03;
      const recentRate = trend(total, 1).daily;
      const rate = recentRate == null ? 0 : recentRate / day;
      const suspect = Math.abs(error - elapsed * rate) >
        tolerance + elapsed * (recentRate != null ? 0.00005 : 0.001);
      if (elapsed <= 0 || point.ticks < prev.ticks) {
        total.anomalies++;
        row.note = '参考时间或计数回退，重建基准';
        total.recent = [];
      } else if (elapsed < 60) {
        row.note = '不足 1 分钟，并入下次';
        return storeRow(row);
      } else if (suspect) {
        if (!total.pending) {
          total.anomalies++;
          total.pending = point;
          row.note = '偏差异常，等待下次连接复核';
          return storeRow(row);
        }
        // Two inconsistent endpoints. Drop the disputed span, never add a
        // compensating spike to the long-term total.
        row.note = '复核仍异常，跳过并重建基准';
        total.recent = [];
      } else {
        row.elapsed = elapsed;
        row.error = error;
        accumulate(record, row, prev.at);
        addInterval(total, prev.at, point.at, error);
        if (total.pending) row.reviewed = true;
      }
    }
    delete total.pending;
    total.uptime = point;
    storeRow(row);
  }


  // Successive samples share the same endpoint. Intermediate notification
  // delays and fractional tick rounding cancel, even across wall-clock syncs.
  function uptime(ticks) {
    if (!session?.open || !Number.isInteger(ticks) || ticks < 0 || ticks > 0xffffffff) return;
    const at = Date.now();
    const {record, firmware} = session;
    session.open = false;
    session.reading = {at, ticks};
    const row = {at, ticks};
    const previous = record.total.uptime;
    if (!previous) {
      // Never mix the old sync-to-read estimate with the continuous counter.
      record.total = {firmware, count: 0, elapsed: 0, error: 0};
      row.note = '已建立连续计时基准';
    } else {
      const elapsed = (at - previous.at) / 1000;
      const error = (ticks - previous.ticks) / 128 - elapsed;
      if (ticks < previous.ticks || elapsed <= 0 || !Number.isFinite(error) ||
          Math.abs(error) > 2 + elapsed * 0.002) {
        row.note = '计时中断，重新建立基准';
      } else if (elapsed < 60) {
        // Keep the earlier endpoint so rapid reconnects do not lose runtime.
        row.note = '不足 1 分钟，并入下次';
        storeRow(row);
        return;
      } else {
        row.elapsed = elapsed;
        row.error = error;
        accumulate(record, row, previous.at);
      }
    }
    record.total.uptime = session.reading;
    storeRow(row);
  }

  function sample() {
    if (!session?.open || !session.reading || session.valid === null) return;
    const {record, reading, firmware, valid} = session;
    session.open = false; // Ignore duplicate INIT and subsequent time echoes.
    const base = record.base;
    const row = {...reading};
    if (!valid) row.note = '设备时间无效';
    else if (!base) row.note = '尚无校时基准';
    else if (base.firmware !== firmware) row.note = '固件已变化';
    else if (base.zone !== reading.zone) row.note = '时区已变化';
    else {
      const elapsed = (reading.at - base.at) / 1000;
      // The readout is truncated to seconds. Estimate the middle of that second.
      const error = reading.seconds + 0.5 - base.seconds - elapsed;
      if (!(elapsed > 0) || !Number.isFinite(error) || Math.abs(error) > 2 + elapsed * 0.002 ||
          (record.total.baseAt === base.at && elapsed < record.total.lastElapsed))
        row.note = '时间跳变或设备重启';
      else {
        row.elapsed = elapsed;
        row.error = error;
        if (elapsed < 60) row.note = '不足 1 分钟，未计入';
        else accumulate(record, row, base.at);
      }
    }
    if (row.elapsed === undefined) record.base = null;
    storeRow(row);
  }

  function read(seconds) {
    if (!session?.open || session.record.total.uptime || session.reading ||
        !Number.isInteger(seconds) || seconds < 0 || seconds > 0xffffffff) return;
    session.reading = {seconds, at: Date.now(), zone: new Date().getTimezoneOffset()};
    sample();
  }

  function status(valid) {
    if (!session?.open) return;
    session.valid = valid;
    if (!valid && !session.reading) {
      session.record.base = null;
      save();
    }
    sample();
    render();
  }

  function beginSync(bytes) {
    if (!session || session.probe || session.record.total.uptime) return;
    session.open = false;
    // A lost ACK may still mean the device changed its clock.
    session.record.base = null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const base = {seconds: view.getUint32(0) + view.getInt8(4) * 3600,
      at: Date.now(), zone: new Date().getTimezoneOffset(), firmware: session.firmware};
    session.pending = base;
    save(false);
    return base;
  }

  function confirm(base) {
    if (!base || session?.pending !== base) return;
    session.record.base = base;
    session.pending = null;
    save();
  }

  const format = value => new Date(value).toLocaleString('zh-CN', {hour12: false});
  const delta = value => Math.abs(value) < 0.005 ? '持平' :
    (value > 0 ? '快 ' : '慢 ') + Math.abs(value).toFixed(2) + ' 秒';

  let ready = false, trimUI = false;

  function fillTarget(value) {
    el('driftPpm').value = value;
    el('driftOffset').value = value - session.setting.value;
    updateTrim();
  }

  function updateTrim() {
    if (!trimUI) return;
    const active = session && session.key === selected;
    const supported = active && session.trim;
    const current = supported && session.setting;
    const writable = ready && !!current;
    const input = el('driftPpm');
    const offset = el('driftOffset');
    const value = input.valueAsNumber;
    const valid = current && Number.isInteger(value) && Math.abs(value) <= 2000 &&
      offset.valueAsNumber === value - current.value;
    const total = active && session.record.total;
    el('driftTrimFields').hidden = !supported;
    el('driftTrimStatus').textContent = !active ? '连接所选设备后可调整补偿。' :
      !supported ? '此固件不支持手动补偿，请升级固件。' :
      session.message || (current ? '当前补偿 ' + current.value + ' ppm' : '正在读取设备补偿…');
    el('driftRead').disabled = !ready || !supported;
    input.disabled = !writable;
    offset.disabled = !writable;
    el('driftMinus').disabled = !writable || !valid || value <= -2000;
    el('driftPlus').disabled = !writable || !valid || value >= 2000;
    el('driftDefault').disabled = !writable;
    el('driftSuggest').disabled = !writable || total.ppm == null || !!total.pending ||
      total.ppmApplied !== current.value || session.record.rows[0]?.failed;
    el('driftSave').disabled = !writable || !valid || value === current.value;
    const difference = current ? value - current.value : 0;
    el('driftPreview').textContent = !current ? '' : !valid ? '请使用整数，目标总补偿须在 −2000 到 2000 ppm 之间。' :
      difference === 0 ? '与当前设置一致。减小数值会加快走时，增大数值会减慢走时。' :
      '相对当前 ' + current.value + ' ppm，每天预计' + (difference < 0 ? '加快 ' : '减慢 ') +
        (Math.abs(difference) * day / (1e6 + value)).toFixed(2) + ' 秒。';
  }

  async function readTrim(owner, target) {
    const current = session;
    if (!current?.trim || !trimUI) return false;
    const saving = target !== undefined;
    current.message = saving ? '正在写入并回读补偿…' : '正在读取补偿…';
    updateTrim();
    try {
      // A delayed configuration restore can change the live rate after connect.
      // Never apply a relative edit against a stale value.
      let setting = await requestClockTrim(owner);
      if (session !== current) return false;
      const stale = saving && setting.value !== current.setting?.value;
      if (saving && !stale) {
        await requestClockTrim(owner, target);
        setting = await requestClockTrim(owner);
      }
      if (session !== current) return false;
      current.setting = setting;
      el('driftOffset').min = -2000 - setting.value;
      el('driftOffset').max = 2000 - setting.value;
      fillTarget(setting.value);
      const changed = current.record.total.ppmApplied !== setting.value;
      current.message = stale ? '设备补偿已变为 ' + setting.value + ' ppm，本次未写入，请重新微调。' :
        saving && target !== setting.value ? '回读不一致，设备当前为 ' + setting.value + ' ppm。' :
        (saving ? '已保存并回读确认 ' : '当前补偿 ') + setting.value + ' ppm。';
      if (changed) {
        // A segment across a rate change has no single calibration factor.
        current.record.total = {firmware: current.firmware, ppmApplied: setting.value,
          count: 0, elapsed: 0, error: 0, anomalies: 0};
        current.record.base = null;
        save();
        if (current.probe && saving) {
          current.started = current.finished = false;
          await measure(payload => write(0x95, payload, true, false, true, owner));
        }
      }
      return !stale && (!saving || setting.value === target);
    } catch (error) {
      if (session === current) {
        current.setting = null;
        current.message = error.message + ' 请重新读取设备补偿。';
      }
      return false;
    } finally {
      if (session === current) updateTrim();
    }
  }

  function initTrim() {
    trimUI = true;
    const input = el('driftPpm');
    const offset = el('driftOffset');
    input.addEventListener('input', () => {
      offset.value = Number.isInteger(input.valueAsNumber) ? input.valueAsNumber - session.setting.value : '';
      updateTrim();
    });
    offset.addEventListener('input', () => {
      input.value = Number.isInteger(offset.valueAsNumber) ? session.setting.value + offset.valueAsNumber : '';
      updateTrim();
    });
    el('driftMinus').onclick = () => fillTarget(input.valueAsNumber - 1);
    el('driftPlus').onclick = () => fillTarget(input.valueAsNumber + 1);
    el('driftDefault').onclick = () => fillTarget(session.setting.factory);
    el('driftSuggest').onclick = () => fillTarget(session.record.total.ppm);
    el('driftRead').onclick = () => runDeviceOperation('clock-read', owner => readTrim(owner));
    el('driftSave').onclick = () => {
      const target = input.valueAsNumber;
      if (!ready || !session?.setting || session.key !== selected || !Number.isInteger(target) ||
          Math.abs(target) > 2000 || target === session.setting.value ||
          offset.valueAsNumber !== target - session.setting.value) return;
      const device = el('driftDevice').selectedOptions[0].textContent;
      if (window.confirm('将 ' + device + ' 的总补偿从 ' + session.setting.value + ' 改为 ' + target +
          ' ppm？保存后立即生效，断电保留。走时统计将重新累计，历史明细保留。'))
        return runDeviceOperation('clock-trim', owner => readTrim(owner, target));
    };
  }


  function renderQuality(record) {
    const panel = el('driftQuality');
    panel.replaceChildren();
    const total = record?.total;
    if (!total?.uptime || total.ppmApplied == null) return;
    const last = total.uptime;
    const periods = [1, 7, 30].map(days => trend(total, days));
    const recent = periods[0];
    const unstable = recent.daily != null && total.daily != null &&
      Math.abs(recent.daily - total.daily) > 2;
    const low = total.pending || unstable || last.rtt > 150 || total.anomalies > total.count / 5 ||
      record.rows[0]?.failed || recent.daily == null;
    const confidence = total.elapsed < day ? '数据不足' :
      low || total.count < 3 || total.elapsed < 3 * day ? '低' :
      total.elapsed >= 7 * day && total.count >= 5 && last.rtt <= 80 &&
        !recent.estimated && recent.daily != null ? '较高' : '中';
    const metric = (label, value) => {
      const cell = document.createElement('div');
      const title = document.createElement('span');
      title.textContent = label;
      const number = document.createElement('strong');
      number.textContent = value;
      cell.append(title, number);
      panel.append(cell);
    };
    metric('设备当前补偿', total.ppmApplied + ' ppm');
    metric('基准往返耗时', last.rtt.toFixed(1) + ' ms');
    metric('基准有效查询', last.samples + ' / 5');
    metric('异常次数', total.anomalies);
    metric('建议可信度', confidence);
    periods.forEach((item, i) => metric(['近 24 小时', '近 7 天日均', '近 30 天日均'][i],
      item.daily == null ? '覆盖不足' : (item.estimated ? '约' : '') + delta(item.daily)));
  }


  function render() {
    const select = el('driftDevice');
    if (!select || !document.body.classList.contains('debug-mode')) return;
    select.replaceChildren();
    for (const [key, record] of records) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = record.name + ' · ' + key.slice(prefix.length, prefix.length + 6);
      select.append(option);
    }
    select.disabled = !records.size;
    select.value = selected || '';
    const record = records.get(selected);
    const info = [];
    if (storageError) info.push('本地存储不可用或记录损坏，数据可能无法保留。');
    if (!record) info.push('连接设备后开始记录。');
    else if (record.total?.ppmApplied != null || (session?.key === selected && session.probe)) {
      info.push('多次采样 · 以最短往返时间的中点对齐设备计数。');
      if (session?.key === selected && !session.finished) info.push('正在采样…');
      if (record.total.pending) info.push('有异常待复核，累计值暂未更新。');
    } else if (record.total?.uptime) {
      info.push('连续计时 · 校时不会重置统计。');
      if (session?.key === selected && !session.reading) info.push('等待设备上报运行时间。');
    } else {
      info.push('整秒估算 · 频繁校时会降低精度，升级固件可使用连续计时。');
      if (session?.key === selected && !session.reading)
        info.push('本次尚未收到校时前的时间。旧版 Lite 需升级固件。');
      info.push(record.base ? '上次确认校时 ' + format(record.base.at) :
        '请切换显示模式或点击「断开」完成校时，建立基准。');
    }
    el('driftStatus').textContent = info.join(' ');
    const total = record?.total;
    const summary = el('driftSummary');
    if (total?.count) {
      const result = total.elapsed < day ? '还差 ' + Math.ceil((day - total.elapsed) / 60) + ' 分钟' :
        total.ppm == null ? '超出补偿范围' : '每天' + delta(total.daily) + ' · 建议总补偿 ' + total.ppm + ' ppm';
      summary.textContent = '累计 ' + total.count + ' 段 · ' + (total.elapsed / 3600).toFixed(2) +
        ' 小时 · ' + delta(total.error) + ' · ' + result;
    } else summary.textContent = '暂无有效运行段';
    renderQuality(record);
    updateTrim();
    const body = el('driftRows');
    body.replaceChildren();
    for (const row of record?.rows || []) {
      const tr = document.createElement('tr');
      const values = [format(row.at) + (row.reviewed ? ' · 已复核' : ''), row.elapsed ? (row.elapsed / 3600).toFixed(2) + ' 小时' : '—',
        row.error == null ? '—' : delta(row.error), row.daily == null ? '—' : delta(row.daily),
        row.note || (row.ppm > 0 ? '+' : '') + row.ppm + ' ppm',
        row.rtt == null ? '—' : row.rtt.toFixed(1) + ' ms',
        row.boot == null ? '—' : row.boot.toString(16).padStart(8, '0')];
      for (const text of values) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      body.append(tr);
    }
  }

  function init() {
    const select = el('driftDevice');
    if (!select) return;
    try {
      const storage = window.localStorage;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix)) load(key);
      }
    } catch { storageError = true; }
    selected = selected || records.keys().next().value;
    initTrim();
    select.addEventListener('change', () => { selected = select.value; render(); });
    render();
  }

  window.ClockDrift = {
    init, connect, measure, reply, uptime, read, status, beginSync, confirm, readTrim,
    setReady(value) { ready = value; updateTrim(); },
    disconnect() {
      session?.wait?.finish(null);
      session = null;
      ready = false;
      updateTrim();
    }
  };
})();
