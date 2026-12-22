// Browser-only planning. Every accepted event becomes an ordinary device record.
(function (root) {
  'use strict';
  const DAY = 86400;
  const TEMPLATE_KEY = 'epd.todo.templates.v1';
  const fail = message => { throw new Error(message); };
  const key = item => JSON.stringify([item.text, item.resident, item.start, item.end]);
  const description = (todo, item) => item.text + ' · ' + (item.resident ? '常驻' : todo.displayRange(item)) +
    (item.completed ? ' · 已完成' : '');

  function timed(todo, source) {
    const item = todo.normalizeItem({ ...source, id: 1, resident: false });
    for (const time of [item.start, item.end]) todo.parseTime(todo.formatTime(time));
    todo.assertReminderDuration([item]);
    return item;
  }

  function repeat(todo, source, frequency, count) {
    if (!['DAILY', 'WEEKLY', 'MONTHLY'].includes(frequency) ||
        !Number.isInteger(count) || count < 1 || count > todo.MAX_RECORDS) fail('重复总次数应为 1 至 32。');
    const first = timed(todo, source), events = [];
    const date = new Date(first.start * 1000);
    for (let n = 0; events.length < count; n++) {
      let start = first.start + n * DAY * (frequency === 'WEEKLY' ? 7 : 1);
      if (frequency === 'MONTHLY') {
        const next = new Date(date);
        next.setUTCMonth(date.getUTCMonth() + n);
        if (next.getUTCDate() !== date.getUTCDate()) continue;
        start = next.getTime() / 1000;
      }
      events.push(timed(todo, { ...first, start, end: start + (first.end - first.start) }));
    }
    return events;
  }

  function append(todo, events) {
    if (!todo.supportsTiming()) fail('当前设备仅支持常驻事项。');
    const keys = new Set(todo.items.map(key));
    const next = todo.items.slice();
    for (const source of events) {
      const item = timed(todo, source);
      if (keys.has(key(item))) continue;
      if (next.length >= todo.recordLimit()) fail('剩余 ' + Math.max(0, todo.recordLimit() - todo.items.length) + ' 个位置，请减少数量。未添加任何事项。');
      item.id = todo.nextId(next);
      next.push(item);
      keys.add(key(item));
    }
    const added = next.length - todo.items.length;
    if (!added) fail('没有可添加的新事项，请检查是否重复。');
    const usage = measure(todo, next);
    if (usage.overflow) fail(usage.hint + '。请减少事项或不同汉字，未添加任何事项。');
    todo.items = next;
    todo._filter = 'all';
    todo._selected.clear();
    const filter = todo.element('todoCalendarFilter');
    if (filter) filter.value = 'all';
    return added;
  }

  function shift(todo, days, minutes = 0, resident = false) {
    const offset = days * DAY + minutes * 60;
    if (!resident && (!Number.isInteger(days) || !Number.isInteger(minutes) ||
        Math.abs(days) > 3650 || Math.abs(minutes) > 1439 || !offset))
      fail('请填写有效偏移量，天数不超过 3650，分钟不超过 1439。');
    if (!resident && !todo.supportsTiming()) fail('当前设备仅支持常驻事项。');
    const ids = new Set(todo.selectedItems().filter(item => !item.resident).map(item => item.id));
    if (!ids.size) fail('请先选择定时事项。');
    if (ids.has(todo._editingId)) fail('请先完成或取消当前编辑。');
    const next = todo.items.map(item => {
      if (!ids.has(item.id)) return item;
      if (resident) return { ...item, resident: true, start: 0, end: 0 };
      const shifted = timed(todo, { ...item, start: item.start + offset, end: item.end + offset });
      return { ...shifted, id: item.id };
    });
    todo.items = next;
    todo.changed();
    return ids.size;
  }

  // The firmware uses local wall-clock seconds, including for floating ICS dates.
  // Resolve a named zone against the event date, then convert to browser local time.
  function icsTime(todo, field) {
    const match = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?$/.exec(field.value);
    if (!match) fail('日期格式不支持');
    const [, y,m,d,h,min,s,z] = match;
    const wall = todo.parseTime(y + '-' + m + '-' + d + 'T' + (h || '00') + ':' + (min || '00') + ':' + (s || '00'));
    const zone = /;TZID=([^;]+)/i.exec(field.params)?.[1].replace(/^"|"$/g, '');
    if (!h || (!zone && !z)) return { time: wall, day: !h };
    let utc = wall;
    if (zone) {
      if (z) fail('时区冲突');
      const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23',
        year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
      for (let n = 0; n < 4; n++) {
        const p = Object.fromEntries(fmt.formatToParts(new Date(utc * 1000)).map(x => [x.type, x.value]));
        const delta = wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
        if (!delta) break;
        if (n === 3) fail('夏令时切换时刻无效');
        utc += delta;
      }
    }
    return { time: todo.localNow(new Date(utc * 1000)), day: false };
  }

  function parseICS(todo, text) {
    if (text.length > 1048576) fail('日历文件不能超过 1 MiB。');
    const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
    if (!lines.some(line => /^BEGIN:VCALENDAR$/i.test(line))) fail('请选择有效的 ICS 日历。');
    if (lines.some(line => /^METHOD:CANCEL$/i.test(line))) fail('此日历为取消通知，未添加任何事项。');
    const events = [], skipped = [], seen = new Set(todo.items.map(key));
    // A detached exception may follow its master. Never resurrect a cancelled
    // occurrence by expanding the master before seeing the rest of the file.
    const records = [], exceptions = new Set();
    let fields, depth = 0, total = 0, duplicates = 0;
    function collect(f) {
      if (f.STATUS?.value.toUpperCase() === 'CANCELLED') fail('已取消');
      if (f.EXDATE || f.RDATE || f['RECURRENCE-ID'] || f.EXRULE || exceptions.has(f.UID?.value))
        fail('含重复例外，已跳过整组');
      if (!f.DTSTART || !f.SUMMARY) fail('缺少起始日期或标题');
      const start = icsTime(todo, f.DTSTART);
      let end;
      if (f.DTEND) {
        const stop = icsTime(todo, f.DTEND);
        if (stop.day !== start.day) fail('起止日期类型不一致');
        end = stop.time;
      } else if (f.DURATION) {
        const parts = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(f.DURATION.value);
        if (!parts) fail('不支持的时长');
        end = start.time + (Number(parts[1] || 0) * DAY + Number(parts[2] || 0) * 3600 +
          Number(parts[3] || 0) * 60 + Number(parts[4] || 0));
      } else end = start.time + (start.day ? DAY : 3600);
      const title = f.SUMMARY.value.replace(/\\([nN,;\\])/g, (_, c) => /[nN]/.test(c) ? ' ' : c);
      let frequency = 'DAILY', count = 1;
      if (f.RRULE) {
        const parts = f.RRULE.value.toUpperCase().split(';');
        if (!parts.every(p => /^(FREQ=(DAILY|WEEKLY|MONTHLY)|COUNT=\d+|INTERVAL=1)$/.test(p)) ||
            /TZID=/i.test(f.DTSTART.params) || f.DTSTART.value.endsWith('Z')) fail('复杂或带时区重复规则');
        const rule = Object.fromEntries(parts.map(p => p.split('=')));
        frequency = rule.FREQ; count = Number(rule.COUNT);
      }
      return repeat(todo, { text: title, start: start.time, end, completed: false }, frequency, count);
    }
    for (const line of lines) {
      if (/^BEGIN:VEVENT$/i.test(line)) {
        if (fields || ++total > 512) fail('日历结构无效或超过 512 个事件。');
        fields = Object.create(null); depth = 0;
      } else if (fields && /^END:VEVENT$/i.test(line)) {
        if (depth !== 0) fail('日历事件结构不完整。');
        if (fields['RECURRENCE-ID'] && fields.UID?.value) exceptions.add(fields.UID.value);
        records.push(fields);
        fields = null;
      } else if (fields && /^BEGIN:/i.test(line)) depth++;
      else if (fields && /^END:/i.test(line)) depth--;
      else if (fields && !depth) {
        const sep = line.indexOf(':');
        if (sep < 1) continue;
        const params = line.slice(0, sep);
        fields[params.split(';')[0].toUpperCase()] = { params, value: line.slice(sep + 1) };
      }
    }
    if (fields || !total || !lines.some(line => /^END:VCALENDAR$/i.test(line))) fail('没有完整的日历事件。');
    for (const [index, record] of records.entries()) {
      let batch;
      try { batch = collect(record); }
      catch (error) { skipped.push('第 ' + (index + 1) + ' 项 · ' + error.message); continue; }
      for (const item of batch) {
        if (seen.has(key(item))) { duplicates++; continue; }
        if (events.length >= 512) fail('展开后超过 512 项，请拆分日历。');
        seen.add(key(item)); events.push(item);
      }
    }
    return { events, skipped, duplicates };
  }

  function difference(todo, device, draft) {
    const before = new Map(device.items.map(item => [item.id, item]));
    const lines = [];
    for (const item of draft.items) {
      const old = before.get(item.id);
      if (!old) lines.push('新增 · ' + description(todo, item));
      else if (key(old) !== key(item) || old.completed !== item.completed)
        lines.push('修改 · ' + description(todo, old) + ' → ' + description(todo, item));
      before.delete(item.id);
    }
    for (const old of before.values()) lines.push('删除 · ' + description(todo, old));
    const format = value => typeof value === 'boolean' ? (value ? '开' : '关') : String(value);
    for (const [field, label] of Object.entries({ limit: '显示条数', leadMinutes: '提前分钟', retainMinutes: '保留分钟',
      fontSize: '字号', fontFamily: '字体', fontBold: '加粗', fontItalic: '斜体' })) {
      const fallback = field === 'fontBold' || field === 'fontItalic' ? false : '';
      const old = device[field] ?? fallback, next = draft[field] ?? fallback;
      if (old !== next) lines.push(label + ' · ' + (format(old) || '默认') + ' → ' + (format(next) || '默认'));
    }
    return lines;
  }

  async function compareDevice(todo, output) {
    if (!todo.requireDevice()) return;
    todo.assertEditorApplied();
    const overflow = todo.liteOverflowMessage();
    if (overflow) fail(overflow);
    const revision = todo._revision, device = todo.deviceId();
    todo._comparison = null;
    output.textContent = '正在读取设备清单…';
    const result = await todo.deviceTask(async owner => {
      try {
        const lite = todo.usesInternalStorage();
        const bytes = lite ? await root.litePersonalRead(5, owner) : await root.ExternalResourceInstaller.readTodo(owner);
        todo.assertOwner(owner);
        if (device !== todo.deviceId() || revision !== todo._revision) fail('设备或草稿已变化，请重新比较。');
        const draft = todo.unpack(todo.packForDevice());
        const lines = difference(todo, bytes === null ? { ...draft, items: [] } : todo.unpack(bytes), draft);
        output.textContent = (bytes === null ? '设备尚无待办记录，将写入当前设置。' : '本次读取结果') +
          '\n' + (lines.join('\n') || (bytes === null ? '本地清单为空。' : '清单及显示参数无差异。'));
        todo._comparison = { revision, device };
      } catch (error) {
        output.textContent = todo.ownerCurrent(owner) ? error.message : '连接已变化，请重新比较。';
      }
    });
    if (result === false) output.textContent = '设备忙，请稍后重试。';
  }

  function glyphSummary(codes) {
    const chars = [...new Set(codes.map(code => String.fromCodePoint(code)))];
    return chars.length + ' 个字模' + (chars.length ? '（' + chars.slice(0, 12).join('') + (chars.length > 12 ? '…' : '') + '）' : '');
  }

  function capacity(todo, items) { return measure(todo, items).hint; }

  function measure(todo, items) {
    const limit = todo.recordLimit();
    const remaining = limit - items.length;
    const hint = items.length + ' / ' + limit + ' 条 · ' + (remaining < 0 ? '超出 ' + -remaining : '剩余 ' + remaining) + ' 条';
    if (remaining < 0) return { hint, overflow: true };
    // Previews may include candidate rows without final IDs.
    items = items.map((item, i) => ({ ...item, id: i + 1 }));
    if (!todo.usesInternalStorage()) {
      return { hint: hint + ' · 清单 ' + todo.packForDevice(items).length + ' B（不含字库）' };
    }
    if (root.deviceSupportsLiteTodoFontUpload?.() || !root.liteTodoEstimate) return { hint };
    const texts = items.map(item => item.text);
    const estimate = root.liteTodoEstimate(todo.packForDevice(items), texts);
    const codes = root.litePersonalCodepoints?.(texts);
    return { overflow: estimate.bytes > estimate.max, hint: hint + ' · ' + estimate.bytes + ' / ' + estimate.max + ' B' +
      (estimate.bytes > estimate.max ? '，超出 ' + (estimate.bytes - estimate.max) + ' B' : '') +
      (codes ? ' · 需附带 ' + glyphSummary(codes) : '') };
  }

  function init(todo) {
    const $ = id => todo.element(id);
    if (!$('todoPlanner')) return;
    const bind = (id, event, action) => $(id).addEventListener(event, async e => {
      try { await action(e); }
      catch (error) { todo.report(error.message, true); }
    });
    const click = (id, action) => bind(id, 'click', action);
    function formItem() {
      if (todo._composing) fail('请先完成文字输入。');
      return todo.normalizeItem({ id: 1, text: todo.value('todoCalendarText'),
        start: todo.value('todoCalendarStart'), end: todo.value('todoCalendarEnd'),
        resident: todo.checked('todoCalendarResident'), completed: todo.checked('todoCalendarCompleted') });
    }
    function series() {
      const item = formItem();
      if (item.resident || todo._editingId !== null || !todo.supportsTiming()) fail('请使用新增定时事项表单。');
      const count = Number(todo.value('todoRepeatCount'));
      if (count < 2) fail('重复总次数至少为 2。');
      return repeat(todo, item, todo.value('todoRepeatFrequency'), count);
    }
    function previewSeries() {
      const hint = $('todoRepeatHint');
      if (!$('todoRepeat').open) return;
      try {
        const items = series();
        const seen = new Set(todo.items.map(key));
        const fresh = items.filter(item => !seen.has(key(item)));
        const usage = measure(todo, todo.items.concat(fresh));
        $('todoRepeatAdd').disabled = !fresh.length || !!usage.overflow;
        hint.textContent = '预计新增 ' + fresh.length + ' 项 · ' + usage.hint +
          '\n' + items.map(item => todo.displayRange(item)).join('\n');
      } catch (error) { $('todoRepeatAdd').disabled = true; hint.textContent = error.message; }
    }
    bind('todoRepeat', 'toggle', previewSeries);
    bind('todoRepeatFrequency', 'change', previewSeries);
    bind('todoRepeatCount', 'input', previewSeries);
    bind('todoRepeatCount', 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); previewSeries(); } });
    click('todoRepeatAdd', () => {
      const items = series();
      const count = append(todo, items);
      $('todoRepeat').open = false;
      todo.resetEditor(false); todo.changed();
      todo.report('已加入 ' + count + ' 项，跳过重复 ' + (items.length - count) + ' 项。每项可独立编辑。');
    });

    function templates() {
      const entries = JSON.parse(root.localStorage.getItem(TEMPLATE_KEY) || '[]');
      if (!Array.isArray(entries)) fail('本地模板格式无效。');
      return entries;
    }
    function renderTemplates() {
      const list = $('todoTemplateList');
      list.replaceChildren();
      for (const [index, item] of templates().entries()) {
        const row = todo.append(list, 'div', '', 'todo-template-row');
        const start = Math.floor(todo.localNow() / DAY) * DAY + item.offset;
        const use = todo.append(row, 'button', item.text + ' · ' + (item.resident ? '常驻' :
          todo.displayTime(start).slice(11)), 'secondary');
        use.type = 'button';
        use.onclick = () => {
          if (!item.resident && !todo.supportsTiming()) return todo.report('当前设备不支持定时事项。', true);
          if (todo._editingId !== null) return todo.report('请先完成或取消当前编辑。', true);
          if (todo.hasPendingEditor() && !root.confirm('用模板替换当前未提交的表单？')) return;
          todo.resetEditor(false);
          $('todoCalendarText').value = item.text;
          $('todoCalendarResident').checked = item.resident;
          if (!item.resident) {
            const today = Math.floor(todo.localNow() / DAY) * DAY + item.offset;
            $('todoCalendarStart').value = todo.formatTime(today);
            $('todoCalendarEnd').value = todo.formatTime(today + item.duration);
          }
          todo.editorChanged();
          $('todoCalendarText').focus();
        };
        const remove = todo.append(row, 'button', '移除', 'secondary');
        remove.type = 'button';
        remove.onclick = () => {
          try {
            const entries = templates();
            if (JSON.stringify(entries[index]) !== JSON.stringify(item)) return renderTemplates();
            entries.splice(index, 1);
            root.localStorage.setItem(TEMPLATE_KEY, JSON.stringify(entries));
            renderTemplates();
          } catch (_) { todo.report('浏览器无法移除模板。', true); }
        };
      }
    }
    bind('todoTemplates', 'toggle', () => { if ($('todoTemplates').open) renderTemplates(); });
    click('todoSaveTemplate', () => {
      const item = formItem();
      todo.assertReminderDuration([item]);
      const entry = { text: item.text, resident: item.resident, offset: item.start % DAY, duration: item.end - item.start };
      const entries = templates();
      if (entries.some(old => JSON.stringify(old) === JSON.stringify(entry))) fail('已有相同模板。');
      if (entries.length >= 12) fail('已保存 12 个模板，请先移除不需要的模板。');
      root.localStorage.setItem(TEMPLATE_KEY, JSON.stringify([...entries, entry]));
      renderTemplates();
      todo.report('模板已保存在此浏览器。');
    });
    click('todoBatchShift', () => {
      const count = shift(todo, Number(todo.value('todoShiftDays')), Number(todo.value('todoShiftMinutes')));
      todo.report('已调整 ' + count + ' 条定时事项，常驻事项不变。');
    });

    click('todoBatchResident', () => {
      if (!root.confirm('将选中的定时事项改为常驻？原有触发和截止时间将清除。')) return;
      const count = shift(todo, 0, 0, true);
      todo.report('已将 ' + count + ' 条定时事项改为常驻。');
    });

    let pending = [], token = 0;
    function previewImport() {
      if (!pending.length) return;
      const seen = new Set(todo.items.map(key));
      const selected = pending.filter(row => row.check.checked).map(row => row.item);
      const fresh = selected.filter(item => !seen.has(key(item)));
      const usage = measure(todo, todo.items.concat(fresh));
      $('todoIcsApply').disabled = !fresh.length || !!usage.overflow || !todo.supportsTiming();
      $('todoIcsUsage').textContent = !todo.supportsTiming() ? '当前设备不支持定时事项。' :
        '已选 ' + selected.length + ' 项 · 预计新增 ' + fresh.length + ' 项 · ' + usage.hint;
    }
    bind('todoIcsRows', 'change', previewImport);
    bind('todoIcsFile', 'change', async event => {
      const input = event.target, file = input.files?.[0];
      if (!file) return;
      const generation = ++token, revision = todo._revision;
      pending = [];
      $('todoIcsUsage').textContent = '';
      input.value = '';
      $('todoIcsRows').replaceChildren();
      $('todoIcsApply').disabled = true;
      $('todoIcsSummary').textContent = '';
      if (file.size > 1048576) fail('日历文件不能超过 1 MiB。');
      const text = await file.text();
      if (generation !== token) return;
      if (revision !== todo._revision) fail('读取期间草稿已变化，请重新选择文件。');
      const result = parseICS(todo, text);
      $('todoIcsSummary').textContent = '可选 ' + result.events.length + ' 项 · 重复 ' + result.duplicates +
        ' 项 · 跳过 ' + result.skipped.length + ' 项\n' + result.skipped.join('\n');
      const free = todo.recordLimit() - todo.items.length;
      pending = result.events.map((item, index) => {
        const label = todo.append($('todoIcsRows'), 'label', '');
        const check = todo.append(label, 'input', '');
        check.type = 'checkbox'; check.checked = index < free;
        todo.append(label, 'span', description(todo, item));
        return { item, check };
      });
      previewImport();
    });
    click('todoIcsApply', () => {
      const selection = pending.filter(row => row.check.checked).map(row => row.item);
      if (!selection.length) fail('请勾选要追加的事件。');
      const added = append(todo, selection);
      pending = [];
      $('todoIcsUsage').textContent = '';
      todo.changed();
      $('todoIcsRows').replaceChildren();
      $('todoIcsApply').disabled = true;
      $('todoIcsSummary').textContent = '已追加 ' + added + ' 项到本地草稿。';
      todo.report('已追加 ' + added + ' 项到清单，未写入设备。');
    });
    click('todoCompare', () => compareDevice(todo, $('todoComparison')));
    todo._refreshPlanner = () => {
      $('todoRepeat').hidden = !todo.supportsTiming() || todo.checked('todoCalendarResident') || todo._editingId !== null;
      previewSeries();
      previewImport();
      const result = todo._comparison;
      if (result && (result.revision !== todo._revision || result.device !== todo.deviceId())) {
        $('todoComparison').textContent = '清单或设备已变化，请重新比较。';
        todo._comparison = null;
      }
    };
  }

  const api = { repeat, append, shift, parseICS, difference, compareDevice, capacity, glyphSummary, init };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TodoPlanner = api;
})(globalThis);
