(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const holidays = node ? require('./china_holidays.js') : root.ChinaHolidays;
  const store = node ? require('./resource_store.js') : root.EPDResourceStore;
  const builder = node ? require('./resource_builder.js') : root.EPDResourceBuilder;
  const noop = () => {};
  async function read(client, options = {}) {
    // This read-only phase can begin while firmware main is blocked by a
    // full refresh. The caller owns the resource client for the whole phase.
    // Bound each request to three 30 s attempts, then restore normal timeouts.
    const previousTimeout = client.timeout;
    if (Number.isFinite(previousTimeout) && previousTimeout > 0) client.timeout = Math.max(previousTimeout, 30000);
    try {
      options.progress?.('正在读取设备日历；刷新期间将等待设备响应…');
      return await readCurrent(client, options);
    } finally {
      if (Number.isFinite(previousTimeout) && previousTimeout > 0) client.timeout = previousTimeout;
    }
  }
  async function readCurrent(client, options) {
    const check = options.assertCurrent || noop;
    const status = store.parseStatus(await client.status()); check();
    if (status.code !== 0 || !status.hotReload || !status.verify)
      throw new Error('请先安装有效日历资源，并使用支持资源热更新和校验的固件');
    if (status.entered || status.active) throw new Error('设备正在更新资源，请稍后重试');
    const partitions = await client.partitions(); check();
    const partition = partitions.find(part => part.id === 5);
    if (!partition || partition.type !== 5) throw new Error('设备缺少有效日历分区');
    const info = await client.inspect(5); check();
    if (!info || info.code !== 0) throw new Error('设备日历资源校验失败，请先恢复资源');
    const bytes = (await client.readPackage(partition)).slice(); check();
    const pack = store.parsePackage(bytes);
    if (pack.id !== 5 || pack.crc !== info.crc || pack.revision !== info.revision || pack.payload.length !== info.length)
      throw new Error('读取期间日历资源已变化，请重新同步');
    return { partitions, partition, bytes, pack, calendar: builder.decodeCalendar(pack.payload) };
  }
  async function save(client, input, options = {}) {
    const table = holidays.validateTable(input);
    const result = await update(client, original => {
      const calendar = holidays.applyToCalendar(original, table);
      const key = row => `${row.month * 32 + row.day}:${row.work ? 1 : 0}`;
      return original.holiday_year === table.year &&
        original.holidays.map(key).sort().join(',') === calendar.holidays.map(key).sort().join(',') ? original : calendar;
    }, { ...options, subject: '年度表' });
    return { changed: result.changed, year: table.year };
  }
  async function update(client, edit, options = {}) {
    const check = options.assertCurrent || noop, progress = options.progress || noop;
    const original = await read(client, options);
    const calendar = edit(original.calendar);
    const range = { min: calendar.year_min, max: calendar.year_max };
    if (calendar === original.calendar) return { changed: false, ...range };
    const payload = builder.encodeCalendar(calendar);
    if (payload.length === original.pack.payload.length && payload.every((value, i) => value === original.pack.payload[i]))
      return { changed: false, ...range };
    if (original.pack.revision === 0xffffffff) throw new Error('日历资源版本已用尽，请先维护设备资源');
    const bytes = builder.wrap(5, payload, original.pack.revision + 1), expected = store.parsePackage(bytes);
    store.validateTarget(expected, original.partitions);
    if (options.onBackup) options.onBackup(original.bytes.slice(), { year: original.calendar.holiday_year, revision: original.pack.revision });
    let entered = false, enterUncertain = false, wrote = false;
    const acquire = async () => {
      const deadline = Date.now() + (options.busyTimeout ?? 90000);
      while (!entered) {
        check();
        // A lost ACK does not prove ENTER failed. Retain responsibility for
        // releasing maintenance until a definite device rejection or LEAVE.
        enterUncertain = true;
        try {
          await client.request(6, Uint8Array.of(77, 73, 71, 49));
          entered = true; enterUncertain = false; check();
        }
        catch (error) {
          // DOMException also has a numeric .code. Only ResourceClient's
          // explicit device errors confirm that the firmware rejected ENTER.
          if (error.device === true) enterUncertain = false;
          if (error.device !== true || error.code !== 2 || Date.now() >= deadline) throw error;
          progress('等待设备完成当前刷新…');
          await (options.pause || (ms => new Promise(resolve => setTimeout(resolve, ms))))(250);
        }
      }
    };
    const verify = async (pack, expectedBytes) => {
      const info = await client.inspect(5); check();
      if (!info || info.code !== 0 || info.crc !== pack.crc || info.revision !== pack.revision || info.length !== pack.payload.length)
        throw new Error('设备未确认日历资源校验通过');
      const back = await client.readPackage(original.partition); check();
      if (back.length !== 32 + pack.payload.length || back.some((value, i) => value !== expectedBytes[i]))
        throw new Error('日历资源完整回读不一致');
    };
    try {
      await acquire();
      const current = store.parsePackage(await client.readPackage(original.partition)); check();
      if (current.crc !== original.pack.crc || current.revision !== original.pack.revision ||
          current.payload.length !== original.pack.payload.length) throw new Error('设备日历已变化，请重新同步');
      wrote = true; options.onWrite?.();
      await client.upload(bytes, (done, total) => { check(); progress(`正在同步${options.subject || '历法数据'} ${Math.round(done * 100 / total)}%…`); }, original.partitions);
      check(); await verify(expected, bytes);
      await client.leave(); check(); entered = false;
      return { changed: true, ...range };
    } catch (error) {
      if (entered || enterUncertain || wrote) {
        try {
          check(); await client.request(5); check();
          if (wrote) {
            entered = false; await acquire();
            await client.upload(original.bytes, noop, original.partitions); check();
            await verify(original.pack, original.bytes);
          }
          await client.leave(); check();
        } catch (recovery) {
          const advice = wrote ? '请重新连接并用更新前备份恢复日历资源。'
            : '日历写入尚未开始；请重新连接后重试。';
          const failure = new Error(`${error.message}；${wrote ? '原日历恢复未完成' : '维护模式退出未确认'}：${recovery.message}。${advice}`);
          failure.recoveryIncomplete = true; failure.cause = error; throw failure;
        }
      }
      throw error;
    }
  }
  const api = { read, save, update };
  if (node) module.exports = api;
  else root.ChinaHolidaySync = api;
})(globalThis);
