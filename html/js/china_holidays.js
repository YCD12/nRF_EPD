(function (root) {
  'use strict';
  const SOURCE = 'NateScarlet/holiday-cn';
  const REPOSITORY = 'https://github.com/' + SOURCE;
  const LIMIT = 65536;
  const fail = message => { throw new Error(message); };
  function yearNumber(year, maximum = 4094) {
    if (!Number.isInteger(year) || year < 1900 || year > maximum) fail(`年份须为 1900–${maximum} 的整数`);
    return year;
  }
  function validDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  function paperUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && (url.hostname === 'gov.cn' || url.hostname.endsWith('.gov.cn')) &&
        !url.username && !url.password;
    } catch (_) { return false; }
  }
  function validateDocument(value, year) {
    yearNumber(year, 4095);
    if (!value || value.year !== year || !Array.isArray(value.days) || value.days.length > 732 ||
        !Array.isArray(value.papers) || value.papers.length > 32 || !value.papers.every(paperUrl))
      fail(`${year} 年数据格式错误或年份不匹配`);
    if ((!value.papers.length) !== (!value.days.length)) fail(`${year} 年公告或日期数据不完整`);
    const dates = new Map();
    for (const row of value.days) {
      if (!row || !validDate(row.date) || typeof row.isOffDay !== 'boolean' ||
          typeof row.name !== 'string' || !row.name.trim() || row.name.length > 100 ||
          Math.abs(Number(row.date.slice(0, 4)) - year) > 1) fail(`${year} 年包含无效日期或休班标记`);
      if (dates.has(row.date)) fail(`${year} 年包含重复日期：${row.date}`);
      dates.set(row.date, row);
    }
    return { ...value, published: value.papers.length > 0 && value.days.length > 0 };
  }
  function validateTable(value) {
    if (!value || !Number.isInteger(value.year)) fail('年度表缺少年份');
    yearNumber(value.year);
    if (!Array.isArray(value.days) || !value.days.length || value.days.length > 366) fail('年度表须含 1–366 条休班日期');
    const seen = new Set();
    const days = value.days.map(row => {
      if (!row || !validDate(row.date) || Number(row.date.slice(0, 4)) !== value.year ||
          typeof row.work !== 'boolean' || seen.has(row.date)) fail('年度表包含无效、重复或跨年日期');
      seen.add(row.date); return { date: row.date, work: row.work };
    }).sort((a, b) => a.date.localeCompare(b.date));
    return { year: value.year, days };
  }
  function normalize(year, current, following = null) {
    yearNumber(year);
    current = validateDocument(current, year);
    if (!current.published) fail(`${year} 年正式年度安排尚未发布，保留设备原数据`);
    if (following) following = validateDocument(following, year + 1);
    const rows = new Map(), papers = new Set(current.papers);
    let replaced = 0;
    for (const document of [current, following].filter(Boolean)) {
      if (!document.published) continue;
      for (const row of document.days) {
        if (Number(row.date.slice(0, 4)) !== year) continue;
        if (rows.has(row.date) && rows.get(row.date).work !== !row.isOffDay) ++replaced;
        rows.set(row.date, { date: row.date, work: !row.isOffDay });
      }
      document.papers.forEach(paper => papers.add(paper));
    }
    const table = validateTable({ year, days: [...rows.values()] });
    return { table, source: SOURCE, repository: REPOSITORY, papers: [...papers], replaced,
      warnings: following?.published ? [] : ['次年公告尚未取得；公布后请重新检查本年度的跨年安排。'] };
  }
  function endpoints(year) {
    yearNumber(year, 4095);
    return [`https://raw.githubusercontent.com/${SOURCE}/master/${year}.json`,
      `https://cdn.jsdelivr.net/gh/${SOURCE}@master/${year}.json`];
  }
  async function responseText(response) {
    const oversized = () => { throw Object.assign(new Error('在线年度表超过 64 KiB'), { invalidData: true }); };
    if (Number(response.headers?.get('content-length')) > LIMIT) oversized();
    if (!response.body?.getReader) {
      const text = await response.text();
      if (new TextEncoder().encode(text).length > LIMIT) oversized();
      return text;
    }
    const reader = response.body.getReader(), parts = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > LIMIT) { try { await reader.cancel(); } catch (_) {} oversized(); }
        parts.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.length; }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (error) { error.invalidData = true; throw error; }
  }
  async function documentFor(year, options) {
    const fetcher = options.fetch || root.fetch?.bind(root);
    if (!fetcher) fail('当前环境不能获取在线年度表');
    let lastError;
    const urls = endpoints(year);
    for (const url of urls) {
      if (options.signal?.aborted) fail('已取消获取年度表');
      const controller = new AbortController();
      const abort = () => controller.abort();
      options.signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, options.timeout ?? 8000);
      try {
        const response = await fetcher(url, { signal: controller.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (response.status === 404) {
          // Raw is authoritative for repository existence. A mirror's stale
          // 404 after a network failure must not be treated as unpublished.
          lastError = Object.assign(new Error(`${year} 年数据不存在`), { notFound: url === urls[0] });
          if (lastError.notFound) throw lastError;
          continue;
        }
        if (!response.ok) throw new Error(`数据源返回 HTTP ${response.status}`);
        // Fetch resolves once headers arrive. Interrupted/aborted body reads
        // are transport failures too; only complete but invalid data is fatal.
        const text = await responseText(response);
        try { return validateDocument(JSON.parse(text), year); }
        catch (error) { error.invalidData = true; throw error; }
      } catch (error) {
        if (options.signal?.aborted) fail('已取消获取年度表');
        if (error.invalidData || error.notFound) throw error;
        lastError = error;
      } finally {
        clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
      }
    }
    throw lastError || new Error('获取年度表失败');
  }
  async function fetchYear(year, options = {}, load = documentFor) {
    yearNumber(year);
    const current = await load(year, options);
    if (!current.published) throw Object.assign(new Error(`${year} 年正式年度安排尚未发布，保留设备原数据`), { unpublished: true });
    let following = null, missing = false;
    try { following = await load(year + 1, options); }
    catch (error) {
      if (options.signal?.aborted || error.invalidData) throw error;
      if (!error.notFound) throw new Error('无法核对次年数据，保留设备原表；请稍后重试：' + error.message);
      missing = true;
    }
    const result = normalize(year, current, following);
    if (missing) result.warnings = ['次年数据文件尚不存在；公布后请重新检查本年度的跨年安排。'];
    return { ...result, fetchedAt: new Date().toISOString() };
  }
  // Adjacent years share one source document for cross-year holidays.
  function checkYears(years, options) {
    const documents = new Map();
    const load = year => {
      if (!documents.has(year)) documents.set(year, documentFor(year, options));
      return documents.get(year);
    };
    return Promise.allSettled(years.map(year => fetchYear(year, options, load)));
  }
  function applyToCalendar(calendar, input) {
    const table = validateTable(input);
    if (!calendar || table.year < calendar.year_min || table.year > calendar.year_max)
      fail(`设备历法仅支持 ${calendar?.year_min ?? '?'}–${calendar?.year_max ?? '?'} 年，不能仅靠节假日表扩展年份`);
    return { ...calendar, holiday_year: table.year, holidays: table.days.map(row => ({
      month: Number(row.date.slice(5, 7)), day: Number(row.date.slice(8, 10)), work: row.work
    })) };
  }
  const api = { SOURCE, REPOSITORY, validDate, validateDocument, validateTable, normalize, endpoints, fetchYear, checkYears, applyToCalendar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ChinaHolidays = api;
})(globalThis);
