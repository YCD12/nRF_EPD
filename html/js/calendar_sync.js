(function (root) {
  'use strict';
  const baseDays = [6, 20, 4, 19, 6, 21, 5, 20, 6, 21, 6, 21, 7, 23, 8, 23, 8, 23, 8, 24, 8, 22, 7, 22];
  const tables = ['lunar_month_days', 'solar_new_year', 'jieqi_year_bits'];
  // The 2025 row supports 2026 dates before Lunar New Year.
  const bundledData = {
    year_min: 2026, year_max: 2032,
    lunar_month_days: [2025, 54446, 5276, 6732, 48422, 6822, 2900, 28010, 4826],
    solar_new_year: [2025, 1036861, 1037393, 1037894, 1038394, 1038925, 1039427, 1039927, 1040459],
    jieqi_year_bits: [190, 166, 153, 156, 162, 152, 128, 0, 24, 15, 239, 219, 190, 166, 153,
      156, 162, 152, 128, 0, 24, 15, 239, 219],
  };

  function validate(source) {
    const min = source?.year_min, max = source?.year_max;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1584 || max < min || max > 4095)
      throw new Error('历法年份范围无效');
    const rows = max - min + 2;
    const [lunar, spring, terms] = tables.map(key => source[key]);
    if (!tables.every(key => Array.isArray(source[key])) || lunar.length !== rows + 1 ||
        spring.length !== rows + 1 || terms.length !== rows * 3 || lunar[0] !== min - 1 || spring[0] !== min - 1)
      throw new Error('农历、春节和节气表的起始年或长度不匹配');
    if (source.jieqi_base_days !== undefined && (!Array.isArray(source.jieqi_base_days) ||
        source.jieqi_base_days.length !== baseDays.length || baseDays.some((day, i) => day !== source.jieqi_base_days[i])))
      throw new Error('节气表须使用工程默认的节气基准日');
    if (Array.from(terms).some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255))
      throw new Error('节气表含无效字节');
    let previousStart = 0, previousLength = 0;
    for (let i = 1; i <= rows; ++i) {
      const year = min + i - 2, encodedSpring = spring[i], encodedMonths = lunar[i];
      const month = (encodedSpring >> 5) & 15, day = encodedSpring & 31;
      if (!Number.isInteger(encodedSpring) || encodedSpring !== ((year << 9) | (month << 5) | day) ||
          !((month === 1 && day >= 21) || (month === 2 && day >= 1 && day <= 20)) ||
          !Number.isInteger(encodedMonths) || encodedMonths < 0 || encodedMonths > 0x19fff)
        throw new Error(`${year} 年的春节日期或农历月份编码无效`);
      const start = Date.UTC(year, month - 1, day), leap = encodedMonths >> 13;
      const months = leap ? 13 : 12;
      let length = 29 * months;
      for (let j = 0; j < months; ++j) length += (encodedMonths >> (12 - j)) & 1;
      if (length < (leap ? 383 : 353) || length > (leap ? 385 : 355) ||
          (previousStart && (start - previousStart) / 86400000 !== previousLength))
        throw new Error(`${year} 年与相邻年份的农历月份和春节日期不一致`);
      previousStart = start;
      previousLength = length;
    }
    return { year_min: min, year_max: max, lunar_month_days: lunar, solar_new_year: spring, jieqi_year_bits: terms };
  }

  function covers(source, year) { return year >= source.year_min && year <= source.year_max; }

  // Lite's year_min/year_max span the built-in and override tables. There can
  // be a gap between them, so check each table separately.
  function liteInventory(status, override, matchesHoliday) {
    const builtin = { year_min: 2026, year_max: 2029 };
    let min, max;
    if (override) {
      const view = new DataView(override.buffer, override.byteOffset, override.byteLength);
      min = view.getUint16(0, true);
      max = view.getUint16(2, true);
      if (max < min || liteBytes(max - min + 1) !== override.length)
        throw new Error('历法覆盖表年份与长度不符');
    }
    if (status.min !== Math.min(builtin.year_min, min ?? builtin.year_min) ||
        status.max !== Math.max(builtin.year_max, max ?? builtin.year_max))
      throw new Error('内置历法范围与当前网页不匹配');
    const overridden = year => override && year >= min && year <= max;
    return {
      covers: year => covers(builtin, year) || !!overridden(year),
      differs(year) {
        if (!overridden(year)) return false;
        const expected = encodeLite(selectYears(bundledData, year, year), 18);
        const offset = 4 + (year - min) * 7;
        // The preceding lunar row is used before Spring Festival, but its
        // three solar-term bytes belong to the previous Gregorian year.
        return expected.slice(4).some((byte, i) => (i < 4 || i >= 7) && byte !== override[offset + i]);
      },
      hasOverride: !!override,
      holidayYear: status.length ? status.year : 2026,
      matchesHoliday: table => status.length && table.year === status.year
        ? matchesHoliday(table) : table.year === 2026,
    };
  }

  function fullInventory(data) {
    const days = new Set(data.holidays.map(row => (row.month * 32 + row.day) * 2 + Number(row.work)));
    return {
      covers: year => covers(data, year),
      differs(year) {
        const expected = selectYears(bundledData, year, year);
        const actual = selectYears(data, year, year);
        return baseDays.some((day, i) => data.jieqi_base_days[i] !== day) ||
          tables.some(key => expected[key].some((value, i) =>
            (key !== 'jieqi_year_bits' || i >= 3) && value !== actual[key][i]));
      },
      holidayYear: data.holiday_year,
      matchesHoliday: table => data.holiday_year === table.year && days.size === table.days.length &&
        table.days.every(row => {
          const [, month, day] = row.date.split('-').map(Number);
          return days.has((month * 32 + day) * 2 + Number(row.work));
        }),
    };
  }

  function availableYears(inventory, first) {
    const missing = [], different = [];
    for (let year = Math.max(first, bundledData.year_min); year <= bundledData.year_max; year++) {
      if (!inventory.covers(year)) missing.push(year);
      else if (inventory.differs(year)) different.push(year);
    }
    return { missing, different };
  }

  function selectYears(source, min, max) {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min > max || !covers(source, min) || !covers(source, max))
      throw new Error(`请选择 ${source.year_min}–${source.year_max} 年内的连续年份`);
    const start = min - source.year_min, rows = max - min + 2;
    return { year_min: min, year_max: max,
      lunar_month_days: [min - 1, ...source.lunar_month_days.slice(start + 1, start + rows + 1)],
      solar_new_year: [min - 1, ...source.solar_new_year.slice(start + 1, start + rows + 1)],
      jieqi_year_bits: source.jieqi_year_bits.slice(start * 3, (start + rows) * 3) };
  }

  function liteBytes(years) { return 4 + 7 * (years + 1); }
  function liteYears(bytes) { return Math.floor((bytes - 4) / 7) - 1; }

  function encodeLite(source, capacity) {
    const data = validate(source);
    const years = data.year_max - data.year_min + 1, length = liteBytes(years);
    if (length > capacity) throw new Error(`此设备一次最多可保存 ${liteYears(capacity)} 个连续年份`);
    const bytes = new Uint8Array(length), view = new DataView(bytes.buffer);
    view.setUint16(0, data.year_min, true);
    view.setUint16(2, data.year_max, true);
    for (let i = 0; i <= years; ++i) {
      const offset = 4 + 7 * i;
      view.setUint32(offset, data.lunar_month_days[i + 1] | ((data.solar_new_year[i + 1] & 511) << 17), true);
      bytes.set(data.jieqi_year_bits.slice(i * 3, i * 3 + 3), offset + 4);
    }
    return bytes;
  }

  function merge(current, selection, available = selection, confirmAdjacentYears) {
    const data = validate(selection);
    const min = Math.min(current.year_min, data.year_min), max = Math.max(current.year_max, data.year_max);
    if (max - min === data.year_max - data.year_min)
      return { ...current, ...data, jieqi_base_days: baseDays };
    if (baseDays.some((day, i) => day !== current.jieqi_base_days[i]))
      throw new Error('设备使用自定义节气基准日。请选择覆盖设备原有年份的历法数据');
    const joined = { year_min: min, year_max: max, lunar_month_days: [min - 1],
      solar_new_year: [min - 1], jieqi_year_bits: [] };
    const preceding = data.year_min - 1;
    for (let year = min - 1; year <= max; ++year) {
      const displayedYear = Math.max(year, min);
      // Full CAL1 requires a continuous table. Keep existing rows outside the
      // selection and use the loaded source only to bridge any missing years.
      const selected = covers(data, displayedYear) ? data : covers(current, displayedYear) ? current : available;
      if (!covers(selected, displayedYear)) throw new Error(`缺少 ${displayedYear} 年的历法数据，请导入可补齐年份的 JSON`);
      const index = year - selected.year_min + 1;
      // A selected Gregorian year uses its predecessor's lunar months before
      // Spring Festival. The predecessor's solar terms still come from its own source.
      const lunar = year === preceding ? data : selected;
      const lunarIndex = year - lunar.year_min + 2;
      joined.lunar_month_days.push(lunar.lunar_month_days[lunarIndex]);
      joined.solar_new_year.push(lunar.solar_new_year[lunarIndex]);
      joined.jieqi_year_bits.push(...selected.jieqi_year_bits.slice(index * 3, index * 3 + 3));
    }
    const merged = validate(joined);
    const adjacentYears = [preceding, data.year_max + 1].filter(year => {
      if (!covers(current, year)) return false;
      const lunarYear = year === preceding ? preceding : data.year_max;
      const oldIndex = lunarYear - current.year_min + 2, newIndex = lunarYear - min + 2;
      return current.lunar_month_days[oldIndex] !== merged.lunar_month_days[newIndex] ||
        current.solar_new_year[oldIndex] !== merged.solar_new_year[newIndex];
    });
    if (adjacentYears.length && !confirmAdjacentYears?.(adjacentYears))
      throw new Error(`历法同步需要更新 ${adjacentYears.join('、')} 年的部分农历日期。请确认后再同步。`);
    return { ...current, ...merged };
  }

  const $ = id => root.document?.getElementById(id);
  let connection = {}, running = false, source = bundledData, sourceGeneration = 0, backup;
  function yearFields() { return [$('calendarStartYear'), $('calendarEndYear')]; }
  function selectionYears() {
    const [min, max] = yearFields().map(field => Number(field?.value));
    return source && Number.isInteger(min) && Number.isInteger(max) && min <= max && covers(source, min) && covers(source, max)
      ? { min, max, count: max - min + 1 } : null;
  }
  function syncControls() {
    const button = $('syncSelected');
    if (!button) return;
    const c = connection;
    const online = c.ready && c.modern;
    const locked = !online || c.busy || running;
    const summary = $('syncOverview');
    summary.textContent = !c.ready ? '连接后查看设备状态。' : [
      c.name, c.profile, c.resolution, $('firmwareVersion')?.innerText, $('batteryVoltage')?.innerText,
      c.mode && '最近确认模式 ' + c.mode, c.timeState?.(),
      c.tasks && root.TodoCalendar?.items && '本地待办 ' + root.TodoCalendar.items.length + ' 条',
      c.labels && root.CalendarAnnotations?.annotations && '本地标注 ' + root.CalendarAnnotations.annotations.length + ' 条',
      c.broadcastMs != null && '已存广播间隔 ' + c.broadcastMs + ' ms',
      c.idleSeconds != null && (c.idleSeconds ? '空闲 ' + c.idleSeconds + ' 秒断开' : '一直连接'),
      !online && '此固件不支持批量同步'
    ].filter(Boolean).join(' · ');
    for (const [id, enabled] of [['syncAnnual', c.lite || c.full], ['syncTasks', c.tasks], ['syncLabels', c.labels]]) {
      const input = $(id);
      input.disabled = locked || !enabled;
      if (!enabled) input.checked = false;
    }
    $('syncClockOnly').disabled = locked || $('syncAnnual').checked;
    button.disabled = locked || !['syncClockOnly', 'syncAnnual', 'syncTasks', 'syncLabels'].some(id => $(id).checked);
  }

  function sameBytes(a, b) {
    return b != null && a.length === b.length && a.every((v, i) => v === b[i]);
  }

  async function syncSelected() {
    if ($('syncSelected').disabled || running || connection.busy || !connection.ready) return;
    const c = connection, todo = root.TodoCalendar, labels = root.CalendarAnnotations;
    const tasks = $('syncTasks').checked, annotations = $('syncLabels').checked;
    const annual = $('syncAnnual').checked, clock = $('syncClockOnly').checked;
    const output = $('syncResult'), completed = [];
    const same = () => connection.ready && c.generation === connection.generation && c.deviceId === connection.deviceId;
    const report = message => {
      if (same()) output.textContent = [...completed, message].filter(Boolean).join(' · ');
    };
    let owner;
    const check = () => {
      if (!same()) throw new Error('连接已变化');
      root.DeviceOperations.assert(owner);
    };
    const plans = [];
    const verify = () => {
      check();
      for (const plan of plans) {
        if (!sameBytes(plan.bytes, plan.pack())) throw new Error(plan.title + '已修改，请重新比较');
      }
    };
    try {
      running = true;
      owner = root.DeviceOperations.begin('calendar-sync');
      syncControls();
      if (tasks) {
        const pack = () => { todo.assertEditorApplied(); return todo.packForDevice(); };
        if (!todo.items.length) throw new Error('本地待办为空，请取消勾选或单独清除');
        plans.push({ title: '待办', pack, bytes: pack(), count: todo.items.length,
          read: () => todo.usesInternalStorage() ? root.litePersonalRead(5, owner) : root.ExternalResourceInstaller.readTodo(owner),
          write: () => todo.save(owner) });
      }
      if (annotations) {
        const pack = () => {
          if (labels.draftState().editing) throw new Error('请先应用或取消正在编辑的标注');
          return labels.pack();
        };
        if (!labels.annotations.length) throw new Error('本地标注为空，请取消勾选或单独清除');
        plans.push({ title: '标注', pack, bytes: pack(), count: labels.annotations.length,
          read: async () => {
            const items = await labels.readDeviceAnnotations(owner);
            return items === false ? false : labels.pack(items, { preserveLegacyCorners: true });
          },
          write: () => labels.saveOperation(owner) });
      }
      const changes = [];
      for (const plan of plans) {
        report('正在核对' + plan.title);
        const saved = await plan.read();
        verify();
        if (saved !== null && !(saved instanceof Uint8Array)) throw new Error(plan.title + '回读失败');
        if (sameBytes(plan.bytes, saved)) completed.push(plan.title + '一致，已跳过');
        else changes.push(plan);
      }
      const summary = changes.map(p => p.title + ' ' + p.count + ' 条（替换设备清单）');
      if (annual) summary.unshift('校时并联网核对今年日历，按需补齐历法和替换休班表');
      else if (clock) summary.unshift('校准时间');
      if (summary.length && !root.confirm('同步至 ' + (c.name || '当前设备') + '？\n' + summary.join('\n'))) {
        report('已取消'); return;
      }
      verify();
      if (annual) {
        if (!await quickSync(owner)) throw new Error('日历未全部完成，请查看日历同步提示');
        completed.push('日历已核对');
      } else if (clock) {
        report('正在校时');
        if (!await c.syncClock(owner)) throw new Error('时间未确认');
        completed.push('时间已确认');
      }
      verify();
      for (const plan of changes) {
        report('正在写入' + plan.title);
        if (await plan.write() !== true) throw new Error(plan.title + '未确认，请查看对应页面');
        check();
        completed.push(plan.title + '已保存');
        verify();
      }
      report('核对完成');
    } catch (error) {
      report('已停止，' + error.message);
    } finally {
      if (owner) root.DeviceOperations.end(owner);
      running = false;
      controls();
    }
  }

  $('syncCenter')?.addEventListener('change', syncControls);
  $('syncCenter')?.addEventListener('toggle', syncControls);
  $('syncSelected')?.addEventListener('click', syncSelected);

  function controls() {
    syncControls();
    const quick = $('calendarQuickSync');
    if (quick) quick.disabled = !connection.ready || connection.busy || running ||
      !(connection.full || connection.lite);
    const button = $('syncCalendarData'), file = $('calendarDataFile'), backupButton = $('calendarDataBackup');
    const capacity = $('calendarDataCapacity'), selection = selectionYears();
    const limit = connection.liteCapacity ? liteYears(connection.liteCapacity) : null;
    const tooMany = limit !== null && selection?.count > limit;
    if (button) button.disabled = !selection || tooMany || !connection.ready || !(connection.saveLite || connection.full) || connection.busy || running;
    if (file) file.disabled = running || !!connection.busy;
    for (const field of yearFields()) if (field) field.disabled = !source || running || !!connection.busy;
    if (backupButton) backupButton.hidden = !backup || (connection.connected && backup.deviceId !== connection.deviceId);
    if (capacity) {
      const available = source ? `可选 ${source.year_min}–${source.year_max} 年。` : '';
      const selected = selection ? `已选 ${selection.count} 年。` : source ? '起始年须小于或等于结束年，且两者均在可选范围内。' : '';
      const storage = limit !== null ? `Lite 最多可保存 ${limit} 个连续年份。${tooMany ? '请缩短所选范围。' : ''}` : '';
      capacity.textContent = available + selected + storage;
    }
  }
  function updateConnection(next) {
    if (connection.generation !== next.generation || connection.deviceId !== next.deviceId) {
      if ($('syncResult')) {
        $('syncResult').textContent = running ? '连接已变化，请重新核对已写入的内容。' : '';
        for (const id of ['syncTasks', 'syncLabels', 'syncAnnual']) $(id).checked = false;
      }
      const summary = $('calendarQuickStatus');
      if (summary) summary.textContent = next.connected ? '同步今年的时间、农历节气和休班安排。' : '连接后可同步今年的日历数据。';
    }
    if (connection.generation !== next.generation || connection.ready !== next.ready) {
      const status = $('calendarDataStatus');
      if (status) status.textContent = !next.connected ? '连接设备后可同步。' : !next.ready ? '正在读取设备能力…' :
        next.lite && !next.saveLite ? '请安装支持历法同步的 0x21 Lite 固件。' :
        next.full ? 'Full 保留已有年份，按需补齐中间年份。' :
        next.saveLite ? '同步会替换 Lite 上次保存的历法覆盖表。' : '当前固件未提供历法同步。';
    }
    connection = next;
    controls();
  }
  async function loadSource() {
    const status = $('calendarDataSourceStatus'), version = ++sourceGeneration;
    const file = $('calendarDataFile').files[0];
    source = null;
    status.textContent = '';
    controls();
    try {
      if (file?.size > 65536) throw new Error('请选择不超过 64 KiB 的历法 JSON');
      const next = file ? validate(JSON.parse(await file.text())) : bundledData;
      if (version !== sourceGeneration) return;
      source = next;
      const fields = yearFields();
      fields.forEach((field, index) => {
        field.min = next.year_min;
        field.max = next.year_max;
        field.value = index === 0 ? next.year_min : next.year_max;
      });
    } catch (error) {
      if (version === sourceGeneration) status.textContent = error.message;
    } finally {
      if (version === sourceGeneration) controls();
    }
  }
  // Keep this shortcut independent of the manual file, range and holiday year.
  async function quickSync(parent = null) {
    if ((!parent && (running || connection.busy)) || !connection.ready || !(connection.full || connection.lite)) return;
    const year = Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date()));
    const status = $('calendarQuickStatus'), current = connection;
    if (!parent && !root.confirm('校准时间并核对 ' + year + ' 年农历、节气和中国休班安排？将联网查询，按需补齐缺失历法并替换旧年度表。不会修改待办或日期标注。')) return;
    const same = () => connection.ready && current.generation === connection.generation &&
      current.deviceId === connection.deviceId;
    const completed = [];
    const report = text => {
      if (same()) status.textContent = [...completed, text].filter(Boolean).join(' · ');
    };
    let owner;
    const check = () => {
      if (!same()) throw new Error('设备连接已变化');
      root.DeviceOperations.assert(owner);
    };
    running = true;
    try {
      owner = parent || root.DeviceOperations.begin('calendar-sync');
      report('正在校时');
      if (!await current.syncClock(owner)) throw new Error('时间未确认，请重试');
      check();
      completed.push('时间已确认');
      report('正在读取设备日历');
      const inventory = await current.readInventory(owner);
      check();
      if (!covers(bundledData, year)) throw new Error('网页没有今年的历法，请手动导入');
      if (inventory.covers(year) && inventory.differs(year))
        throw new Error('设备历法与网页不同，已保留，请手动核对');
      if (!inventory.covers(year)) {
        if (current.lite && (!current.saveLite || inventory.hasOverride))
          throw new Error('请手动核对 Lite 历法覆盖范围，原表已保留');
        report('正在补齐今年的农历节气');
        const data = selectYears(bundledData, year, year);
        if (current.lite) await current.saveLite(data, owner);
        else {
          await root.ConsoleUI.ensureLazyWorkspaceBundle();
          check();
          await root.ExternalResourceInstaller.saveCalendar(data, bundledData, owner, {
            confirmAdjacentYears: () => false,
            onBackup(bytes, info) {
              check();
              backup = { bytes, revision: info.revision, deviceId: current.deviceId };
              controls();
            }
          });
        }
        check();
        completed.push('农历节气已补齐');
      } else completed.push('农历节气已核对');
      if (inventory.holidayYear > year) {
        report('已保留 ' + inventory.holidayYear + ' 年休班安排');
        return true;
      }
      report('正在获取 ' + year + ' 年休班安排');
      const result = await root.ChinaHolidays.fetchYear(year);
      check();
      const table = root.ChinaHolidays.validateTable(result.table);
      if (table.year !== year) throw new Error('年度数据不匹配，请手动核对');
      if (!inventory.matchesHoliday(table)) {
        if (result.warnings?.length && !root.confirm(result.warnings.join(' ') + ' 仍要写入今年的休班安排吗？')) {
          report('未更改休班安排');
          return;
        }
        report('正在同步休班安排');
        const saved = await current.saveAnnual(table, owner);
        check();
        if (saved !== true && typeof saved?.changed !== 'boolean') throw new Error('年度表写入未确认');
      }
      report(year + ' 年休班安排已核对');
      return true;
    } catch (error) {
      report('未全部完成：' + error.message);
    } finally {
      if (!parent && owner) root.DeviceOperations.end(owner);
      if (!parent) running = false;
      controls();
    }
  }

  async function synchronize() {
    const selection = selectionYears();
    if (!selection || $('syncCalendarData')?.disabled) return;
    const available = source;
    const status = $('calendarDataStatus'), { generation, deviceId } = connection;
    running = true;
    controls();
    let owner;
    try {
      const data = selectYears(available, selection.min, selection.max);
      if (connection.full) await root.ConsoleUI.ensureLazyWorkspaceBundle();
      if (generation !== connection.generation || !connection.ready) throw new Error('设备连接已更换，请重新同步');
      owner = root.DeviceOperations.begin('calendar-sync');
      status.textContent = `正在同步 ${data.year_min}–${data.year_max} 年的农历与节气…`;
      const result = connection.saveLite ? await connection.saveLite(data, owner) :
        await root.ExternalResourceInstaller.saveCalendar(data, available, owner, {
          confirmAdjacentYears: years => root.confirm(`同步所选历法会更新设备已有的 ${years.join('、')} 年的部分农历日期。继续同步吗？`),
          progress: message => { if (generation === connection.generation) status.textContent = message; },
          onBackup: (bytes, info) => { backup = { bytes, revision: info.revision, deviceId }; controls(); },
        });
      if (generation === connection.generation) {
        const years = selection.min === selection.max ? selection.min : `${selection.min}–${selection.max}`;
        status.textContent = `${years} 年的农历与节气${result.changed ? '已同步并核验' : '已同步'}。` +
          (connection.full ? `设备现有历法覆盖 ${result.min}–${result.max} 年。` : '');
      }
    } catch (error) {
      if (generation === connection.generation) status.textContent = error.message;
    } finally {
      if (owner) root.DeviceOperations.end(owner);
      running = false;
      controls();
    }
  }

  for (const field of yearFields()) field?.addEventListener('input', controls);
  $('calendarDataFile')?.addEventListener('change', loadSource);
  $('calendarQuickSync')?.addEventListener('click', () => quickSync());
  $('syncCalendarData')?.addEventListener('click', synchronize);
  $('calendarDataBackup')?.addEventListener('click', () => {
    if (!backup) return;
    const url = URL.createObjectURL(new Blob([backup.bytes]));
    const link = root.document.createElement('a');
    link.href = url;
    link.download = `calendar-before-v${backup.revision}.ers`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const api = { validate, encodeLite, merge, updateConnection, liteInventory, fullInventory, availableYears };
  if (typeof module !== 'undefined' && module.exports) module.exports = { ...api, bundledData, selectYears, liteYears };
  else root.CalendarSync = api;
})(globalThis);
