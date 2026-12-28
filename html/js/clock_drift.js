/* Passive clock diagnostics and explicit manual trim. Device seconds include the local UTC offset. */
(() => {
  const prefix = 'epd.clock.v1.';
  const defaultPpm = -298; // Fallback for firmware without calibration readback.
  const day = 86400;
  const records = new Map();
  let session, selected, storageError = false;
  const el = id => document.getElementById(id);

  function estimate(total) {
    if (!total || total.elapsed < 1800) return;
    const rate = total.error / total.elapsed;
    const applied = total.ppmApplied ?? defaultPpm;
    const ppm = applied + (1e6 + applied) * rate;
    const stage = total.elapsed < 21600 ? '初步预估' : total.elapsed < day ? '参考预估' :
      total.elapsed < 3 * day ? '正式建议' : total.elapsed < 7 * day ? '稳定性评估' : '长期建议';
    const uncertainty = total.boundSeconds == null ? null : total.boundSeconds * day / total.elapsed;
    return {stage, daily: rate * day, estimatedPpm: Math.abs(ppm) <= 2000 ? Math.round(ppm) : null, uncertainty};
  }

  function setSuggestion(total) {
    const result = estimate(total);
    const valid = total.elapsed >= day && result?.estimatedPpm != null;
    total.daily = valid ? result.daily : undefined;
    total.suggestedPpm = valid ? result.estimatedPpm : undefined;
    total.adjustmentPpm = valid ? result.estimatedPpm - (total.ppmApplied ?? defaultPpm) : undefined;
    delete total.ppm;
  }

  function archive(record, reason, total = record.total) {
    if (!total?.count) return;
    const {firmware, ppmApplied, elapsed, count, error, anomalies, suggestedPpm} = total;
    const history = record.history ||= [];
    history.unshift({firmware, ppmApplied, elapsed, count, error, anomalies, suggestedPpm,
      daily: error * day / elapsed, end: total.uptime?.at ?? total.baseAt, reason});
    history.length = Math.min(50, history.length);
  }

  // Older versions reused ppm for the current value and the recommendation.
  function migrate(record) {
    if (record.schema === 2) return;
    let period;
    for (const row of [...record.rows].reverse()) {
      if (row.boot != null) {
        row.ppmApplied ??= row.daily == null ? row.ppm : period?.ppmApplied;
        if (row.ppmApplied != null && row.ppmApplied !== period?.ppmApplied) {
          if (period) archive(record, '旧明细复原', period);
          period = {ppmApplied: row.ppmApplied, count: 0, elapsed: 0, error: 0};
        }
        if (period && row.elapsed && Number.isFinite(row.error)) {
          period.count++;
          period.elapsed += row.elapsed;
          period.error += row.error;
          period.uptime = row;
        }
      }
      if (row.daily != null && row.ppm != null) {
        row.suggestedPpm = row.ppm;
        if (row.ppmApplied != null) row.adjustmentPpm = row.ppm - row.ppmApplied;
        if (period) period.suggestedPpm = row.ppm;
      }
      delete row.ppm;
    }
    const total = record.total;
    if (total) {
      for (const point of [total.uptime, total.pending]) {
        if (point?.ppm != null) {
          point.ppmApplied = point.ppm;
          delete point.ppm;
        }
      }
      setSuggestion(total);
      // Recover a bound only if every included segment is still traceable.
      if (total.count && total.uptime?.boot) {
        const segments = record.rows.filter(r => r.elapsed && r.boot).slice(0, total.count);
        const span = segments.reduce((sum, r) => sum + r.elapsed, 0);
        if (segments.length === total.count && Math.abs(span - total.elapsed) < 0.001) {
          const bounds = {};
          for (const row of segments.reverse()) {
            const prev = record.rows.find(r => r.boot === row.boot &&
              Math.abs(r.at - (row.at - row.elapsed * 1000)) < 0.01);
            if (!prev || !Number.isFinite(prev.rtt) || !Number.isFinite(row.rtt)) break;
            extendBound(bounds, prev, row);
          }
          if (bounds.boundEnd === segments.at(-1).at) Object.assign(total, bounds);
        }
      }
    }
    record.schema = 2;
  }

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
    setSuggestion(total);
    if (total.elapsed < day) row.note = '累计不足 24 小时';
    else if (total.suggestedPpm == null) row.note = '超出补偿范围';
    else {
      row.daily = total.daily;
      row.suggestedPpm = total.suggestedPpm;
      row.adjustmentPpm = total.adjustmentPpm;
    }
  }

  function prepareTotal(record, firmware) {
    if (record.total?.firmware === firmware) return;
    archive(record, '固件变更');
    const recoverRows = !record.total && record.base?.firmware === firmware;
    record.total = {firmware, count: 0, elapsed: 0, error: 0};
    if (!recoverRows) return;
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
        migrate(record);
        records.set(key, record);
      }
    } catch { storageError = true; }
  }

  function loadAll(refresh = false) {
    try {
      const storage = window.localStorage;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix) && (refresh || !records.has(key))) load(key);
      }
    } catch { storageError = true; }
  }

  function continuous(a, b) {
    if (!a?.boot || a.boot !== b?.boot || b.at <= a.at || b.ticks < a.ticks) return false;
    const elapsed = (b.at - a.at) / 1000;
    return Math.abs((b.ticks - a.ticks) / 128 - elapsed) <=
      (a.rtt + b.rtt) / 2000 + 0.03 + elapsed * 0.001;
  }

  // Keep the original browser key as a local handle. A later browser ID
  // can find the same record by chip ID, even after a reboot or rename.
  function identify(point) {
    const id = point.hardwareId;
    delete point.hardwareId; // never include the chip ID in rows or reports
    // A different tab may have recorded newer samples under another browser ID.
    loadAll(!!id && !storageError);
    const {key, firmware, name} = session;
    const record = records.get(key);
    const entries = [...records];
    const known = id && entries.find(([, r]) => r.hardwareId === id);
    const matches = entries.filter(([, r]) => r.name === name &&
      (!id || !r.hardwareId || id === r.hardwareId) && continuous(r.total?.uptime, point));
    const empty = !record?.hardwareId && !record?.rows.length && !record?.history?.length && !record?.total?.count;
    const match = known || (empty && matches.length === 1 && matches[0]);
    if (match) {
      if (empty && key !== match[0]) records.delete(key);
      session.key = match[0];
    } else if (id && record?.hardwareId && id !== record.hardwareId) {
      // A browser handle was reused. Keep the old device and use a distinct
      // local handle without embedding the hardware ID in the DOM or report.
      let index = 2;
      while (records.has(prefix + index + '-' + key.slice(prefix.length))) index++;
      session.key = prefix + index + '-' + key.slice(prefix.length);
    }
    selected = session.key;
    session.record = records.get(selected) || {rows: [], schema: 2};
    session.record.name = name;
    prepareTotal(session.record, firmware);
    if (id) session.record.hardwareId = id;
    // Retain evidence for older browser entries when the 30-row table rotates.
    const first = session.record.rows.findLast(r => r.boot) || point;
    session.record.firstProbe ??= {at: first.at, ticks: first.ticks, boot: first.boot, rtt: first.rtt};
  }

  // Group older, disjoint browser histories for display only. Never sum
  // separate totals or discard their source records during migration.
  function groupedRecords() {
    const groups = new Map();
    const sorted = [...records].sort((a, b) => (b[1].rows[0]?.at || 0) - (a[1].rows[0]?.at || 0));
    for (const [key, r] of sorted) {
      const matches = [...groups].filter(([, newer]) =>
        newer.name === r.name && (!r.hardwareId || !newer.hardwareId || r.hardwareId === newer.hardwareId) &&
        continuous(r.total?.uptime, newer.firstProbe || newer.rows.findLast(row => row.boot)));
      if (matches.length !== 1 || session?.key === key) {
        groups.set(key, r);
        continue;
      }
      const [target, newer] = matches[0];
      const past = {history: [...(r.history || [])]};
      archive(past, '同次启动的历史记录', r.total);
      groups.set(target, {...newer, hardwareId: newer.hardwareId || r.hardwareId,
        firstProbe: r.firstProbe || r.rows.findLast(row => row.boot),
        rows: newer.rows.concat(r.rows).slice(0, 30),
        history: [...(newer.history || []), ...past.history].slice(0, 50)});
    }
    return groups;
  }

  function save(refresh = true) {
    const {key, record} = session;
    records.set(key, record);
    try { window.localStorage.setItem(key, JSON.stringify(record)); }
    catch { storageError = true; }
    if (refresh) render();
    else queueMicrotask(render);
  }

  function connect(device, firmware, needsStatus, probe = false, trim = false, withId = false) {
    session?.wait?.finish(null);
    session = null;
    if (!device.id) return;
    const key = prefix + device.id;
    const name = device.name || '墨水屏';
    session = {key, name, firmware, probe, trim, withId: probe && withId,
      valid: needsStatus ? null : true, open: !probe};
    // Until an extended probe succeeds, this handle may refer to another chip.
    if (session.withId) {
      render();
      return;
    }
    load(key);
    const record = records.get(key) || {rows: [], schema: 2};
    prepareTotal(record, firmware);
    if (!probe && record.total.ppmApplied != null) {
      archive(record, '计时方式变更');
      record.total = {firmware, count: 0, elapsed: 0, error: 0};
      record.base = null;
    }
    record.name = name;
    selected = key;
    session.record = record;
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
    if (!wait || view.byteLength !== (session.withId ? 20 : 12) || view.getUint8(0) !== 0xaf ||
        view.getUint8(1) !== wait.token) return;
    const rtt = performance.now() - wait.start;
    const boot = view.getUint32(2, true);
    const ppm = view.getInt16(10, true);
    const hardwareId = session.withId ? [16, 12].map(i =>
      view.getUint32(i, true).toString(16).padStart(8, '0')).join('') : undefined;
    const valid = (!hardwareId || !/^(0{16}|f{16})$/.test(hardwareId)) && boot && Math.abs(ppm) <= 2000 && rtt >= 0 && rtt <= 500 &&
      Math.abs(Date.now() - wait.at - rtt) < 50;
    wait.finish(valid ? {boot, ppmApplied: ppm, hardwareId, ticks: view.getUint32(6, true),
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
          return current.withId ? [token, 1] : [token];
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
      const consistent = samples.filter(s => s.boot === best.boot && s.ppmApplied === best.ppmApplied && s.hardwareId === best.hardwareId &&
        Math.abs((s.ticks - best.ticks) * 1000 / 128 - (s.at - best.at)) <=
          (s.rtt + best.rtt) / 2 + 15);
      if (consistent.length >= 3) {
        best.samples = consistent.length;
        identify(best);
        return observe(best);
      }
    }
    if (!current.record) return render();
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

  // Only the endpoints of each continuous run contribute to this bound.
  function extendBound(total, prev, point) {
    const bound = p => p.rtt / 2000 + 1 / 256;
    const joined = total.boundEnd === prev.at;
    total.boundSeconds = (total.boundSeconds || 0) + (joined ? -1 : 1) * bound(prev) + bound(point);
    total.boundEnd = point.at;
  }

  function observe(point) {
    const {record, firmware} = session;
    session.reading = point;
    const row = {...point};
    if (record.total.ppmApplied !== point.ppmApplied) {
      archive(record, '补偿变更');
      record.total = {firmware, ppmApplied: point.ppmApplied, count: 0, elapsed: 0, error: 0, anomalies: 0};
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
        if (!total.count || total.boundSeconds != null) extendBound(total, prev, point);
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
      archive(record, '计时方式变更');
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
    const active = session?.record && session.key === selected;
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
    el('driftSuggest').disabled = !writable || total.elapsed < day || total.suggestedPpm == null || !!total.pending ||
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
    if (!current?.record || !current.trim || !trimUI) return false;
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
        archive(current.record, '补偿变更');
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
    el('driftSuggest').onclick = () => {
      if (!el('driftSuggest').disabled) fillTarget(session.record.total.suggestedPpm);
    };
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


  function quality(record) {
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
    return {confidence, periods};
  }

  function exportReport() {
    const devices = Array.from(groupedRecords(), ([key, record]) => ({
      idPrefix: key.slice(prefix.length, prefix.length + 6),
      name: record.name, base: record.base, total: record.total,
      quality: quality(record),
      estimate: estimate(record.total), history: record.history || [], rows: record.rows,
      identity: record.hardwareId ? 'hardware' : 'browser',
    }));
    return {
      version: 2, exportedAt: new Date().toISOString(), storageError, defaultPpm,
      units: {at: 'Unix ms', start: 'Unix ms', end: 'Unix ms', rtt: 'ms', ticks: '1/128 s',
        elapsed: 's', error: 's (+fast)', daily: 's/day (+fast)', uncertainty: 's/day (RTT + ticks only)'},
      periodDays: [1, 7, 30], rowLimit: 30, devices,
    };
  }

  function renderQuality(record) {
    const panel = el('driftQuality');
    panel.replaceChildren();
    const result = quality(record);
    if (!result) return;
    const {confidence, periods} = result;
    const total = record.total;
    const last = total.uptime;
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
    const groups = groupedRecords();
    if (!groups.has(selected)) selected = groups.keys().next().value;
    for (const [key, record] of groups) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = record.name + ' · ' + key.slice(prefix.length, prefix.length + 6);
      select.append(option);
    }
    select.disabled = !records.size;
    el('exportClockDrift').disabled = !records.size;
    select.value = selected || '';
    const record = groups.get(selected);
    const info = [];
    if (session?.withId && !session.record)
      info.push(session.finished ? '硬件标识读取失败，本次未计入，请重新连接。' : '正在确认设备硬件标识…');
    if (record) info.push(record.hardwareId ? '已识别硬件标识。' : '按浏览器标识记录。');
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
        total.suggestedPpm == null ? '超出补偿范围' : '每天' + delta(total.daily) + ' · 建议总补偿 ' + total.suggestedPpm + ' ppm';
      summary.textContent = '累计 ' + total.count + ' 段 · ' + (total.elapsed / 3600).toFixed(2) +
        ' 小时 · ' + delta(total.error) + ' · ' + result;
    } else summary.textContent = '暂无有效运行段';
    const preview = estimate(total);
    const detail = el('driftEstimate');
    detail.textContent = '';
    if (preview) {
      const bound = preview.uncertainty == null ? '测量不确定度暂无数据' :
        '测量不确定度约 ±' + preview.uncertainty.toFixed(3) + ' 秒/天（仅往返延迟和计数取整）';
      const adjustment = preview.estimatedPpm - (total.ppmApplied ?? defaultPpm);
      const target = preview.estimatedPpm == null ? '超出补偿范围' :
        (total.elapsed < day ? '预估总补偿 ' + preview.estimatedPpm + ' ppm，仅供观察' :
          '相对微调 ' + (adjustment > 0 ? '+' : '') + adjustment + ' ppm');
      detail.textContent = preview.stage + ' · ' + (total.elapsed < day ? '每天' + delta(preview.daily) + ' · ' : '') +
        target + ' · ' + bound;
    }
    const history = el('driftHistory');
    history.replaceChildren();
    for (const past of record?.history || []) {
      const line = document.createElement('p');
      line.textContent = (past.end ? format(past.end) + ' · ' : '') + past.reason + ' · ' +
        (past.ppmApplied ?? '未知') + ' ppm · ' + (past.elapsed / 3600).toFixed(2) +
        ' 小时 · ' + (past.elapsed < 1800 ? '累计' + delta(past.error) : '每天' + delta(past.daily)) +
        (past.suggestedPpm == null ? '' : ' · 当时建议 ' + past.suggestedPpm + ' ppm');
      history.append(line);
    }
    if (history.parentElement) history.parentElement.hidden = !record?.history?.length;
    renderQuality(record);
    updateTrim();
    const body = el('driftRows');
    body.replaceChildren();
    for (const row of record?.rows || []) {
      const tr = document.createElement('tr');
      const values = [format(row.at) + (row.reviewed ? ' · 已复核' : ''), row.elapsed ? (row.elapsed / 3600).toFixed(2) + ' 小时' : '—',
        row.error == null ? '—' : delta(row.error), row.daily == null ? '—' : delta(row.daily),
        row.note || (row.suggestedPpm > 0 ? '+' : '') + row.suggestedPpm + ' ppm',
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
    loadAll();
    selected = selected || records.keys().next().value;
    initTrim();
    select.addEventListener('change', () => { selected = select.value; render(); });
    render();
  }

  window.ClockDrift = {
    init, connect, measure, reply, uptime, read, status, beginSync, confirm, readTrim, exportReport,
    setReady(value) { ready = value; updateTrim(); },
    disconnect() {
      session?.wait?.finish(null);
      session = null;
      ready = false;
      updateTrim();
    }
  };
})();
