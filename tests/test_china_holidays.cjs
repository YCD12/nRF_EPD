'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('../html/js/china_holidays.js');
const paper = 'https://www.gov.cn/zhengce/notice.htm';
const doc = (year, days = [{ name: '元旦', date: `${year}-01-01`, isOffDay: true }]) => ({ year, papers: [paper], days });
const response = (value, status = 200) => ({ ok: status === 200, status, text: async () => JSON.stringify(value) });

test('two-year check shares cross-year documents and never proposes an unpublished table', async () => {
  for (const published of [false, true]) {
    const requests = [];
    const results = await h.checkYears([2026, 2027], { fetch: async url => {
      const year = Number(url.match(/(\d{4})\.json$/)[1]);
      requests.push(year);
      if (year === 2028) return response(null, 404);
      if (!published && year === 2027) return response({year, papers: [], days: []});
      return response(doc(year));
    } });
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, published ? 'fulfilled' : 'rejected');
    if (!published) assert.ok(results[1].reason.unpublished);
    assert.deepEqual(requests, published ? [2026, 2027, 2028] : [2026, 2027]);
  }
});

test('source dates map isOffDay to work without inventing normal weekends', () => {
  const result = h.normalize(2026, doc(2026, [
    { name: '春节', date: '2026-02-28', isOffDay: false },
    { name: '春节', date: '2026-02-16', isOffDay: true },
    { name: '跨年', date: '2025-12-31', isOffDay: true },
  ]));
  assert.deepEqual(result.table, { year: 2026, days: [
    { date: '2026-02-16', work: false }, { date: '2026-02-28', work: true },
  ] });
  assert.equal(result.warnings.length, 1);
});
test('following announcement supplies December and supersedes earlier cross-year arrangements', () => {
  const result = h.normalize(2026, doc(2026, [{ name: '跨年', date: '2026-12-31', isOffDay: false }]),
    doc(2027, [{ name: '元旦', date: '2026-12-31', isOffDay: true }, { name: '元旦', date: '2027-01-01', isOffDay: true }]));
  assert.deepEqual(result.table.days, [{ date: '2026-12-31', work: false }]);
  assert.equal(result.replaced, 1); assert.deepEqual(result.warnings, []);
});
test('unpublished placeholders, bad flags/dates, duplicate dates and unexpected papers are rejected', () => {
  assert.throws(() => h.normalize(2027, { year: 2027, papers: [], days: [] }), /尚未发布/);
  for (const change of [
    x => x.year++, x => x.days[0].date='2026-02-30', x => x.days[0].date='2026-2-01',
    x => x.days[0].isOffDay='false', x => x.days.push(x.days[0]), x => x.papers=['javascript:alert(1)'],
    x => x.days[0].date='2022-01-01', x => x.days[0].name='',
  ]) { const value=doc(2026); change(value); assert.throws(() => h.normalize(2026,value)); }
  assert.throws(() => h.validateTable({ year:2026,days:[] }));
  assert.throws(() => h.validateTable({ year:2026,days:[{date:'2027-01-01',work:false}] }));
});
test('current and following files are fetched with credential-free no-store requests', async () => {
  const calls=[];
  const result=await h.fetchYear(2026,{ fetch:async (url,options) => {
    calls.push(url); assert.equal(options.credentials,'omit'); assert.equal(options.cache,'no-store');
    assert.equal(options.referrerPolicy,'no-referrer'); return response(doc(calls.length===1?2026:2027));
  }});
  assert.equal(calls.length,2); assert.match(calls[1],/2027.json$/);
  assert.equal(result.table.year,2026); assert.ok(Date.parse(result.fetchedAt));
});
test('network failure falls back to fixed CDN; absent following year gives a warning', async () => {
  const calls=[];
  const result=await h.fetchYear(2026,{fetch:async url=>{
    calls.push(url);
    if(url.endsWith('/2027.json'))return response(null,404);
    if(url.includes('raw.githubusercontent.com'))throw new Error('network');
    return response(doc(2026));
  }});
  assert.equal(calls.length,3); assert.match(calls[1],/^https:\/\/cdn.jsdelivr.net/);
  assert.ok(result.warnings.length); assert.equal(result.table.days.length,1);
});
test('missing target year never falls back to another year or an empty table', async () => {
  const calls=[];
  await assert.rejects(h.fetchYear(2028,{fetch:async url=>{calls.push(url);return response(null,404);}}),/不存在/);
  assert.equal(calls.length,1); assert.ok(calls.every(url=>url.endsWith('2028.json')));
});
test('invalid current or following data fails closed instead of accepting a stale mirror', async () => {
  let calls=0;
  await assert.rejects(h.fetchYear(2026,{fetch:async()=>{calls++;return response(doc(2025));}}),/格式错误/);
  assert.equal(calls,1);
  await assert.rejects(h.fetchYear(2026,{fetch:async url=>response(doc(url.endsWith('2026.json')?2026:2028))}),/格式错误/);
});

test('an interrupted response body retries the mirror rather than marking data invalid',async()=>{
  const calls=[];
  const value=await h.fetchYear(2026,{fetch:async url=>{
    calls.push(url);
    if(url.endsWith('/2027.json'))return response(null,404);
    if(url.includes('raw.githubusercontent.com'))return {ok:true,status:200,text:async()=>{throw new Error('connection reset');}};
    return response(doc(2026));
  }});
  assert.equal(value.table.year,2026);assert.equal(calls.length,3);assert.match(calls[1],/cdn.jsdelivr/);
});

test('timeout while streaming a body retries the mirror and releases the reader',async()=>{
  let released=false;
  const value=await h.fetchYear(2026,{timeout:5,fetch:async(url,{signal})=>{
    if(url.endsWith('/2027.json'))return response(null,404);
    if(url.includes('cdn.jsdelivr'))return response(doc(2026));
    return {ok:true,status:200,body:{getReader:()=>({
      read:()=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('body timeout')),{once:true})),
      releaseLock(){released=true;},
    })}};
  }});
  assert.equal(value.table.year,2026);assert.equal(released,true);
});

test('malformed JSON, invalid UTF-8 and oversized content do not fall back to stale data',async()=>{
  for(const data of [
    {ok:true,status:200,text:async()=>'{invalid'},
    {ok:true,status:200,headers:{get:()=>65537}},
    {ok:true,status:200,body:{getReader:()=>{let once=false;return {
      async read(){if(once)return {done:true};once=true;return {done:false,value:Uint8Array.of(0xff)};},releaseLock(){},
    };}}},
  ]){
    let calls=0;
    await assert.rejects(h.fetchYear(2026,{fetch:async()=>{calls++;return data;}}));
    assert.equal(calls,1);
  }
});

test('the highest selectable year can still check its following announcement',async()=>{
  const value=await h.fetchYear(4094,{fetch:async url=>response(doc(url.endsWith('/4094.json')?4094:4095))});
  assert.equal(value.table.year,4094);
});
test('unreachable next-year data cannot erase previously known December arrangements',async()=>{
  await assert.rejects(h.fetchYear(2026,{fetch:async url=>{
    if(url.endsWith('2026.json'))return response(doc(2026));
    if(url.includes('raw.githubusercontent.com'))throw new Error('offline');
    return response(null,404); // A stale mirror does not prove the file is absent.
  }}),/无法核对次年/);
});
test('64 KiB limit covers headerless bodies and streamed responses', async () => {
  await assert.rejects(h.fetchYear(2026,{fetch:async()=>({ok:true,status:200,text:async()=>' '.repeat(65537)})}),/64 KiB/);
  let cancelled=false, reads=0;
  const reader={async read(){reads++;return {done:false,value:new Uint8Array(40000)};},async cancel(){cancelled=true;},releaseLock(){}};
  await assert.rejects(h.fetchYear(2026,{fetch:async()=>({ok:true,status:200,body:{getReader:()=>reader}})}),/64 KiB/);
  assert.equal(reads,2); assert.equal(cancelled,true);
});
test('timeout and caller cancellation terminate requests', async () => {
  const fetch=async(url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('timeout')),{once:true}));
  await assert.rejects(h.fetchYear(2026,{fetch,timeout:5}),/timeout/);
  const controller=new AbortController();controller.abort();
  await assert.rejects(h.fetchYear(2026,{fetch,signal:controller.signal}),/取消/);
});
test('CAL1 conversion changes only holiday_year and holidays and respects the calendar window', () => {
  const original={year_min:2025,year_max:2027,holiday_year:2025,holidays:[],text:{retained:true}};
  const next=h.applyToCalendar(original,{year:2026,days:[{date:'2026-01-04',work:true}]});
  assert.deepEqual(next.holidays,[{month:1,day:4,work:true}]);
  assert.equal(next.text,original.text); assert.equal(next.holiday_year,2026);assert.deepEqual(original.holidays,[]);
  assert.throws(()=>h.applyToCalendar(original,{year:2028,days:[{date:'2028-01-01',work:false}]}),/历法仅支持/);
});
