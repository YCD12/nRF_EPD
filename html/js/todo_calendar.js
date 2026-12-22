(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const builder = node ? require('./resource_builder.js') : root.EPDResourceBuilder;
  const store = node ? require('./resource_store.js') : root.EPDResourceStore;
  const uiModel = node ? require('./ui_tools/ui_model.js') : root.EPDUIModel;
  const firmwarePolicy = node ? require('./main.js') : root.EpdFirmwarePolicy;
  const defaultLayout = uiModel.defaults();
  const SYNC_KEY_PREFIX = 'epd_todo_calendar_confirmed_v1:';
  const MIN_REMINDER_SECONDS = 60;

  // Times are seconds on the device's local wall clock, as used by SYNC_TIME.
  // They are intentionally independent of the browser's UTC offset.
  const TodoCalendar = {
    MAGIC: 0x4f444f54,
    VERSION: 1,
    get MIN_VERSION() { return firmwarePolicy.newWebMinVersion; },
    get FULL_MIN_VERSION() { return firmwarePolicy.newWebMinVersion; },
    get TYPOGRAPHY_MIN_VERSION() { return firmwarePolicy.newWebMinVersion; },
    get TIMING_MIN_VERSION() { return firmwarePolicy.newWebMinVersion; },
    FONT_SIZES: [9, 12, 16, 20, 24, 32],
    HEADER_SIZE: 16,
    RECORD_SIZE: 80,
    MAX_RECORDS: 32,
    MAX_TEXT_BYTES: 64,
    STORAGE_KEY: 'epd_todo_calendar_v1',
    items: [],
    limit: 5,
    fontSize: 12,
    fontFamily: '',
    fontBold: false,
    fontItalic: false,
    leadMinutes: 10,
    retainMinutes: 5,
    previewMode: 4,
    _editingId: null,
    _revision: 0,
    _draftGeneration: 0,
    _hasListDraft: false,
    _memoryConfirmations: new Map(),
    _initialized: false,
    _composing: false,
    _importToken: 0,
    _temperature: null,
    _batchMode: false,
    _selected: new Set(),
    _filter: 'all',
    _liteWorkspaceWidth: 0,
    _residentBeforeCompact: null,
    _liteStorageError: null,
    _liteBase: null,
    _liteDeviceConflict: null,

    element(id) { return typeof document === 'undefined' ? null : document.getElementById(id); },
    minimumFirmwareLabel() { return `0x${firmwarePolicy.newWebMinVersion.toString(16).toUpperCase()}`; },
    value(id, fallback = '') { const input = this.element(id); return input ? input.value : fallback; },
    checked(id) { return !!this.element(id)?.checked; },
    report(message, error = false) {
      const status = this.element('todoCalendarStatus');
      if (status) { status.textContent = message; status.classList.toggle('error', error); }
      if (typeof addLog === 'function') addLog(message);
    },
    textByteLength(text) { return new TextEncoder().encode(text).length; },
    normalizeFontFamily(value = '') {
      if (typeof value !== 'string') throw new Error('待办字体类型必须是字体名称');
      const family = value.trim();
      if (family && (this.textByteLength(family) > 64 || !/^[\p{L}\p{N}\p{Zs}_.-]+$/u.test(family)))
        throw new Error('待办字体名称无效，请选择列表中的字体');
      return family;
    },
    assertText(text) {
      if (typeof text !== 'string') throw new Error('待办内容必须是文字');
      const normalized = text.trim();
      if (!normalized) throw new Error('请填写待办事项');
      if (/\p{Cf}/u.test(text)) throw new Error('暂不支持不可见格式字符，请使用基本平面文字');
      if (this.textByteLength(normalized) > this.MAX_TEXT_BYTES)
        throw new Error('每项最多 64 个 UTF-8 字节（中文通常最多 21 字）');
      for (const ch of text) {
        const code = ch.codePointAt(0);
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code > 0xffff ||
            (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff)
          throw new Error('暂不支持表情、扩展平面文字或控制字符，请使用基本平面文字');
      }
      return normalized;
    },
    localNow(date = new Date()) {
      return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(),
        date.getHours(), date.getMinutes(), date.getSeconds()) / 1000);
    },
    parseTime(value) {
      if (typeof value === 'number') {
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
          throw new Error('时间超出设备支持范围');
        return value;
      }
      const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
      if (!match) throw new Error('请填写完整的触发时间和截止时间');
      const [year, month, day, hour, minute, second] = match.slice(1).map(part => Number(part || 0));
      if (year < 2000 || year > 2099) throw new Error('日期范围为 2000 至 2099 年');
      const millis = Date.UTC(year, month - 1, day, hour, minute, second);
      const date = new Date(millis);
      if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
          date.getUTCDate() !== day || date.getUTCHours() !== hour ||
          date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second)
        throw new Error('时间或日期无效');
      return Math.floor(millis / 1000);
    },
    formatTime(seconds) {
      if (seconds === null || seconds === undefined || seconds === '') return '';
      const date = new Date(seconds * 1000), pad = value => String(value).padStart(2, '0');
      return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
    },
    displayTime(seconds) { return this.formatTime(seconds).replace('T', ' ').replace(/:00$/, ''); },
    displayRange(item) {
      const start = this.displayTime(item.start), end = this.displayTime(item.end);
      return `${start} → ${start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end}`;
    },
    normalizeItem(item) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('待办记录格式无效');
      if (!Number.isInteger(item.id) || item.id < 1 || item.id > 0xffffffff) throw new Error('待办 ID 无效');
      if (typeof item.resident !== 'boolean' || typeof item.completed !== 'boolean') throw new Error('待办状态无效');
      const text = this.assertText(item.text);
      const start = item.resident ? 0 : this.parseTime(item.start);
      const end = item.resident ? 0 : this.parseTime(item.end);
      if (!item.resident && end <= start) throw new Error('截止时间必须晚于触发时间');
      return { id: item.id, start, end, resident: item.resident, completed: item.completed, text };
    },
    normalizeConfig(config) {
      if (!config || typeof config !== 'object' || !Array.isArray(config.items)) throw new Error('待办配置格式无效');
      if (!Number.isInteger(config.limit) || config.limit < 1 || config.limit > 8) throw new Error('屏幕显示数量应为 1 至 8');
      if (!this.FONT_SIZES.includes(config.fontSize)) throw new Error('待办字号应为 9、12、16、20、24 或 32');
      for (const field of ['fontBold', 'fontItalic'])
        if (config[field] !== undefined && typeof config[field] !== 'boolean') throw new Error('待办字形设置应为开关');
      const leadMinutes = config.leadMinutes === undefined ? 10 : config.leadMinutes;
      const retainMinutes = config.retainMinutes === undefined ? 5 : config.retainMinutes;
      for (const value of [leadMinutes, retainMinutes])
        if (!Number.isInteger(value) || value < 0 || value > 1440) throw new Error('显示提前时间和过期保留时间应为 0 至 1440 分钟');
      if (config.items.length > this.MAX_RECORDS) throw new Error('最多保存 32 条待办事项');
      const items = config.items.map(item => this.normalizeItem(item));
      if (new Set(items.map(item => item.id)).size !== items.length) throw new Error('待办 ID 重复');
      const normalized = { items, limit: config.limit, fontSize: config.fontSize, leadMinutes, retainMinutes };
      for (const field of ['fontBold', 'fontItalic']) if (config[field] !== undefined) normalized[field] = config[field];
      return normalized;
    },
    usesTypography(config = this) { return config.fontSize > 12 || config.fontBold === true || config.fontItalic === true; },
    maxVisible(config = this, model = { ui: config.ui || defaultLayout }) {
      const extended = this.usesTypography(config);
      const slot = config.fontSize === 9 ? 0 : 1;
      const height = extended ? builder.todoFontGeometry(config.fontSize)[1] :
        model.fonts?.[slot]?.[10] ?? (slot === 0 ? 12 : 16);
      return uiModel.todoCapacity(model.ui, height, extended || height > 16);
    },
    assertCapacity(config, model) {
      const maximum = this.maxVisible(config, model);
      if (config.limit > maximum) throw new Error(`设备当前布局和字库最多显示 ${maximum} 项，请调整字号或显示数量`);
    },
    compare(a, b) {
      return Number(b.resident) - Number(a.resident) || a.start - b.start || a.end - b.end || a.id - b.id;
    },
    phase(item, now = this.localNow()) {
      if (item.completed) return 'hidden';
      if (item.resident) return 'resident';
      if (now < Math.max(0, item.start - this.leadMinutes * 60)) return 'hidden';
      if (now < item.start) return 'upcoming';
      if (now < item.end) return 'active';
      return now - item.end < this.retainMinutes * 60 ? 'expired' : 'hidden';
    },
    activeItems(now = this.localNow()) {
      const timing = this.supportsTiming();
      return this.items.filter(item => (timing || item.resident) && this.phase(item, now) !== 'hidden')
        .sort((a, b) => this.compare(a, b));
    },
    visibleItems(now = this.localNow()) { return this.activeItems(now).slice(0, this.limit); },
    listCounts() {
      return { remaining: this.items.filter(item => !item.completed).length, total: this.items.length };
    },
    supportsTodoCounts() {
      return this.usesInternalStorage() ? root.deviceSupportsLiteTodoCounts?.() === true :
        root.ExternalResourceInstaller?.supportsTodoCounts?.() === true;
    },
    dailyCount(now = this.localNow()) {
      const dayStart = Math.floor(now / 86400) * 86400, dayEnd = dayStart + 86400;
      return this.items.filter(item => !item.completed &&
        (item.resident || (Math.max(0, item.start - this.leadMinutes * 60) < dayEnd && item.end + this.retainMinutes * 60 > dayStart))).length;
    },
    setTemperature(value) {
      this._temperature = Number.isInteger(value) && value >= -128 && value <= 127 ? value : null;
      this.renderHeader(this.previewNow()); this.renderResourcePreview(this.previewNow());
    },
    renderHeader(now) {
      const title = this.element('todoCalendarPreviewTitle'), total = this.dailyCount(now), current = this.visibleItems(now).length;
      const counts = this.supportsTodoCounts() ? this.listCounts() : null;
      const label = this.element('todoCalendarPreviewLabel');
      if (label) label.textContent = counts ? `TODO ${counts.remaining}/${counts.total}` : 'TODO';
      if (title) {
        title.textContent = counts ? `TODO ${counts.remaining}/${counts.total}` : `TODO ${current}/${total}`;
        const summary = `当前显示 ${current} 项，当天未完成待办总数 ${total}`;
        title.setAttribute('aria-label', counts ? `剩余 ${counts.remaining} 项，总计 ${counts.total} 项。${summary}` : summary);
      }
      const shown = this.element('todoCalendarPreviewShown'), daily = this.element('todoCalendarPreviewDaily');
      if (shown) shown.textContent = String(current);
      if (daily) daily.textContent = String(total);
      const temperature = this.element('todoCalendarPreviewTemperature');
      if (temperature) {
        const number = temperature.querySelector?.('.todo-calendar-temperature-value');
        if (number) number.textContent = this._temperature === null ? '—' : String(this._temperature);
        else temperature.textContent = this._temperature === null ? '—℃' : `${this._temperature}℃`;
        temperature.setAttribute('aria-label', this._temperature === null ? '设备温度未知' : `设备温度 ${this._temperature} 摄氏度`);
      }
    },
    nextId(items = this.items) {
      const used = new Set(items.map(item => item.id));
      let candidate = Math.max(0, ...used) + 1;
      if (candidate <= 0xffffffff) return candidate;
      candidate = 1;
      while (used.has(candidate)) ++candidate;
      return candidate;
    },
    pack(config = this) {
      const normalized = this.normalizeConfig(config);
      const items = normalized.items.slice().sort((a, b) => this.compare(a, b));
      const family = this.normalizeFontFamily(config.fontFamily), familyBytes = new TextEncoder().encode(family);
      const typography = this.usesTypography(normalized), trailer = this.HEADER_SIZE + items.length * this.RECORD_SIZE;
      const bytes = new Uint8Array(trailer + 5 + familyBytes.length);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, this.MAGIC, true);
      bytes[4] = 4; bytes[5] = this.RECORD_SIZE;
      view.setUint16(6, items.length, true);
      bytes[8] = normalized.limit; bytes[9] = normalized.fontSize;
      if (family || typography) {
        bytes[10] = 3; bytes[11] = familyBytes.length;
        view.setUint32(12, typography ? builder.todoFontKey(family, normalized.fontSize, !!normalized.fontBold, !!normalized.fontItalic)
          : builder.fontKey(family, normalized.fontSize === 9 ? 0 : 1), true);
      }
      bytes[trailer] = Number(!!normalized.fontBold) | (Number(!!normalized.fontItalic) << 1);
      view.setUint16(trailer + 1, normalized.leadMinutes, true);
      view.setUint16(trailer + 3, normalized.retainMinutes, true);
      bytes.set(familyBytes, trailer + 5);
      items.forEach((item, index) => {
        const offset = this.HEADER_SIZE + index * this.RECORD_SIZE;
        const text = new TextEncoder().encode(item.text);
        view.setUint32(offset, item.id, true);
        view.setUint32(offset + 4, item.start, true);
        view.setUint32(offset + 8, item.end, true);
        bytes[offset + 12] = Number(item.resident) | (Number(item.completed) << 1);
        bytes[offset + 13] = text.length;
        bytes.set(text, offset + 14);
      });
      return bytes;
    },
    unpack(input) {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
      if (bytes.length < this.HEADER_SIZE) throw new Error('待办数据不完整');
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const timed = bytes[4] === 4, styled = bytes[4] === 3 || timed;
      const custom = timed ? bytes[10] === 3 : bytes[4] === 2 || bytes[4] === 3;
      if (view.getUint32(0, true) !== this.MAGIC || ![1, 2, 3, 4].includes(bytes[4]) || bytes[5] !== this.RECORD_SIZE)
        throw new Error('待办数据版本或格式无效');
      const count = view.getUint16(6, true);
      const trailer = this.HEADER_SIZE + count * this.RECORD_SIZE;
      const tailSize = timed ? 5 : styled ? 1 : 0;
      if (count > this.MAX_RECORDS || bytes.length !== trailer + (custom ? bytes[11] : 0) + tailSize ||
          (custom ? bytes[10] !== 3 || (bytes[4] === 2 && !bytes[11]) || bytes[11] > 64 || !view.getUint32(12, true) : bytes.subarray(10, 16).some(value => value !== 0)) ||
          (!styled && bytes[9] !== 9 && bytes[9] !== 12) || (styled && (bytes[trailer] & ~3)))
        throw new Error('待办数据长度或保留字段无效');
      const items = [];
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      for (let index = 0; index < count; ++index) {
        const offset = this.HEADER_SIZE + index * this.RECORD_SIZE, flags = bytes[offset + 12], length = bytes[offset + 13];
        if (flags & ~3 || !length || length > this.MAX_TEXT_BYTES ||
            bytes.subarray(offset + 14 + length, offset + this.RECORD_SIZE).some(value => value !== 0))
          throw new Error('待办记录状态或文字长度无效');
        const start = view.getUint32(offset + 4, true), end = view.getUint32(offset + 8, true);
        if ((flags & 1) && (start || end)) throw new Error('常驻待办时间应为零');
        const text = decoder.decode(bytes.subarray(offset + 14, offset + 14 + length));
        if (text !== this.assertText(text)) throw new Error('待办文字格式无效');
        items.push({ id: view.getUint32(offset, true), start, end, resident: !!(flags & 1), completed: !!(flags & 2), text });
      }
      const style = styled ? { fontBold: !!(bytes[trailer] & 1), fontItalic: !!(bytes[trailer] & 2) } : {};
      const config = this.normalizeConfig({ items, limit: bytes[8], fontSize: bytes[9], ...style,
        leadMinutes: timed ? view.getUint16(trailer + 1, true) : 0, retainMinutes: timed ? view.getUint16(trailer + 3, true) : 0 });
      const typography = this.usesTypography(config);
      if (bytes[4] === 3 && !typography) throw new Error('待办字形版本与设置不符');
      if (timed && typography && !custom) throw new Error('待办字形缺少专用字库');
      if (custom) {
        const family = decoder.decode(bytes.subarray(trailer + tailSize));
        config.fontFamily = this.normalizeFontFamily(family);
        if (timed && !typography && !family) throw new Error('待办字体类型与字库设置不符');
        const key = typography ? builder.todoFontKey(family, config.fontSize, config.fontBold, config.fontItalic)
          : builder.fontKey(family, config.fontSize === 9 ? 0 : 1);
        if (family !== config.fontFamily || key !== view.getUint32(12, true))
          throw new Error('待办字体名称或标识无效');
      }
      return config;
    },
    fontRequests(source = this, layout = source.ui || defaultLayout) {
      const config = this.normalizeConfig(source);
      const ui = uiModel.migrate(layout);
      const ellipsis=[...new Set(ui.components.filter(c=>c.kind===6).map(c=>c.text[2]))].join('');
      const text = config.items.map(item => item.text).join('');
      const fontFamily = this.normalizeFontFamily(source.fontFamily);
      // Match the firmware's three-dot truncation marker, including its glyph.
      if (this.usesTypography(config)) return [{ slot: 3, sourceSlot: config.fontSize === 9 ? 0 : 1, text: ' ' + ellipsis + text,
        fontFamily, fontSize: config.fontSize, fontBold: !!config.fontBold, fontItalic: !!config.fontItalic }];
      if (fontFamily) return [{ slot: 3, sourceSlot: config.fontSize === 9 ? 0 : 1, text: ' ' + ellipsis + text, fontFamily }];
      return text ? [{ slot: config.fontSize === 9 ? 0 : 1, text: ellipsis + text }] : [];
    },
    changed() {
      ++this._revision;
      this._hasListDraft = true;
      this.persist(); this.render();
    },
    deviceId() {
      return typeof bleDevice === 'undefined' ? '' : bleDevice?.id || '';
    },
    fingerprint(bytes = this.pack()) {
      return `${bytes.length}:${store.crc32(bytes)}`;
    },
    rememberDeviceSync(deviceId, fingerprint) {
      if (!deviceId) return;
      const key = SYNC_KEY_PREFIX + deviceId;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(key, fingerprint);
          this._memoryConfirmations.delete(key);
          return;
        }
      } catch (_) {}
      this._memoryConfirmations.set(key, fingerprint);
    },
    confirmedFingerprint(deviceId) {
      if (!deviceId) return null;
      const key = SYNC_KEY_PREFIX + deviceId;
      if (this._memoryConfirmations.has(key)) return this._memoryConfirmations.get(key);
      try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); }
      catch (_) { return null; }
    },
    hasUnsavedChanges() {
      if (!this._hasListDraft) return false;
      const confirmed = this.confirmedFingerprint(this.deviceId());
      return !confirmed || confirmed !== this.fingerprint(this.packForDevice());
    },
    updateUnsavedBadge() {
      const badge = this.element('todoUnsavedBadge');
      if (badge) badge.hidden = !this.hasUnsavedChanges();
    },
    persist() {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(this.STORAGE_KEY, JSON.stringify({
          version: this.VERSION, items: this.items, limit: this.limit, fontSize: this.fontSize, fontFamily: this.fontFamily,
          fontBold: this.fontBold, fontItalic: this.fontItalic, leadMinutes: this.leadMinutes, retainMinutes: this.retainMinutes, previewMode: this.previewMode,
          hasListDraft: this._hasListDraft,
          liteBase: this._liteBase,
          editor: { id: this._editingId, text: this.value('todoCalendarText'), start: this.value('todoCalendarStart'),
            end: this.value('todoCalendarEnd'), resident: this._residentBeforeCompact ?? this.checked('todoCalendarResident'),
            completed: this.checked('todoCalendarCompleted') },
        }));
      } catch (_) { this.report('浏览器无法保存本地草稿，请导出备份；设备保存仍可使用。', true); }
      this.updateUnsavedBadge();
    },
    loadLocal() {
      try {
        if (typeof localStorage === 'undefined') return;
        const raw = localStorage.getItem(this.STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed.version !== this.VERSION) throw new Error('草稿版本无效');
        const config = this.normalizeConfig(parsed), fontFamily = this.normalizeFontFamily(parsed.fontFamily);
        Object.assign(this, config, { fontFamily, fontBold: config.fontBold || false, fontItalic: config.fontItalic || false });
        const base = parsed.liteBase;
        if (typeof base?.deviceId === 'string' && typeof base.fingerprint === 'string') this._liteBase = base;
        // Earlier sync flags were not tied to a device.
        this._hasListDraft = parsed.hasListDraft !== false;
        this.previewMode = parsed.previewMode === 5 ? 5 : 4;
        const editor = parsed.editor;
        if (editor && typeof editor === 'object') {
          for (const [field, key] of [['todoCalendarText', 'text'], ['todoCalendarStart', 'start'], ['todoCalendarEnd', 'end']]) {
            const input = this.element(field);
            if (input && typeof editor[key] === 'string') input.value = editor[key];
          }
          const resident = this.element('todoCalendarResident'), completed = this.element('todoCalendarCompleted');
          if (resident) resident.checked = editor.resident === true;
          if (completed) completed.checked = editor.completed === true;
          if (this.items.some(item => item.id === editor.id)) this._editingId = editor.id;
        }
      } catch (error) { this.report(`本地草稿未加载：${error.message}`, true); }
    },
    canReplaceAtCapacity() {
      return this._editingId === null && this.usesInternalStorage() && this.items.length === this.recordLimit();
    },
    liteOverflowMessage() {
      const limit = this.recordLimit(), excess = this.items.length - limit;
      return this.usesInternalStorage() && excess > 0
        ? `Lite 最多保存 ${limit} 条待办。请先删除至少 ${excess} 条，再保存到设备。` : '';
    },
    updateCapacity(replacing, overflow) {
      const notice = this.element('todoCalendarCapacity');
      if (!notice) return;
      const internal = this.usesInternalStorage(), limit = this.recordLimit();
      const full = internal && this.items.length === limit;
      const countHint = overflow || (full
        ? `Lite 已达 ${limit} 条上限。可替换一条或删除旧事项。已完成或过期的事项也占名额。` : '');
      const error = this._liteStorageError;
      const storageFull = internal && error && error.deviceId === this.deviceId() &&
        error.fingerprint === this.fingerprint(this.packForDevice());
      const storageHint = storageFull ? error.message : '';
      const conflict = this.liteDeviceConflict();
      const optionsDiffer = conflict && Object.entries(conflict.options).some(([key, value]) => value !== this[key]);
      const deviceEmpty = conflict?.items.length === 0;
      let conflictHint = '';
      if (conflict) {
        conflictHint = deviceEmpty ? '设备上的待办清单为空。请读取设备待办，或保留当前草稿后再保存。' :
          `设备已有 ${conflict.items.length} 条待办${conflict.items.length === limit ? '，已达上限' : ''}。请先将设备事项合并到草稿，再选择保留哪些事项。`;
        if (optionsDiffer) conflictHint += '默认沿用设备设置。';
      }
      notice.hidden = !countHint && !storageHint && !conflictHint;
      const message = this.element('todoCalendarCapacityMessage');
      const text = [conflictHint, countHint, storageHint].filter(Boolean).join(' ');
      if (message && message.textContent !== text) message.textContent = text;
      const merge = this.element('todoCalendarMergeDevice');
      if (merge) {
        merge.hidden = !conflict;
        const label = deviceEmpty ? '保留当前草稿' : '合并设备待办';
        if (merge.textContent !== label) merge.textContent = label;
      }
      const mergeOptions = this.element('todoCalendarKeepDraftOptionsField');
      if (mergeOptions) mergeOptions.hidden = !optionsDiffer;

      const field = this.element('todoCalendarReplaceField'), select = this.element('todoCalendarReplaceTarget');
      if (field) field.hidden = !replacing;
      if (!select) return;
      select.disabled = !replacing;
      if (!replacing) { select.value = ''; return; }
      const signature = JSON.stringify(this.items);
      if (this._replaceSignature === signature) return;
      this._replaceSignature = signature;
      const chosen = select.value;
      select.replaceChildren();
      this.append(select, 'option', '请选择一条').value = '';
      for (const item of this.items.slice().sort((a, b) => this.compare(a, b))) {
        const time = item.resident ? '常驻' : this.displayRange(item);
        const option = this.append(select, 'option', `${item.text} · ${time}${item.completed ? ' · 已完成' : ''}`);
        option.value = String(item.id);
      }
      select.value = this.items.some(item => String(item.id) === chosen) ? chosen : '';
    },
    manageCapacity() {
      this.setFilter('all');
      const filter = this.element('todoCalendarFilter');
      if (filter) {
        filter.value = 'all';
        filter.scrollIntoView?.({ block: 'nearest' });
        filter.focus();
      }
    },
    liteDeviceConflict() {
      const conflict = this._liteDeviceConflict;
      return this.usesInternalStorage() && conflict?.deviceId === this.deviceId() ? conflict : null;
    },
    acceptLiteSave(bytes, draftFingerprint, deviceId) {
      const fingerprint = this.fingerprint(bytes), base = this._liteBase;
      if (fingerprint === draftFingerprint || (deviceId && base?.deviceId === deviceId && base.fingerprint === fingerprint)) return true;
      const { items, limit, leadMinutes, retainMinutes } = this.unpack(bytes);
      const previousConflict = this.liteDeviceConflict();
      if (previousConflict?.fingerprint !== fingerprint) {
        const keep = this.element('todoCalendarKeepDraftOptions');
        if (keep) keep.checked = false;
      }
      this._liteDeviceConflict = { deviceId, fingerprint, items, options: { limit, leadMinutes, retainMinutes } };
      this.updateEditor();
      this.report(items.length ? '请先合并设备上的待办，再保存。' : '设备清单为空，请读取设备待办或确认保留当前草稿。', true);
      return false;
    },
    mergeLiteDevice() {
      const conflict = this.liteDeviceConflict();
      if (!conflict) return false;
      const byId = new Map(this.items.map(item => [item.id, item]));
      const used = new Set([...byId.keys(), ...conflict.items.map(item => item.id)]);
      let freeId = 1;
      const additions = [];
      for (const item of conflict.items) {
        const local = byId.get(item.id);
        if (local && JSON.stringify(local) === JSON.stringify(item)) continue;
        if (local) {
          while (used.has(freeId)) ++freeId;
          additions.push({ ...item, id: freeId++ });
        } else additions.push(item);
      }
      if (this.items.length + additions.length > this.MAX_RECORDS) {
        this.report('合并后草稿将超过 32 条，请先整理本地清单。', true);
        return false;
      }
      this.items.push(...additions);
      const { deviceId, fingerprint, options } = conflict;
      const keepOptions = this.checked('todoCalendarKeepDraftOptions');
      if (!keepOptions) Object.assign(this, options);
      this._liteBase = { deviceId, fingerprint };
      this._liteDeviceConflict = null;
      this.rememberDeviceSync(deviceId, fingerprint);
      this.changed();
      this.manageCapacity();
      const overflow = this.liteOverflowMessage();
      const draftStatus = conflict.items.length ? '已合并到本地清单' : '已保留当前草稿';
      this.report(overflow || `${draftStatus}，沿用${keepOptions ? '网页' : '设备'}设置。保存到设备后生效。`, !!overflow);
      return true;
    },
    updateEditor() {
      const timing = this.supportsTiming(), checkbox = this.element('todoCalendarResident');
      const forceResident = !timing && this._editingId === null;
      if (checkbox) {
        if (forceResident) {
          this._residentBeforeCompact ??= checkbox.checked;
          checkbox.checked = true;
        } else if (this._residentBeforeCompact !== null) {
          if (this._editingId === null) checkbox.checked = this._residentBeforeCompact;
          this._residentBeforeCompact = null;
        }
        checkbox.disabled = forceResident;
      }
      const resident = this.checked('todoCalendarResident');
      const schedule = this.element('todoCalendarSchedule');
      if (schedule) schedule.hidden = resident || !timing;
      for (const id of ['todoCalendarStart', 'todoCalendarEnd']) { const input = this.element(id); if (input) input.disabled = resident || !timing; }
      const editing = this._editingId !== null, replacing = this.canReplaceAtCapacity();
      const overflow = this.liteOverflowMessage();
      this.updateCapacity(replacing, overflow);
      const submit = this.element('todoCalendarSubmit'), cancel = this.element('todoCalendarCancel');
      if (submit) {
        submit.textContent = editing ? '更新事项' : replacing ? '替换所选事项' : '添加事项';
        submit.disabled = !editing && (!!overflow || (replacing && !this.value('todoCalendarReplaceTarget')));
      }
      if (cancel) cancel.hidden = !editing;
      const heading = this.element('todoCalendarEditorHeading');
      if (heading) heading.textContent = editing ? '编辑事项' : replacing ? '替换事项' : '新增事项';
      const pending = this.element('todoCalendarPendingEditor');
      if (pending) pending.hidden = !this.hasPendingEditor();
      this._refreshPlanner?.();
      const hint = this.element('todoCalendarTextHint');
      if (hint) {
        const bytes = this.textByteLength(this.value('todoCalendarText'));
        hint.textContent = `已用 ${bytes} / 64 字节 · 中文通常最多 21 字`;
        hint.classList.toggle('error', bytes > this.MAX_TEXT_BYTES);
      }
    },
    resetEditor(persist = true) {
      if (persist) ++this._revision;
      this._editingId = null;
      this._residentBeforeCompact = null;
      const target = this.element('todoCalendarReplaceTarget');
      if (target) target.value = '';
      const now = Math.floor(this.localNow() / 60) * 60;
      for (const [id, value] of [['todoCalendarText', ''], ['todoCalendarStart', this.formatTime(now)], ['todoCalendarEnd', this.formatTime(now + 3600)]]) {
        const input = this.element(id); if (input) input.value = value;
      }
      for (const id of ['todoCalendarResident', 'todoCalendarCompleted']) { const input = this.element(id); if (input) input.checked = false; }
      this.updateEditor();
      if (persist) this.persist();
    },
    shiftDay(days) {
      try {
        const start = this.parseTime(this.value('todoCalendarStart'));
        const end = this.parseTime(this.value('todoCalendarEnd'));
        const shift = (Math.floor(this.localNow() / 86400) + days - Math.floor(start / 86400)) * 86400;
        const next = [start + shift, end + shift].map(value => this.formatTime(value));
        next.forEach(value => this.parseTime(value));
        this.element('todoCalendarStart').value = next[0];
        this.element('todoCalendarEnd').value = next[1];
        this.editorChanged();
      } catch (_) { this.report('请先填写有效的触发和截止时间。', true); }
    },
    setNextHour() {
      const now = this.localNow();
      this.element('todoCalendarStart').value = this.formatTime(now);
      this.element('todoCalendarEnd').value = this.formatTime(now + 3600);
      this.editorChanged();
    },
    editorChanged() {
      ++this._revision;
      this.updateEditor(); this.persist();
      const undo = this.element('todoUndoRemove');
      if (undo) undo.hidden = true;
    },
    addOrUpdate() {
      try {
        if (this._composing) throw new Error('请先完成事项文字输入');
        const replacing = this.canReplaceAtCapacity();
        const target = this.value('todoCalendarReplaceTarget');
        const replacement = replacing ? this.items.find(item => String(item.id) === target) : null;
        if (replacing && !replacement) throw new Error('请选择要替换的事项，或先从清单中删除一条。');
        const item = this.normalizeItem({ id: this._editingId ?? replacement?.id ?? this.nextId(), text: this.value('todoCalendarText'),
          start: this.value('todoCalendarStart'), end: this.value('todoCalendarEnd'),
          resident: this.checked('todoCalendarResident'), completed: this.checked('todoCalendarCompleted') });
        this.assertReminderDuration([item]);
        const index = this.items.findIndex(old => old.id === item.id);
        if (index < 0) {
          const maximum = this.recordLimit();
          if (this.items.length >= maximum) throw new Error(this.liteOverflowMessage() ||
            `最多保存 ${maximum} 条待办事项，请删除不再需要的事项`);
          this.items.push(item);
        } else {
          this.items[index] = item;
          if (replacement) this._selected.delete(item.id);
        }
        if ((index < 0 || replacement) && !this.filteredItems().includes(item)) {
          this._filter = 'all';
          this._selected.clear();
          const filter = this.element('todoCalendarFilter');
          if (filter) filter.value = this._filter;
        }
        this.resetEditor(false); this.changed();
        this.report(replacement ? `已在本地清单替换「${replacement.text}」，保存到设备后生效。`
          : '事项已更新到本地草稿，保存到设备后生效。');
        return true;
      } catch (error) { this.report(error.message, true); return false; }
    },
    copyItem(item) {
      if (this.items.length >= this.recordLimit()) return this.report('清单已满，请先整理清单。', true);
      if (this.hasPendingEditor()) return this.report('请先提交或取消当前编辑。', true);
      this.resetEditor(false);
      this.element('todoCalendarText').value = item.text;
      this.element('todoCalendarResident').checked = item.resident;
      if (!item.resident) {
        this.element('todoCalendarStart').value = this.formatTime(item.start);
        this.element('todoCalendarEnd').value = this.formatTime(item.end);
      }
      this.editorChanged();
      this.render();
      this.element('todoCalendarText').focus?.();
    },
    edit(id) {
      const item = this.items.find(entry => entry.id === id); if (!item) return;
      if (this._editingId === id) { this.element('todoCalendarText')?.focus(); return; }
      if (this.hasPendingEditor() && typeof confirm === 'function' && !confirm('放弃表单中尚未提交的内容，编辑此事项？')) return;
      ++this._revision;
      this._editingId = id;
      const now = Math.floor(this.localNow() / 60) * 60;
      for (const [field, value] of [['todoCalendarText', item.text], ['todoCalendarStart', this.formatTime(item.resident ? now : item.start)], ['todoCalendarEnd', this.formatTime(item.resident ? now + 3600 : item.end)]]) {
        const input = this.element(field); if (input) input.value = value;
      }
      for (const [field, value] of [['todoCalendarResident', item.resident], ['todoCalendarCompleted', item.completed]]) {
        const input = this.element(field); if (input) input.checked = value;
      }
      this.updateEditor(); this.persist(); this.render(); this.element('todoCalendarText')?.focus();
    },
    stageRemoval() {
      this._removal = { items: this.items.slice(), revision: this._revision + 1 };
    },
    undoRemoval() {
      if (this._removal?.revision !== this._revision) return;
      this.items = this._removal.items;
      this._removal = null;
      this.changed();
      this.report('已恢复到本地清单，保存到设备后生效。');
    },
    selectExpired() {
      this._filter = 'all';
      const filter = this.element('todoCalendarFilter');
      if (filter) filter.value = 'all';
      this._batchMode = true;
      const now = this.localNow();
      this._selected = new Set(this.items.filter(i => !i.resident && i.end <= now).map(i => i.id));
      this.render();
    },
    remove(id) {
      this.stageRemoval();
      this.items = this.items.filter(item => item.id !== id);
      this._selected.delete(id);
      if (this._editingId === id) this.resetEditor(false);
      this.changed();
      if (this.usesInternalStorage()) this.report('已从本地清单删除事项，保存到设备后生效。');
    },
    toggleComplete(id) {
      const item = this.items.find(entry => entry.id === id);
      if (!item) return;
      item.completed = !item.completed;
      if (this._editingId === id) { const input = this.element('todoCalendarCompleted'); if (input) input.checked = item.completed; }
      this.changed();
    },
    selectedItems() {
      return this.filteredItems().filter(item => this._selected.has(item.id));
    },
    filteredItems() {
      return this._filter === 'all' ? this.items : this.items.filter(item => item.completed === (this._filter === 'completed'));
    },
    setFilter(filter) {
      if (!['all', 'pending', 'completed'].includes(filter) || filter === this._filter) return;
      this._filter = filter;
      this._selected.clear();
      this.render();
    },
    // Batch actions only apply to rows in the current filter.
    pruneSelection() {
      const ids = new Set(this.filteredItems().map(item => item.id));
      for (const id of [...this._selected]) if (!ids.has(id)) this._selected.delete(id);
    },
    setBatchMode(enabled) {
      this._batchMode = !!enabled;
      if (!this._batchMode) this._selected.clear();
      this.render();
    },
    toggleSelected(id, selected) {
      if (selected) this._selected.add(id); else this._selected.delete(id);
      this.updateBatchControls();
    },
    selectAllSelected(selected) {
      this._selected = selected ? new Set(this.filteredItems().map(item => item.id)) : new Set();
      this.render();
    },
    updateBatchControls() {
      const undo = this.element('todoUndoRemove');
      if (undo) undo.hidden = this._removal?.revision !== this._revision;
      const expired = this.element('todoSelectExpired');
      if (expired) expired.hidden = !this.supportsTiming() || !this.items.some(i => !i.resident && i.end <= this.localNow());
      const toggle = this.element('todoCalendarBatchToggle');
      if (toggle) {
        toggle.textContent = this._batchMode ? '退出批量' : '批量操作';
        toggle.setAttribute('aria-pressed', String(this._batchMode));
      }
      const bar = this.element('todoCalendarBatchBar');
      if (bar) bar.hidden = !this._batchMode;
      const selected = this.selectedItems(), total = this.filteredItems().length;
      const count = this.element('todoCalendarSelectedCount');
      if (count) count.textContent = `已选 ${selected.length} 项`;
      const selectAll = this.element('todoCalendarSelectAll');
      if (selectAll) {
        selectAll.disabled = total === 0;
        selectAll.checked = this._batchMode && total > 0 && selected.length === total;
        selectAll.indeterminate = selected.length > 0 && selected.length < total;
      }
      const complete = this.element('todoCalendarBatchComplete');
      const restore = this.element('todoCalendarBatchRestore');
      const remove = this.element('todoCalendarBatchDelete');
      if (complete) complete.disabled = !selected.some(item => !item.completed);
      if (restore) restore.disabled = !selected.some(item => item.completed);
      if (remove) remove.disabled = !selected.length;
      const shift = this.element('todoBatchShift');
      const resident = this.element('todoBatchResident');
      const timed = selected.some(item => !item.resident);
      if (shift) shift.disabled = !timed || !this.supportsTiming();
      if (resident) resident.disabled = !timed;
    },
    batchSetCompleted(completed) {
      const selected = this.selectedItems();
      if (!selected.length) return;
      let changed = 0;
      for (const item of selected) {
        if (item.completed === completed) continue;
        item.completed = completed;
        ++changed;
        if (this._editingId === item.id) { const input = this.element('todoCalendarCompleted'); if (input) input.checked = completed; }
      }
      if (!changed) return;
      this.changed();
      this.report(`已${completed ? '完成' : '恢复'} ${changed} 项，保存到设备后生效。`);
    },
    batchRemove() {
      const selected = this.selectedItems();
      if (!selected.length) return;
      if (typeof confirm === 'function' && !confirm(`删除选中的 ${selected.length} 项待办？保存到设备后生效。`)) return;
      this.stageRemoval();
      this.items = this.items.filter(item => !selected.includes(item));
      if (selected.some(item => item.id === this._editingId)) this.resetEditor(false);
      this.changed();
      this.report(`已删除 ${selected.length} 项，保存到设备后生效。`);
    },
    setOptions() {
      try {
        const limit = Number(this.value('todoCalendarLimit', this.limit));
        const internal = this.usesInternalStorage(), timing = this.supportsTiming();
        const options = { items: this.items, limit,
          fontSize: internal ? this.fontSize : Number(this.value('todoCalendarFontSize', this.fontSize)),
          fontBold: !internal && this.element('todoCalendarFontBold') ? this.checked('todoCalendarFontBold') : this.fontBold,
          fontItalic: !internal && this.element('todoCalendarFontItalic') ? this.checked('todoCalendarFontItalic') : this.fontItalic,
          leadMinutes: timing ? Number(this.value('todoCalendarLeadMinutes', this.leadMinutes)) : this.leadMinutes,
          retainMinutes: timing ? Number(this.value('todoCalendarRetainMinutes', this.retainMinutes)) : this.retainMinutes };
        const next = this.normalizeConfig(options);
        if (internal) {
          this.limit = next.limit;
          this.leadMinutes = next.leadMinutes;
          this.retainMinutes = next.retainMinutes;
          this.changed();
          return;
        }
        const fontFamily = this.normalizeFontFamily(this.value('todoCalendarFontFamily', this.fontFamily));
        const typographyChanged = next.fontSize !== this.fontSize || next.fontBold !== this.fontBold || next.fontItalic !== this.fontItalic;
        const maximum = this.maxVisible(next), adjusted = typographyChanged && next.limit > maximum;
        if (adjusted) next.limit = maximum;
        Object.assign(this, next, { fontFamily }); this.syncOptions(true); this.changed();
        if (adjusted) this.report(`字号 ${this.fontSize} 最多显示 ${maximum} 项，屏幕显示数量已调整为 ${maximum}。`);
      } catch (error) { this.syncOptions(true); this.report(error.message, true); }
    },
    syncOptions(force = false) {
      const signature = `${this.limit}/${this.fontSize}/${this.fontFamily}/${this.fontBold}/${this.fontItalic}/${this.leadMinutes}/${this.retainMinutes}`;
      if (!force && this._optionsSignature === signature) return;
      this._optionsSignature = signature;
      this.ensureFontOption(this.fontFamily);
      for (const [id, value] of [['todoCalendarLimit', this.limit], ['todoCalendarFontSize', this.fontSize], ['todoCalendarFontFamily', this.fontFamily],
        ['todoCalendarLeadMinutes', this.leadMinutes], ['todoCalendarRetainMinutes', this.retainMinutes]]) {
        const input = this.element(id); if (input) input.value = String(value);
      }
      for (const [id, value] of [['todoCalendarFontBold', this.fontBold], ['todoCalendarFontItalic', this.fontItalic]]) {
        const input = this.element(id); if (input) input.checked = !!value;
      }
      const hint = this.element('todoCalendarFontSizeHint');
      if (hint) hint.textContent = `默认布局下当前字号最多显示 ${this.maxVisible()} 项。保存时以设备布局为准。大字号、加粗及斜体需要固件 ${this.minimumFirmwareLabel()}。`;
      const timingHint = this.element('todoCalendarTimingHint');
      if (timingHint) timingHint.textContent = `事项会提前 ${this.leadMinutes} 分钟出现，触发后状态标记加重，截止后加删除线并保留 ${this.retainMinutes} 分钟，再自动隐藏。保存需要固件 ${this.minimumFirmwareLabel()}。`;
      const preview = this.element('todoCalendarPreviewItems');
      if (preview?.style) {
        preview.style.fontFamily = this.fontFamily || '';
        preview.style.fontWeight = this.fontBold ? '700' : '400';
        preview.style.fontStyle = this.fontItalic ? 'italic' : 'normal';
      }
    },
    ensureFontOption(family, label = family || '设备默认') {
      const select = this.element('todoCalendarFontFamily'); if (!select) return;
      const options = Array.from(select.options || select.children || []);
      if (!options.some(option => option.value === family)) {
        const option = this.append(select, 'option', label); option.value = family;
      }
    },
    initFontOptions() {
      const source = this.element('font-family');
      this.ensureFontOption('');
      for (const option of Array.from(source?.options || [])) {
        const family = this.normalizeFontFamily(option.value);
        this.ensureFontOption(family, option.textContent || family);
      }
    },
    hasPendingEditor() {
      let pending = this._composing;
      if (this._editingId === null) pending ||= this.value('todoCalendarText').trim().length > 0;
      else {
        try {
          const item = this.normalizeItem({ id: this._editingId, text: this.value('todoCalendarText'),
            start: this.value('todoCalendarStart'), end: this.value('todoCalendarEnd'),
            resident: this.checked('todoCalendarResident'), completed: this.checked('todoCalendarCompleted') });
          const existing = this.items.find(entry => entry.id === this._editingId);
          pending ||= !existing || JSON.stringify(item) !== JSON.stringify(this.normalizeItem(existing));
        } catch (_) { pending = true; }
      }
      return pending;
    },
    assertEditorApplied() {
      if (!this.hasPendingEditor()) return;
      if (this.canReplaceAtCapacity()) throw new Error('请选择已有事项并点击“替换所选事项”，或删除一条后添加，再保存或导出。');
      throw new Error('表单中的事项尚未加入清单，请先点击“添加事项”或“更新事项”，再保存或导出。');
    },
    confirmDraftReplacement(source) {
      return (!this.hasUnsavedChanges() && !this.hasPendingEditor()) ||
        typeof confirm !== 'function' || confirm(`${source}将替换本地清单和表单。继续操作？`);
    },
    setPreviewMode() {
      if (this.usesInternalStorage()) return false;
      const value = Number(this.value('todoCalendarLayout', this.previewMode));
      if (value !== 4 && value !== 5) {
        this.report('请选择待办+日历或全屏待办布局。', true); this.syncLayout(true); return false;
      }
      this.previewMode = value; this.syncLayout(true); this.persist(); this.render(); return true;
    },
    litePreviewSize() {
      return root.deviceIsLite420?.() === true ? [400, 300] : [800, 480];
    },
    litePreviewFontMode() {
      if (root.deviceSupportsLiteTodoFontUpload?.()) return 'uploaded';
      if (root.deviceUsesLiteTodoCalendarFont?.()) return 'calendar';
      return root.deviceUsesLiteTodo16px?.() ? 'large' : 'small';
    },
    liteUploadedGlyphs(texts, recordBytes) {
      const font = root.EPDLiteTodoFont;
      if (!font) throw new Error('待办字模模块未加载，请刷新网页。');
      const codes = font.codepoints(texts), key = codes.join(',');
      const capacity = font.MAX_PAYLOAD_BYTES - 2 - recordBytes;
      const saved = this._liteSavedGlyphs;
      if (saved?.deviceId === this.deviceId() && saved.key === key && font.packedLength(saved.glyphs) <= capacity)
        return saved.glyphs;
      if (this._liteRaster?.key !== key || this._liteRaster?.capacity !== capacity) {
        const result = font.rasterize(codes, capacity).catch(error => {
          if (this._liteRaster?.result === result) this._liteRaster = null;
          throw error;
        });
        this._liteRaster = { key, capacity, result };
      }
      return this._liteRaster.result;
    },
    syncLayout(force = false) {
      const internal = this.usesInternalStorage(), mode = internal ? 5 : this.previewMode;
      const full = mode === 5;
      const captionText = internal ? this.litePreviewSize().join('×') : (full ? '全屏待办' : '左待办 · 右日历');
      if (!force && this._layoutCaption === captionText) return;
      this._layoutCaption = captionText;
      const select = this.element('todoCalendarLayout'); if (select) select.value = String(mode);
      const screen = this.element('todoCalendarPreviewScreen');
      const canvas = this.element('todoCalendarResourceCanvas');
      if (canvas?.getContext) canvas.hidden = true;
      if (screen) {
        screen.dataset.layout = full ? 'full' : 'split';
        screen.hidden = internal;
      }
      const calendar = this.element('todoCalendarPreviewCalendar'); if (calendar) calendar.hidden = full;
      const caption = this.element('todoCalendarPreviewLayout');
      if (caption) caption.textContent = captionText;
      const hint = this.element('todoCalendarLayoutHint');
      if (hint) hint.textContent = `启用后会校时，并使用设备已保存的清单。需要固件 ${this.minimumFirmwareLabel()} 或更新版本。`;
      const activate = this.element('todoCalendarActivate'); if (activate) activate.textContent = full ? '启用全屏待办' : '启用待办+日历';
    },
    async saveAndDisplay() {
      if (!this.requireDevice()) return false;
      const mode = this.usesInternalStorage() ? 5 : this.previewMode;
      const revision = this._revision, device = this.deviceId();
      const draftChanged = () => revision !== this._revision ||
        mode !== (this.usesInternalStorage() ? 5 : this.previewMode);
      return this.deviceTask(async owner => {
        if (!await this.save(owner)) return false;
        if (!this.ownerCurrent(owner) || device !== this.deviceId()) return false;
        if (draftChanged()) {
          this.report('已保存先前的清单，编辑内容或布局已改变，未切换显示。', true);
          return false;
        }
        let accepted;
        try { accepted = await root.displaySavedTodo(mode, owner); }
        catch (error) {
          if (this.ownerCurrent(owner)) this.report('待办已保存，显示未确认：' + error.message, true);
          return false;
        }
        if (!this.ownerCurrent(owner) || device !== this.deviceId()) return false;
        if (accepted && draftChanged()) {
          this.report('设备已确认先前的清单和布局，本地还有新修改，请再次保存并显示。');
          return false;
        }
        this.report(accepted ? '待办已保存，设备已确认显示模式和时间。' :
          '待办已保存，但未确认显示模式或时间。请单独点击启用。', !accepted);
        return accepted;
      });
    },
    async activate() {
      if (!this.requireDevice()) return false;
      try {
        this.assertEditorApplied();
        if (typeof syncTime !== 'function') throw new Error('设备模式模块未加载，请刷新页面。');
        return await syncTime(this.usesInternalStorage() ? 5 : this.previewMode) === true;
      } catch (error) { this.report(error.message, true); return false; }
    },
    splitLegacyText(text) {
      if (typeof text !== 'string') throw new Error('旧版待办内容必须是文字');
      let chars = Array.from(text.trim());
      if (!chars.length) throw new Error('旧版待办内容为空');
      const parts = [];
      while (chars.length) {
        let used = 0, count = 0;
        while (count < chars.length && used + this.textByteLength(chars[count]) <= this.MAX_TEXT_BYTES) {
          used += this.textByteLength(chars[count]); ++count;
        }
        if (count < chars.length) {
          // Each record is trimmed by the protocol encoder. Keep spaces inside
          // a segment so joining segments preserves the original text.
          while (count > 0 && (/\s/u.test(chars[count - 1]) || /\s/u.test(chars[count]))) --count;
          if (!count) throw new Error('旧版待办含无法无损拆分的长空白内容，旧草稿仍保留，请精简后重试');
        }
        parts.push(this.assertText(chars.slice(0, count).join('')));
        chars = chars.slice(count);
        if (parts.length > this.MAX_RECORDS) throw new Error('单条旧版待办拆分后超过 32 项，旧草稿仍保留，请精简后重试');
      }
      return parts;
    },
    importPaintTodos(manager = typeof paintManager === 'undefined' ? null : paintManager) {
      try {
        const todos = typeof manager?.getLegacyTodoItems === 'function' ? manager.getLegacyTodoItems() : manager?.todoItems;
        if (!Array.isArray(todos) || !todos.length) throw new Error('此浏览器没有可导入的旧版待办草稿。');
        const segments = todos.flatMap(todo => this.splitLegacyText(todo.text).map(text => ({ text, completed: !!todo.completed })));
        if (this.items.length + segments.length > this.MAX_RECORDS)
          throw new Error(`旧版待办需 ${segments.length} 个事项，导入后超过 32 条；当前清单和旧版草稿均已保留，请先减少事项后重试。`);
        // Validate the entire batch before changing the existing local draft.
        const existing = this.items, added = [];
        let id = this.nextId();
        for (const todo of segments) {
          while (existing.some(item => item.id === id) || added.some(item => item.id === id)) id = id === 0xffffffff ? 1 : id + 1;
          added.push(this.normalizeItem({ id, text: todo.text, resident: true, completed: !!todo.completed, start: 0, end: 0 }));
          id = id === 0xffffffff ? 1 : id + 1;
        }
        this.items = [...existing, ...added]; this.changed();
        this.report(`已导入 ${todos.length} 条旧版待办，共 ${added.length} 项常驻事项${added.length > todos.length ? '（长内容已拆分）' : ''}；取消常驻显示后可设置触发和截止时间，再保存到设备。`);
        return true;
      } catch (error) { this.report(error.message, true); return false; }
    },
    importJSON(text, confirmReplace = false) {
      const parsed = JSON.parse(text);
      if (parsed.version !== this.VERSION) throw new Error('待办备份版本无效');
      const next = this.normalizeConfig(parsed);
      const fontFamily = this.normalizeFontFamily(parsed.fontFamily);
      if (confirmReplace && !this.confirmDraftReplacement('导入备份')) return false;
      Object.assign(this, next, { fontFamily, fontBold: next.fontBold || false, fontItalic: next.fontItalic || false });
      this._liteBase = null;
      this._liteDeviceConflict = null;
      ++this._draftGeneration;
      this._selected.clear(); // Replacing the list invalidates any previous batch selection.
      this.resetEditor(false); this.changed();
      this.report(`已导入 ${this.items.length} 条待办到本地草稿，请保存到设备。`);
      return true;
    },
    exportJSON() {
      this.assertEditorApplied();
      const config = this.normalizeConfig(this);
      const exportTime = value => value >= 946684800 && value <= 4102444799 ? this.formatTime(value) : value;
      return JSON.stringify({ version: this.VERSION, limit: config.limit, fontSize: config.fontSize, fontFamily: this.normalizeFontFamily(this.fontFamily),
        fontBold: !!config.fontBold, fontItalic: !!config.fontItalic,
        leadMinutes: config.leadMinutes, retainMinutes: config.retainMinutes,
        items: config.items.map(item => ({ ...item, start: item.resident ? 0 : exportTime(item.start), end: item.resident ? 0 : exportTime(item.end) })) }, null, 2);
    },
    downloadJSON() {
      try {
        const url = URL.createObjectURL(new Blob([this.exportJSON()], { type: 'application/json' }));
        const link = document.createElement('a'); link.href = url; link.download = 'epd-todo-calendar.json'; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (error) { this.report(error.message, true); }
    },
    requireDevice() {
      if (typeof root.deviceSupports === 'function' && !root.deviceSupports(3)) {
        this.report('当前设备不支持待办事项。', true); return false;
      }
      if (typeof epdCharacteristic === 'undefined' || !epdCharacteristic) {
        this.report('请先连接设备，再读取或保存待办事项。', true); return false;
      }
      if (!firmwarePolicy.isNewFirmware(typeof appVersion === 'undefined' ? undefined : appVersion)) {
        this.report(`待办事项需要固件 ${this.minimumFirmwareLabel()} 或更新版本。`, true); return false;
      }
      if (!this.usesInternalStorage() && (!root.ExternalResourceInstaller?.saveTodo || !root.ExternalResourceInstaller?.readTodo)) {
        this.report('待办资源模块未加载，请刷新页面。', true); return false;
      }
      return true;
    },
    usesInternalStorage() {
      return typeof root.deviceUsesLitePersonal === 'function' && root.deviceUsesLitePersonal(3);
    },
    supportsTiming() {
      return !this.usesInternalStorage() || root.deviceSupportsLiteTimedTodo?.() === true;
    },
    reminderDurationError(items = this.items) {
      const item = items.find(entry => !entry.resident && entry.end - entry.start < MIN_REMINDER_SECONDS);
      return item ? `「${item.text}」的触发到截止须至少 1 分钟，请调整时间或改为常驻。` : '';
    },
    assertReminderDuration(items) {
      const message = this.reminderDurationError(items);
      if (message) throw new Error(message);
    },
    updateTimingWarning() {
      const warning = this.element('todoCalendarTimingWarning');
      if (!warning) return;
      const text = this.reminderDurationError();
      warning.hidden = !text;
      if (warning.textContent !== text) warning.textContent = text;
    },
    updateQueueWarning(now) {
      const warning = this.element('todoCalendarQueueWarning');
      if (!warning) return;
      const items = this.items.filter(item => !item.completed).sort((a, b) => this.compare(a, b));
      const timed = this.supportsTiming() ? items.filter(item => !item.resident) : [];
      const blocked = new Set(timed.filter(item => item.end > now));
      const lead = this.leadMinutes * 60, retain = this.retainMinutes * 60;
      // Rows can enter or leave the visible selection only at these boundaries.
      const boundaries = new Set(timed.flatMap(item => [Math.max(0, item.start - lead), item.start, item.end + retain]));
      for (const time of boundaries) {
        if (!blocked.size) break;
        let slots = this.limit;
        for (const item of items) {
          const phase = this.phase(item, time);
          if (phase === 'hidden') continue;
          if (phase === 'active') blocked.delete(item);
          if (--slots === 0) break;
        }
      }
      const names = [...blocked].slice(0, 2).map(item => `「${item.text}」`).join('、');
      const label = blocked.size > 2 ? `${names}等 ${blocked.size} 项` : names;
      const text = blocked.size ? `${label}在整个触发至截止时段都会排队。可增加显示名额、缩短重叠时段或完成前面的事项。` : '';
      warning.hidden = !text;
      if (warning.textContent !== text) warning.textContent = text;
    },
    recordLimit() { return this.usesInternalStorage() ? 8 : this.MAX_RECORDS; },
    packForDevice(items = this.items) {
      if (!this.usesInternalStorage()) return items === this.items ? this.pack() : this.pack({ ...this, items });
      const timing = this.supportsTiming();
      return this.pack({ items, limit: this.limit, fontSize: 9, fontFamily: '',
        fontBold: false, fontItalic: false, leadMinutes: timing ? this.leadMinutes : 0,
        retainMinutes: timing ? this.retainMinutes : 0 });
    },
    deviceTask(action, parent = null) {
      return typeof runDeviceOperation === 'function' ? runDeviceOperation('todo', action, parent) : action(parent);
    },
    assertOwner(owner) { if (owner && root.DeviceOperations) root.DeviceOperations.assert(owner); },
    ownerCurrent(owner) {
      try { this.assertOwner(owner); return true; }
      catch (_) { return false; }
    },
    async save(parent = null) {
      if (!this.requireDevice()) return false;
      this.updateTimingWarning();
      const overflow = this.liteOverflowMessage();
      if (overflow) { this.report(overflow, true); return false; }
      try {
        this.assertEditorApplied();
        this.assertReminderDuration(this.items);
      }
      catch (error) { this.report(error.message, true); return false; }
      return this.deviceTask(async owner => {
        const deviceId = this.deviceId(), internal = this.usesInternalStorage();
        const revision = this._revision, generation = this._draftGeneration;
        let fingerprint;
        try {
          if (internal) {
            if (!this.supportsTiming() && this.items.some(item => !item.resident))
              throw new Error('此设备只支持常驻待办，请先将定时事项改为常驻');
          }
          const bytes = this.packForDevice();
          fingerprint = this.fingerprint(bytes);
          this.report('正在保存待办事项并检查设备字库…');
          const texts = this.items.map(item => item.text);
          if (internal && !root.deviceSupportsLiteTodoFontUpload?.() && root.liteTodoEstimate) {
            const estimate = root.liteTodoEstimate(bytes, texts);
            if (estimate.bytes > estimate.max)
              throw new Error('待办和字模超出容量 ' + (estimate.bytes - estimate.max) + ' B，请精简文字。');
          }
          const glyphs = internal && root.deviceSupportsLiteTodoFontUpload?.() ? await this.liteUploadedGlyphs(texts, bytes.length) : null;
          this.assertOwner(owner);
          if (revision !== this._revision) throw new Error('生成字模期间草稿已修改，请再次保存。');
          const ok = internal ? await litePersonalSave(5, bytes, texts, owner, saved => {
              this.assertOwner(owner);
              if (revision !== this._revision) {
                this.report('检查设备清单期间草稿已修改，请再次保存。', true);
                return false;
              }
              return this.acceptLiteSave(saved, fingerprint, deviceId);
            }, glyphs)
            : await root.ExternalResourceInstaller.saveTodo(bytes, owner, message => {
              if (this.ownerCurrent(owner)) this.report(message);
            });
          this.assertOwner(owner);
          if (internal && ok === null) return false;
          if (ok !== true) throw new Error('设备未确认待办保存成功，请重试');
          this.rememberDeviceSync(deviceId, fingerprint);
          if (this._comparison) {
            this._comparison = null;
            this.element('todoComparison').textContent = '设备已保存，请重新比较以查看最新差异。';
          }
          if (internal) {
            this._liteStorageError = this._liteDeviceConflict = null;
            if (glyphs) this._liteSavedGlyphs = { deviceId, key: [...glyphs.keys()].join(','), glyphs };
            if (generation === this._draftGeneration) {
              this._liteBase = { deviceId, fingerprint };
              this.persist();
            }
          }
          this.report(fingerprint !== this.fingerprint(this.packForDevice()) ? '本次待办已保存到设备，本地还有新修改，请再次保存。'
            : `已保存 ${new DataView(bytes.buffer).getUint16(6, true)} 条待办到设备。`);
          this.updateUnsavedBadge();
          if (internal) this.updateEditor();
          return true;
        } catch (error) {
          if (this.ownerCurrent(owner)) {
            if (internal && error.code === 'LITE_PERSONAL_CAPACITY') {
              const message = Number.isInteger(error.requiredBytes) ? error.message :
                '待办文字超出设备存储容量。请缩短内容，或替换、删除已有事项，再保存。';
              this._liteStorageError = { deviceId, fingerprint, message };
              this.updateEditor();
              this.report(message, true);
            } else this.report(error.message, true);
          }
          return false;
        }
      }, parent);
    },
    storedDraft() {
      try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(this.STORAGE_KEY); }
      catch (_) { return null; }
    },
    async loadFromDevice(parent = null) {
      if (!this.requireDevice()) return false;
      const revision = this._revision, draft = this.storedDraft();
      if (!this.confirmDraftReplacement('读取设备待办')) return false;
      return this.deviceTask(async owner => {
        try {
          const deviceId = this.deviceId();
          this.report('正在读取设备待办…');
          const internal = this.usesInternalStorage();
          const withGlyphs = internal && !!root.deviceSupportsLiteTodoFontUpload?.();
          const received = internal ? await litePersonalRead(5, owner, undefined, withGlyphs)
            : await root.ExternalResourceInstaller.readTodo(owner);
          const bytes = withGlyphs && received ? litePersonalBody(received) : received;
          this.assertOwner(owner);
          if (revision !== this._revision || draft !== this.storedDraft())
            throw new Error('读取期间本地草稿已修改，请再次读取以替换草稿');
          const timing = this.supportsTiming();
          const config = bytes === null
            ? { items: [], limit: 5, fontSize: internal ? 9 : 12, leadMinutes: timing ? 10 : 0, retainMinutes: timing ? 5 : 0 }
            : this.unpack(bytes);
          const glyphs = withGlyphs && received ? root.EPDLiteTodoFont.unpack(received.subarray(2 + bytes.length)) : null;
          this._liteSavedGlyphs = glyphs ? { deviceId, key: [...glyphs.keys()].join(','), glyphs } : null;
          Object.assign(this, config, { fontFamily: config.fontFamily || '', fontBold: config.fontBold || false, fontItalic: config.fontItalic || false });
          this._selected.clear(); // The device list replaces the local draft; old batch selection no longer applies.
          this.resetEditor(false);
          ++this._revision;
          ++this._draftGeneration;
          this._hasListDraft = true;
          const fingerprint = this.fingerprint(this.packForDevice());
          this._liteBase = internal ? { deviceId, fingerprint: bytes ? this.fingerprint(bytes) : fingerprint } : null;
          this._liteDeviceConflict = null;
          this.rememberDeviceSync(deviceId, fingerprint);
          this.report(`已从设备读取 ${this.items.length} 条待办。`);
          this.persist(); this.render();
          return true;
        } catch (error) { if (this.ownerCurrent(owner)) this.report(error.message, true); return false; }
      }, parent);
    },
    controls(forceDisabled = false, redraw = true) {
      const internal = this.usesInternalStorage(), timing = this.supportsTiming();
      const liteWidth = internal ? this.litePreviewSize()[0] : 0;
      const liteFontMode = internal ? this.litePreviewFontMode() : null;
      const todoCounts = this.supportsTodoCounts();
      const monochrome = root.deviceIsLite420BW?.() === true;
      const profileChanged = this._liteWorkspaceWidth !== liteWidth || this._timingWorkspace !== timing ||
        this._liteWorkspaceFontMode !== liteFontMode || this._previewHasTodoCounts !== todoCounts ||
        this._monochromePreview !== monochrome;
      this._liteWorkspaceWidth = liteWidth;
      this._timingWorkspace = timing;
      this._liteWorkspaceFontMode = liteFontMode;
      this._previewHasTodoCounts = todoCounts;
      this._monochromePreview = monochrome;
      const layout = this.element('todoCalendarLayout');
      const split = layout?.querySelector?.('option[value="4"]');
      if (split) split.hidden = split.disabled = internal;
      if (layout) layout.disabled = internal;
      for (const id of ['todoCalendarFontSize', 'todoCalendarFontFamily', 'todoCalendarFontBold',
                        'todoCalendarFontItalic', 'todoCalendarLeadMinutes', 'todoCalendarRetainMinutes']) {
        const disable = id.endsWith('Minutes') ? !timing : internal;
        const input = this.element(id);
        if (input) input.disabled = disable;
        const field = input?.closest?.('.field, fieldset');
        if (field) field.hidden = disable;
      }
      const help = this.element('todoCalendarInternalHint');
      if (help) {
        help.hidden = !internal;
        help.textContent = liteFontMode === 'uploaded' ? '最多保存 8 条。网页会在预览中统一调整字号以适配容量，保存时一起发送字模。' :
          timing ? 'Lite 支持全屏待办，最多保存 8 条，使用固定字号。' :
          '当前 Lite 固件只支持全屏常驻待办，最多保存 8 条，使用固定字号。';
      }
      for (const id of ['todoCalendarSimulation', 'todoCalendarTemperatureHint',
                        'todoCalendarFontSizeHint', 'todoCalendarTimingHint']) {
        const element = this.element(id);
        if (element) element.hidden = id === 'todoCalendarSimulation' || id === 'todoCalendarTimingHint' ? !timing : internal;
      }
      const ready = typeof epdCharacteristic !== 'undefined' && !!epdCharacteristic &&
        firmwarePolicy.isNewFirmware(typeof appVersion === 'undefined' ? undefined : appVersion) &&
        (typeof root.deviceSupports !== 'function' || root.deviceSupports(3));
      if (this._comparison && (!ready || profileChanged || this._comparison.device !== this.deviceId())) {
        this._comparison = null;
        this.element('todoComparison').textContent = '设备连接已变化，请重新比较。';
      }
      if (profileChanged && redraw) this.render();
      const busy = forceDisabled || !!root.DeviceOperations?.current || !!root.ExternalResourceInstaller?.busy?.();
      for (const id of ['todoSaveDisplay', 'todoCalendarSave', 'todoCalendarRead', 'todoCompare', 'todocalendarmodebutton', 'todofullmodebutton', 'todoCalendarActivate']) {
        const button = this.element(id); if (button) button.disabled = !ready || busy;
      }
      this.updateUnsavedBadge();
    },
    updatePreviewTargets() {
      const group = this.element('todoPreviewJumps'), select = this.element('todoPreviewTarget');
      if (!group || !select) return;
      const targets = this.items.filter(item => !item.resident && !item.completed);
      group.hidden = !targets.length || !this.supportsTiming();
      if (group.hidden) return;
      this.element('todoPreviewLead').disabled = !this.leadMinutes;
      const signature = JSON.stringify(targets);
      if (signature === this._previewTargets) return;
      this._previewTargets = signature;
      const previous = select.value;
      select.replaceChildren();
      for (const item of targets)
        this.append(select, 'option', item.text + ' · ' + this.displayTime(item.start)).value = String(item.id);
      select.value = targets.some(item => String(item.id) === previous) ? previous : String(targets[0].id);
    },
    jumpPreview(phase) {
      const item = this.items.find(entry => String(entry.id) === this.value('todoPreviewTarget'));
      if (!item) return;
      const time = phase === 'lead' ? item.start - this.leadMinutes * 60 :
        phase === 'end' ? item.end : item.start;
      this.element('todoCalendarPreviewTime').value = this.formatTime(Math.max(946684800, time));
      this.render();
    },
    updateStorageEstimate() {
      const usage = this.element('todoUsage');
      if (usage && root.TodoPlanner) {
        try { usage.textContent = root.TodoPlanner.capacity(this, this.items); }
        catch (error) { usage.textContent = error.message; }
        this.element('todoGlyphs').textContent = '';
      }
      const hint = this.element('todoStorageEstimate');
      if (!hint) return;
      hint.hidden = !this.usesInternalStorage() || !!root.deviceSupportsLiteTodoFontUpload?.() ||
        !root.liteTodoEstimate || !this.items.length || !!this.liteOverflowMessage();
      if (hint.hidden) return;
      try {
        const { count, bytes, max } = root.liteTodoEstimate(this.packForDevice(), this.items.map(i => i.text));
        hint.textContent = '清单含 ' + count + ' 个补充字模 · 预计 ' + bytes + ' / ' + max + ' B' +
          (bytes > max ? '，超出 ' + (bytes - max) + ' B，请缩短文字或减少不同汉字。' : '');
        hint.classList?.toggle?.('error', bytes > max);
      } catch (error) { hint.textContent = error.message; }
    },
    previewNow() {
      const value = this.value('todoCalendarPreviewTime');
      try { return value ? this.parseTime(value) : this.localNow(); }
      catch (_) { return this.localNow(); }
    },
    state(item, now, visible) {
      if (item.completed) return '已完成';
      if (!this.supportsTiming() && !item.resident) return '定时事项 · 保存前请改为常驻';
      const phase = this.phase(item, now);
      if (phase === 'hidden') return now < item.start ? '未触发 · 未到提前显示时间' : '已过期 · 已隐藏';
      if (phase === 'upcoming') return visible.has(item.id) ? '提前显示 · 未触发' : '未触发 · 等待空位';
      if (phase === 'expired') return visible.has(item.id) ? '已过期 · 保留显示' : '已过期 · 等待空位';
      if (visible.has(item.id)) return phase === 'resident' ? '常驻显示' : '已触发 · 正在显示';
      return '等待空位';
    },
    append(parent, tag, text, className = '') {
      const node = document.createElement(tag); node.textContent = text;
      if (className) node.className = className;
      parent.appendChild(node); return node;
    },
    previewGeometry(visibleCount = this.visibleItems(this.previewNow()).length) {
      if (this.usesInternalStorage()) return;
      const canvas = this.element('todoCalendarResourceCanvas');
      if (canvas?.getContext && !canvas.hidden) return;
      const screen = this.element('todoCalendarPreviewScreen'), preview = this.element('todoCalendarPreviewItems');
      if (!preview?.style) return;
      const scale = screen?.clientWidth ? screen.clientWidth / 800 : 0.6;
      const pixels = Math.ceil(this.fontSize * 4 / 3), extended = this.usesTypography();
      const ui = this._previewLayout || defaultLayout;
      const pane=ui.components.find(c=>c.kind===6&&(c.modes&(1<<(this.previewMode-1))));
      if (!pane) return;
      const style = pane.style;
      const metrics = extended ? { ascent: pixels, height: pixels + Math.ceil(pixels / 3), y: -Math.ceil(pixels / 3) } :
        { ascent: this.fontSize === 9 ? 8 : 11, height: pixels, y: -2 };
      const { columns, gutter, height, twoLines, step, markerY, top } =
        uiModel.todoRowGeometry(pane, metrics, extended, this.limit, this.previewMode === 5, visibleCount);
      const inks = ['#111', '#fff', '#b91c1c'];
      preview.dataset.typography = String(extended);
      preview.dataset.lines = twoLines ? '2' : '1';
      preview.dataset.columns = String(columns);
      preview.dataset.expiredDash = String(style.marker_size >= 7);
      preview.dataset.residentFill = String(Boolean(style.resident_fill));
      preview.style.fontSize = `${pixels * scale}px`;
      if (screen?.style) {
        const headerScale = Math.min(1, (screen.clientWidth || 505) / 505);
        for (const [name, value] of [['--todo-title-size', Math.max(9, 14 * headerScale)],
          ['--todo-temperature-number-size', Math.max(11, 22 * headerScale)], ['--todo-temperature-unit-size', Math.max(8, 16 * headerScale)]]) {
          if (typeof screen.style.setProperty === 'function') screen.style.setProperty(name, `${value}px`);
          else screen.style[name] = `${value}px`;
        }
      }
      // Keep text spacing and the available body height proportional to 800×480.
      for (const [name, value] of [['--todo-row-height', height * scale], ['--todo-line-height', step * scale],
        ['--todo-body-height', pane.height * scale], ['--todo-marker-size', style.marker_size * scale],
        ['--todo-active-stroke', Math.max(1, (style.marker_size > 3 ? 2 : 1) * scale)],
        ['--todo-dash-inset', Math.floor(style.marker_size / 3) * scale], ['--todo-dash-height', Math.max(1, 2 * scale)],
        ['--todo-column-gap', gutter * scale],
        ['--todo-content-top', top * scale],
        ['--todo-marker-top', markerY * scale], ['--todo-copy-inset', (style.text_inset + (extended ? Math.ceil(pixels / 4) : 0)) * scale]]) {
        if (typeof preview.style.setProperty === 'function') preview.style.setProperty(name, `${value}px`);
        else preview.style[name] = `${value}px`;
      }
      if (typeof preview.style.setProperty === 'function') {
        preview.style.setProperty('--todo-marker-ink', inks[pane.foreground]);
        preview.style.setProperty('--todo-active-ink', inks[style.active_color]);
        preview.style.setProperty('--todo-expired-ink', inks[style.expired_color]);
      }
    },
    render() {
      this.pruneSelection();
      this.syncOptions(); this.syncLayout();
      this.updateTimingWarning();
      const internal = this.usesInternalStorage();
      const count = this.element('todoCalendarCount'); if (count) count.textContent = `${this.items.length} / ${this.recordLimit()}`;
      const now = this.previewNow(), active = this.activeItems(now), shown = active.slice(0, this.limit), visible = new Set(shown.map(item => item.id));
      this.updateStorageEstimate();
      this.updatePreviewTargets();
      this.previewGeometry(shown.length);
      this.renderHeader(now);
      const list = this.element('todoCalendarList');
      const filtered = this.filteredItems();
      const listSignature = JSON.stringify([this._filter, this._editingId, this._batchMode, [...this._selected],
        filtered.map(item => [item, this.state(item, now, visible)])]);
      if (list && this._listSignature !== listSignature) {
        this._listSignature = listSignature;
        list.replaceChildren();
        if (list.classList) list.classList.toggle('batch-mode', this._batchMode);
        if (!filtered.length) this.append(list, 'p', this._filter === 'all' ? '还没有待办事项' :
          this._filter === 'completed' ? '没有已完成的事项' : '没有未完成的事项', 'todo-calendar-empty');
        filtered.slice().sort((a, b) => this.compare(a, b)).forEach(item => {
          const row = this.append(list, 'div', '', `todo-calendar-row${item.completed ? ' completed' : ''}${this._editingId === item.id ? ' editing' : ''}`);
          if (this._batchMode) {
            const check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'todo-row-check';
            check.checked = this._selected.has(item.id);
            check.setAttribute('aria-label', `选择 ${item.text}`);
            check.addEventListener('change', () => this.toggleSelected(item.id, check.checked));
            row.appendChild(check);
          }
          const content = this.append(row, 'div', '', 'todo-calendar-item-content');
          this.append(content, 'strong', item.text);
          this.append(content, 'span', item.resident ? '常驻事项' : this.displayRange(item), 'todo-calendar-time');
          const state = this.append(row, 'span', this.state(item, now, visible), 'todo-calendar-state');
          state.dataset.state = item.completed ? 'completed' : visible.has(item.id) ? 'visible' : 'pending';
          state.dataset.phase = this.phase(item, now);
          const actions = this.append(row, 'div', '', 'todo-calendar-actions');
          for (const [label, action, danger] of [[item.completed ? '恢复' : '完成', () => this.toggleComplete(item.id), false],
            ['编辑', () => this.edit(item.id), false], ['复制', () => this.copyItem(item), false], ['删除', () => this.remove(item.id), true]]) {
            const button = this.append(actions, 'button', label, danger ? 'danger' : 'secondary');
            button.type = 'button'; button.setAttribute('aria-label', `${label} ${item.text}`); button.onclick = action;
          }
        });
      }
      const listSummary = this.element('todoCalendarListSummary');
      if (listSummary) {
        const { remaining, total } = this.listCounts();
        listSummary.textContent = total ? `${remaining} 项未完成 · ${total - remaining} 项已完成` : '';
      }
      this.updateBatchControls();
      const preview = this.element('todoCalendarPreviewItems');
      const previewSignature = JSON.stringify([this.fontSize, this.fontFamily, this.fontBold, this.fontItalic, this.limit, this.previewMode,
        shown.map(item => [item, this.phase(item, now)])]);
      if (!internal && preview && this._previewSignature !== previewSignature) {
        this._previewSignature = previewSignature;
        preview.replaceChildren(); preview.dataset.font = String(this.fontSize); preview.dataset.compact = String(this.previewMode === 4 && this.limit >= 6);
        if (!shown.length) this.append(preview, 'p', '暂无待办', 'todo-calendar-preview-empty');
        shown.forEach(item => {
          const row = this.append(preview, 'div', '', 'todo-calendar-preview-item'), phase = this.phase(item, now);
          row.dataset.phase = phase;
          const marker = this.append(row, 'span', '', 'todo-calendar-preview-box');
          marker.dataset.resident = String(item.resident);
          marker.setAttribute('aria-label', phase === 'upcoming' ? '未触发' : phase === 'expired' ? '已过期，保留显示' : phase === 'active' ? '已触发' : '常驻');
          const copy = this.append(row, 'div', '', 'todo-calendar-preview-copy');
          this.append(copy, 'span', item.text);
        });
      }
      const summary = this.element('todoCalendarPreviewSummary');
      if (summary) summary.textContent = `${internal ? '' : `${this.displayTime(now)} · `}显示 ${shown.length} / ${this.limit} 项${active.length > shown.length ? ` · ${active.length - shown.length} 项等待空位` : ''}`;
      this.updateQueueWarning(now);
      if (!internal) this.renderCalendar(now);
      this.updateEditor(); this.controls(false, false);
      this.renderResourcePreview(now);
    },
    async renderResourcePreview(now = this.previewNow()) {
      const canvas=this.element('todoCalendarResourceCanvas');
      const internal = this.usesInternalStorage();
      if (!canvas?.getContext || !root.EPDUIRenderer || (!internal && !root.ExternalResourceEditor)) return;
      const token=this._resourcePreviewToken=(this._resourcePreviewToken||0)+1;
      const clipped = new Set(), onTodoClipped = item => clipped.add(item.text);
      const warning = this.element('todoClipped');
      if (warning) warning.hidden = true;
      try {
        const counts = this.supportsTodoCounts() ? this.listCounts() : null;
        if (internal) {
          const [font, calendarFont] = this._litePreviewFonts ??= await root.EPDFontStoreTool.loadDefault();
          if (token !== this._resourcePreviewToken) return;
          const items = this.visibleItems(now).map(item => ({ ...item, phase: this.phase(item, now) }));
          const fontMode = this.litePreviewFontMode();
          const uploaded = fontMode === 'uploaded' ? await this.liteUploadedGlyphs(this.items.map(item => item.text), this.packForDevice().length) : null;
          if (token !== this._resourcePreviewToken) return;
          const glyphHint = this.element('todoGlyphs');
          if (uploaded && glyphHint && root.TodoPlanner)
            glyphHint.textContent = '含字模共 ' + (2 + this.packForDevice().length + root.EPDLiteTodoFont.packedLength(uploaded)) +
              ' / ' + root.EPDLiteTodoFont.MAX_PAYLOAD_BYTES + ' B · ' + root.TodoPlanner.glyphSummary([...uploaded.keys()]);
          const glyphs = uploaded ? null : litePersonalGlyphs(litePersonalCodepoints(items.map(item => item.text)));
          root.EPDUIRenderer.drawLiteTodo(canvas, font, items, this.limit, glyphs, ...this.litePreviewSize(),
            fontMode !== 'small', fontMode === 'calendar' ? calendarFont : null, uploaded,
            counts ? `TODO ${counts.remaining}/${counts.total}` : undefined, this._monochromePreview, onTodoClipped);
        } else {
          let model = root.ExternalResourceEditor.previewModel();
          if (!model) {
            await root.ExternalResourceEditor.ensureReady();
            model = root.ExternalResourceEditor.previewModel();
          }
          if (!model || token!==this._resourcePreviewToken) return;
          const ui = uiModel.migrate(model.ui);
          const requests = this.fontRequests(this, ui);
          const { fonts, added } = await root.EPDWebFonts.extendFonts(model.fonts,requests,{fontFamily:this.fontFamily||undefined});
          if (token!==this._resourcePreviewToken) return;
          const glyphHint = this.element('todoGlyphs');
          if (glyphHint && added && root.TodoPlanner && this.items.length)
            glyphHint.textContent = '相对网页预览字库需补充 ' + root.TodoPlanner.glyphSummary(added.map(item => item.codePoint)) +
              '。保存时按设备实际字库核对。';
          root.EPDUIRenderer.draw(canvas,ui,model.calendar,fonts,
            {...root.ExternalResourceEditor.previewRuntime(this.previewMode),timestamp:now,todoCounts:!!counts,onTodoClipped},this,root.CalendarAnnotations?.annotations||[]);
          this._previewLayout = ui;
        }
        canvas.setAttribute?.('aria-label', counts ? `待办屏幕预览，剩余 ${counts.remaining} 项，总计 ${counts.total} 项` :
          '按当前显示资源绘制的设备预览');
        if (warning && clipped.size) {
          warning.textContent = '当前预览中有文字显示不全，请缩短内容或调整布局：' + [...clipped].join('、');
          warning.hidden = false;
        }
        canvas.hidden=false;
        const fallback = this.element('todoCalendarPreviewScreen'), error = this.element('todoCalendarPreviewError');
        if (fallback) fallback.hidden = true;
        if (error) error.hidden = true;
      } catch (error) {
        if (token !== this._resourcePreviewToken) return;
        const fallback = this.element('todoCalendarPreviewScreen'), status = this.element('todoCalendarPreviewError');
        const hint = this.element('todoGlyphs');
        if (hint) hint.textContent = '字模预估未完成，' + error.message;
        canvas.hidden = true;
        if (fallback) fallback.hidden = internal;
        if (status) {
          status.textContent = `${internal ? 'Lite 字模预览暂不可用。' : '字模预览不可用，当前为示意预览。'} ${error.message}`;
          status.hidden = false;
        }
        this.previewGeometry();
      }
    },
    renderCalendar(now) {
      const calendar = this.element('todoCalendarPreviewCalendar'); if (!calendar) return;
      const date = new Date(now * 1000), year = date.getUTCFullYear(), month = date.getUTCMonth(), today = date.getUTCDate();
      const week = Math.min(6, Math.max(0, Number(this.value('weekStart', 0)) || 0));
      const signature = JSON.stringify([year, month, today, week, root.CalendarAnnotations?.annotations]);
      if (this._calendarSignature === signature) return;
      this._calendarSignature = signature;
      const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
      calendar.replaceChildren();
      this.append(calendar, 'strong', `${year} 年 ${month + 1} 月`, 'todo-calendar-month');
      const grid = this.append(calendar, 'div', '', 'todo-calendar-grid');
      for (let i = 0; i < 7; ++i) this.append(grid, 'span', weekdays[(week + i) % 7], 'todo-calendar-weekday');
      const offset = (new Date(Date.UTC(year, month, 1)).getUTCDay() + 7 - week) % 7;
      const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      for (let i = 0; i < offset; ++i) this.append(grid, 'span', '');
      for (let day = 1; day <= last; ++day) {
        const cell = this.append(grid, 'span', String(day), day === today ? 'today' : '');
        const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (root.CalendarAnnotations?.annotations?.some(item => item.date === key)) cell.classList.add('annotated');
      }
    },
    init() {
      if (this._initialized || !this.element('todoWorkspace')) return;
      this._initialized = true;
      this.initFontOptions(); this.resetEditor(false); this.loadLocal();
      root.TodoPlanner?.init(this);
      const on = (id, event, listener) => this.element(id)?.addEventListener(event, listener);
      on('todoCalendarForm', 'submit', event => { event.preventDefault(); this.addOrUpdate(); });
      on('todoCalendarCancel', 'click', () => { this.resetEditor(); this.render(); });
      on('todoCalendarReplaceTarget', 'change', () => this.updateEditor());
      on('todoCalendarManageCapacity', 'click', () => this.manageCapacity());
      on('todoCalendarMergeDevice', 'click', () => this.mergeLiteDevice());
      on('todoCalendarNextHour', 'click', () => this.setNextHour());
      on('todoCalendarText', 'compositionstart', () => { ++this._revision; this._composing = true; });
      on('todoCalendarText', 'compositionend', () => { this._composing = false; this.editorChanged(); });
      for (const id of ['todoCalendarText', 'todoCalendarStart', 'todoCalendarEnd'])
        on(id, 'input', () => this.editorChanged());
      for (const id of ['todoCalendarResident', 'todoCalendarCompleted'])
        on(id, 'change', () => this.editorChanged());
      for (const id of ['todoCalendarLimit', 'todoCalendarFontSize', 'todoCalendarFontFamily', 'todoCalendarFontBold', 'todoCalendarFontItalic',
        'todoCalendarLeadMinutes', 'todoCalendarRetainMinutes'])
        on(id, 'change', () => this.setOptions());
      on('todoCalendarLayout', 'change', () => this.setPreviewMode());
      on('todoSaveDisplay', 'click', () => this.saveAndDisplay());
      on('todoToday', 'click', () => this.shiftDay(0));
      on('todoTomorrow', 'click', () => this.shiftDay(1));
      on('todoUndoRemove', 'click', () => this.undoRemoval());
      on('todoSelectExpired', 'click', () => this.selectExpired());
      for (const phase of ['Lead', 'Start', 'End'])
        on('todoPreview' + phase, 'click', () => this.jumpPreview(phase.toLowerCase()));
      on('todoCalendarSave', 'click', () => this.save());
      on('todoCalendarRead', 'click', () => this.loadFromDevice());
      on('todoCalendarActivate', 'click', () => this.activate());
      on('todoCalendarImportPaint', 'click', () => this.importPaintTodos());
      on('todoCalendarExport', 'click', () => this.downloadJSON());
      on('todoCalendarImport', 'change', async event => {
        const input = event.target, file = input.files?.[0], token = ++this._importToken, revision = this._revision;
        if (!file) return;
        try {
          if (file.size > 65536) throw new Error('待办备份文件过大');
          const text = await file.text();
          if (token !== this._importToken) return;
          if (revision !== this._revision) throw new Error('读取备份期间草稿已修改，请重新选择备份以替换草稿');
          this.importJSON(text, true);
        } catch (error) { if (token === this._importToken) this.report(`导入失败：${error.message}`, true); }
        finally { if (token === this._importToken) input.value = ''; }
      });
      on('todoCalendarFilter', 'change', () => this.setFilter(this.value('todoCalendarFilter')));
      on('todoCalendarBatchToggle', 'click', () => this.setBatchMode(!this._batchMode));
      on('todoCalendarSelectAll', 'change', () => this.selectAllSelected(this.checked('todoCalendarSelectAll')));
      on('todoCalendarBatchComplete', 'click', () => this.batchSetCompleted(true));
      on('todoCalendarBatchRestore', 'click', () => this.batchSetCompleted(false));
      on('todoCalendarBatchDelete', 'click', () => this.batchRemove());
      on('todoCalendarPreviewTime', 'input', () => this.render());
      on('todoCalendarPreviewNow', 'click', () => { this.element('todoCalendarPreviewTime').value = ''; this.render(); });
      on('weekStart', 'change', () => this.render());
      root.addEventListener?.('storage', event => {
        const key = SYNC_KEY_PREFIX + this.deviceId();
        if (event.key === null || event.key === key) {
          this._memoryConfirmations.delete(key);
          this.updateUnsavedBadge();
        }
      });
      this.render();
      if (typeof ResizeObserver === 'function') {
        const screen = this.element('todoCalendarPreviewScreen');
        if (screen) { this._previewObserver = new ResizeObserver(() => this.previewGeometry()); this._previewObserver.observe(screen); }
      }
      // Refresh the preview periodically and recompute immediately after sleep.
      if (typeof setInterval === 'function') this._timer = setInterval(() => {
        const workspace = this.element('todoWorkspace');
        if (!workspace || workspace.hidden || this.value('todoCalendarPreviewTime')) return;
        this.render();
      }, 15000);
      if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', () => {
        if (!document.hidden) this.render();
      });
    },
  };

  root.TodoCalendar = TodoCalendar;
  if (typeof module !== 'undefined' && module.exports) module.exports = TodoCalendar;
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => TodoCalendar.init(), { once: true });
    else TodoCalendar.init();
  }
})(globalThis);
