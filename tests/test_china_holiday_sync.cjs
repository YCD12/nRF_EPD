'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const sync=require('../html/js/china_holiday_sync.js');
const store=require('../html/js/resource_store.js');
const builder=require('../html/js/resource_builder.js');
const calendarSync=require('../html/js/calendar_sync.js');
const preview=require('../html/js/ui_tools/ui_preview.js');
const publishedCalendar=calendarSync.bundledData;
const fs=require('node:fs'), vm=require('node:vm');
const template=require('../html/resources/default-project.json');
const originalBundle=store.prepareBundle(template.files.map(f=>({name:f.name,bytes:new Uint8Array(Buffer.from(f.base64,'base64'))})));
const calendar=()=>builder.decodeCalendar(originalBundle.packages.find(x=>x.pack.id===5).pack.payload);
const table={year:2026,days:[{date:'2026-01-01',work:false},{date:'2026-01-04',work:true}]};
test('device inventories distinguish missing years, edited data and Lite override gaps', () => {
  const full = calendar();
  const snapshot = calendarSync.fullInventory(full);
  assert.deepEqual(calendarSync.availableYears(snapshot,2026),{missing:[2028,2029,2030,2031,2032],different:[]});
  full.jieqi_year_bits[full.jieqi_year_bits.length-1] ^= 1;
  assert.deepEqual(calendarSync.availableYears(snapshot,2026).different,[2027]);
  assert.equal(snapshot.matchesHoliday(table),false);
  const override = calendarSync.encodeLite(calendarSync.selectYears(publishedCalendar,2031,2032),123);
  const lite = calendarSync.liteInventory({min:2026,max:2032,length:20,year:2027},override,()=>true);
  assert.deepEqual(calendarSync.availableYears(lite,2026),{missing:[2030],different:[]});
  assert.ok(lite.matchesHoliday({year:2026}));
  assert.ok(lite.matchesHoliday({year:2027}));
  override[8] ^= 1;
  assert.deepEqual(calendarSync.availableYears(lite,2026).different,[]);
  override[15] ^= 1;
  assert.deepEqual(calendarSync.availableYears(lite,2026).different,[2031]);
});
function fixture(options={}) {
  const model=options.model ?? calendar(), calls=[],uploads=[];
  const payload=builder.encodeCalendar(model);
  const initial=builder.wrap(5,payload,options.revision??7).slice(0,32+payload.length);
  let data=initial.slice(),closed=false,uploaded=false,enterTries=0,failedWrite=false,failedLeave=false,tampered=false,entered=false;
  const partition={id:5,type:5,offset:0x4000,size:options.capacity??16384};
  const client={
    async status(){return Uint8Array.of(0xa7,0,0,options.code??0,options.flags??0x13,1,0,entered?1:0,0,0,0,0,0,0,8,0);},
    async partitions(){return [partition];},
    async inspect(id){
      assert.equal(id,5);const p=store.parsePackage(data);
      const corrupt=uploaded && options.badVerify && !tampered;
      if(corrupt)tampered=true;
      return {code:0,revision:p.revision,length:p.payload.length,crc:(p.crc ^ (corrupt?1:0)) >>> 0};
    },
    async readPackage(p){
      assert.equal(p.id,5);calls.push('read:5');
      if(options.disconnectAtRead && calls.length===options.disconnectAtRead)closed=true;
      const bytes=data.slice();
      if(uploaded && options.corruptReadAfterUpload && !tampered){tampered=true;bytes[34]^=128;}
      return bytes;
    },
    async request(op){
      calls.push(`request:${op}`);
      if(op===6){
        enterTries++;
        if(enterTries <= (options.busy??0))throw Object.assign(new Error('busy'),{device:true,code:2});
        entered=true;
        if(options.lostEnterAck)throw Object.assign(new Error('ENTER ACK lost'),options.transportCode===undefined?{}:{code:options.transportCode});
        if(options.changeBeforeWrite && !uploaded){data=builder.wrap(5,payload,9).slice(0,32+payload.length);}
      }
      if(op===7)entered=false;
      if(op===7 && options.failLeave && !failedLeave){failedLeave=true;throw new Error('LEAVE ACK lost');}
      return new Uint8Array();
    },
    async leave(){return this.request(7);},
    async upload(bytes,progress,partitions){
      assert.equal(partitions[0].id,5); const p=store.parsePackage(bytes);assert.equal(p.id,5);
      uploads.push(bytes.slice()); uploaded=true;
      data=bytes.slice(0,32+p.payload.length);progress(p.payload.length,p.payload.length);
      if(options.failWrite && !failedWrite){failedWrite=true;throw new Error('write failed');}
    },
  };
  return {client,initial,model,calls,uploads,data:()=>data,entered:()=>entered,check:()=>{if(closed)throw new Error('connection changed');}};
}
test('Full sync changes only CAL1 annual days; complete readback precedes LEAVE',async()=>{
  const f=fixture();let backup,metadata;
  assert.deepEqual(await sync.save(f.client,table,{onBackup:(x,info)=>{backup=x;metadata=info;},assertCurrent:f.check}),{changed:true,year:2026});
  assert.deepEqual(backup,f.initial);assert.equal(f.uploads.length,1);
  assert.deepEqual(metadata,{year:f.model.holiday_year,revision:7});
  const pack=store.parsePackage(f.data()),next=builder.decodeCalendar(pack.payload);
  assert.equal(pack.revision,8);assert.equal(next.holiday_year,2026);
  assert.deepEqual(next.holidays,[{month:1,day:1,work:false},{month:1,day:4,work:true}]);
  for(const key of Object.keys(f.model).filter(key=>!['holiday_year','holidays'].includes(key)))assert.deepEqual(next[key],f.model[key]);
  assert.equal(f.calls.at(-2),'read:5');assert.equal(f.calls.at(-1),'request:7');
});
test('matching table is a read-only no-op and never acquires maintenance',async()=>{
  const f=fixture(),same={year:f.model.holiday_year,days:f.model.holidays.map(x=>({date:`${f.model.holiday_year}-${String(x.month).padStart(2,'0')}-${String(x.day).padStart(2,'0')}`,work:x.work}))};
  assert.equal((await sync.save(f.client,same)).changed,false);assert.equal(f.uploads.length,0);
  assert.ok(f.calls.every(x=>!x.startsWith('request:')));
});
test('Full calendar sync extends only the calculation tables and verifies the resulting package', async () => {
  const f = fixture();
  const update = current => calendarSync.merge(current, publishedCalendar);
  assert.deepEqual(await sync.update(f.client, update), { changed: true, min: 2025, max: 2032 });
  const next = builder.decodeCalendar(store.parsePackage(f.data()).payload);
  for (const [key, value] of Object.entries(f.model))
    if (!Object.hasOwn(publishedCalendar, key)) assert.deepEqual(next[key], value, key);
  assert.deepEqual(calendarSync.selectYears(next, 2026, 2032), publishedCalendar);
  assert.equal(next.solar_new_year[1], f.model.solar_new_year[1]);
  assert.equal((await sync.update(f.client, update)).changed, false);
  assert.equal(f.uploads.length, 1);
});

test('Full can add the last selectable year and fills the gap without removing existing years', async () => {
  const f = fixture();
  const selected = calendarSync.selectYears(publishedCalendar, 2032, 2032);
  const update = current => calendarSync.merge(current, selected, publishedCalendar);
  assert.deepEqual(await sync.update(f.client, update), { changed: true, min: 2025, max: 2032 });
  const next = builder.decodeCalendar(store.parsePackage(f.data()).payload);
  assert.deepEqual(calendarSync.selectYears(next, 2028, 2032), calendarSync.selectYears(publishedCalendar, 2028, 2032));
  assert.deepEqual(calendarSync.selectYears(next, 2025, 2027), calendarSync.selectYears(f.model, 2025, 2027));
  assert.throws(() => calendarSync.merge(f.model, selected), /缺少 2028 年/);
});

test('Full uses the selected pre-Spring-Festival row after confirming changes to existing dates', async () => {
  const model = { ...calendar(), ...calendarSync.selectYears(publishedCalendar, 2026, 2029) };
  // Keep spring boundaries and year length but move a large month within 2029.
  model.lunar_month_days[model.lunar_month_days.length - 1] ^= (1 << 1) | (1 << 3);
  const f = fixture({model}), selected = calendarSync.selectYears(publishedCalendar, 2030, 2030);
  const edit = (current, confirm) => calendarSync.merge(current, selected, publishedCalendar, confirm);
  await assert.rejects(sync.update(f.client, current => edit(current, years => {
    assert.deepEqual(years, [2029]);
    return false;
  })), /2029 年/);
  assert.equal(f.uploads.length, 0);
  assert.ok(!f.calls.includes('request:6'));
  await sync.update(f.client, current => edit(current, years => {
    assert.deepEqual(years, [2029]);
    return true;
  }));
  const next = builder.decodeCalendar(store.parsePackage(f.data()).payload);
  assert.deepEqual(preview.lunar(next, 2030, 1, 4), {year:2029, month:12, day:1, leap:0});
  assert.deepEqual(next.jieqi_year_bits.slice(0, model.jieqi_year_bits.length), model.jieqi_year_bits);
});

test('calendar sync validates dates and packs the same year tables for both Lite profiles', () => {
  const bytes = calendarSync.encodeLite(publishedCalendar, 123), view = new DataView(bytes.buffer);
  assert.equal(calendarSync.liteYears(123), 16);
  assert.equal(bytes.length, 60);
  assert.deepEqual([view.getUint16(0, true), view.getUint16(2, true)], [2026, 2032]);
  const offset = 4 + 7 * (2030 - 2025), row = view.getUint32(offset, true);
  assert.equal(row >> 17, (2 << 5) | 3);
  assert.equal(row & 0x1ffff, 2900);
  assert.deepEqual(Array.from(bytes.slice(offset + 4, offset + 7)), [156, 162, 152]);
  const single = calendarSync.selectYears(publishedCalendar, 2030, 2030);
  assert.deepEqual(single.solar_new_year, [2029, 1038925, 1039427]);
  assert.deepEqual(single.lunar_month_days, [2029, 6822, 2900]);
  assert.equal(calendarSync.encodeLite(single, 123).length, 18);
  assert.throws(() => calendarSync.selectYears(publishedCalendar, 2025, 2026), /连续年份/);
  assert.throws(() => calendarSync.selectYears(publishedCalendar, 2032, 2030), /连续年份/);
  const invalid = structuredClone(publishedCalendar);
  ++invalid.solar_new_year[5];
  assert.throws(() => calendarSync.encodeLite(invalid, 123), /不一致/);
  assert.throws(() => calendarSync.encodeLite(publishedCalendar, 25), /连续年份/);
});

test('web year fields send the selected interval and enforce the device capacity', async () => {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { files: [], events: {}, addEventListener(name, callback) { this.events[name] = callback; } });
    return elements.get(id);
  };
  element('calendarStartYear').value = '2026';
  element('calendarEndYear').value = '2032';
  const context = { document: { getElementById: element }, DeviceOperations: { begin: () => ({}), end() {} } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../html/js/calendar_sync.js'), 'utf8'), context);
  let saved;
  context.CalendarSync.updateConnection({ connected: true, ready: true, generation: 1, lite: true, liteCapacity: 25,
    saveLite: async data => { saved = data; return { changed: true, min: data.year_min, max: data.year_max }; } });
  const button = element('syncCalendarData'), start = element('calendarStartYear'), end = element('calendarEndYear');
  assert.equal(button.disabled, true);
  assert.match(element('calendarDataCapacity').textContent, /2 个连续年份/);
  start.value = '2031';
  start.events.input();
  assert.equal(button.disabled, false);
  await button.events.click();
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), calendarSync.selectYears(publishedCalendar, 2031, 2032));
  const file = element('calendarDataFile');
  file.files = [{ text: async () => JSON.stringify(calendarSync.selectYears(publishedCalendar, 2029, 2030)) }];
  await file.events.change();
  assert.deepEqual([start.value, end.value], [2029, 2030]);
  end.value = '2028';
  end.events.input();
  assert.equal(button.disabled, true);
});
test('invalid year, no hot reload/VERIFY, capacity and revision overflow fail before erasing',async()=>{
  for(const [options,value] of [
    [{},{year:2028,days:[{date:'2028-01-01',work:false}]}],
    [{flags:1},table],[{capacity:128},table],[{revision:0xffffffff},table],[{code:4},table],
  ]){
    const f=fixture(options);await assert.rejects(sync.save(f.client,value));
    assert.equal(f.uploads.length,0);assert.ok(!f.calls.includes('request:6'));
  }
});
test('resource changed during acquire is detected without overwriting it',async()=>{
  const f=fixture({changeBeforeWrite:true});await assert.rejects(sync.save(f.client,table),/已变化/);
  assert.equal(f.uploads.length,0);assert.equal(store.parsePackage(f.data()).revision,9);
  assert.equal(f.calls.at(-1),'request:7');
});
test('busy screen is awaited and every retry checks connection ownership',async()=>{
  const f=fixture({busy:2}),pauses=[];
  await sync.save(f.client,table,{assertCurrent:f.check,pause:async ms=>pauses.push(ms)});
  assert.deepEqual(pauses,[250,250]);assert.equal(f.uploads.length,1);
  const stopped=fixture({disconnectAtRead:1});await assert.rejects(sync.save(stopped.client,table,{assertCurrent:stopped.check}),/connection changed/);
  assert.equal(stopped.uploads.length,0);
});
test('failed write restores the exact old package and leaves the maintenance session',async()=>{
  const f=fixture({failWrite:true});await assert.rejects(sync.save(f.client,table),/write failed/);
  assert.equal(f.uploads.length,2);assert.deepEqual(f.data(),f.initial);assert.equal(f.calls.at(-1),'request:7');
});
test('lost LEAVE ACK reacquires maintenance before rollback',async()=>{
  const f=fixture({failLeave:true});await assert.rejects(sync.save(f.client,table),/LEAVE ACK lost/);
  assert.deepEqual(f.data(),f.initial);assert.equal(f.uploads.length,2);
  assert.ok(f.calls.filter(x=>x==='request:6').length>=2);
});

test('lost ENTER ACK releases possible maintenance without writing calendar data',async()=>{
  const f=fixture({lostEnterAck:true});
  await assert.rejects(sync.save(f.client,table),/ENTER ACK lost/);
  assert.equal(f.entered(),false);assert.equal(f.uploads.length,0);
  assert.deepEqual(f.data(),f.initial);assert.equal(f.calls.at(-1),'request:7');
});

test('numeric browser transport errors do not count as definite device rejections',async()=>{
  for(const transportCode of [2,19]){
    const f=fixture({lostEnterAck:true,transportCode});
    await assert.rejects(sync.save(f.client,table,{busyTimeout:0}),/ENTER ACK lost/);
    assert.equal(f.entered(),false);assert.equal(f.uploads.length,0);
    assert.equal(f.calls.at(-1),'request:7');
  }
});

test('definite ENTER BUSY expiry never aborts a maintenance session it did not acquire',async()=>{
  const f=fixture({busy:99});
  await assert.rejects(sync.save(f.client,table,{busyTimeout:0}),/busy/);
  assert.ok(!f.calls.includes('request:5'));assert.ok(!f.calls.includes('request:7'));
  assert.equal(f.uploads.length,0);
});

test('failure to release uncertain ENTER is reported with reconnect guidance',async()=>{
  const f=fixture({lostEnterAck:true}),request=f.client.request;
  f.client.request=async(op,...args)=>{if(op===7)throw new Error('radio lost');return request(op,...args);};
  await assert.rejects(sync.save(f.client,table),error=>error.recoveryIncomplete && /重新连接/.test(error.message));
  assert.equal(f.uploads.length,0);
});
test('mismatched verification or complete readback triggers recovery before any success',async()=>{
  for(const options of [{badVerify:true},{corruptReadAfterUpload:true}]){
    const f=fixture(options);await assert.rejects(sync.save(f.client,table),/校验通过|回读不一致/);
    assert.deepEqual(f.data(),f.initial);assert.equal(f.uploads.length,2);
  }
});
test('failed rollback is explicitly reported, never reported as success',async()=>{
  const f=fixture({failWrite:true});const upload=f.client.upload;
  f.client.upload=async(...args)=>{if(f.uploads.length)throw new Error('radio lost');return upload(...args);};
  await assert.rejects(sync.save(f.client,table),error=>error.recoveryIncomplete && /恢复未完成/.test(error.message));
});

function timedPreflight(phase=0) {
  let now=0,nextTimer=0,released=false,held;
  const timers=new Map(),packets=[],memory=fixture();
  const context={Uint8Array,DataView,module:{exports:{}},Date:{now:()=>now},
    setTimeout(callback,delay){const id=++nextTimer;timers.set(id,{at:now+delay,callback});return id;},
    clearTimeout(id){timers.delete(id);}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../html/js/resource_store.js'),'utf8'),context);
  let client;
  const reply=packet=>{
    const data=packet[1]===0?Uint8Array.of(0xa7,0,packet[2],0,0x13,1,0,0,0,0,0,0,0,0,8,0)
      :Uint8Array.of(0xa7,packet[1],packet[2],0);
    client.receive(data);
  };
  client=new context.module.exports.ResourceClient(async packet=>{
    packets.push(packet.slice());
    if(packet[1]===phase&&!released)held=packet.slice();else reply(packet);
  });
  client.partitions=memory.client.partitions;client.inspect=memory.client.inspect;
  client.readPackage=async()=>{if(phase===1)await client.request(1);return memory.initial.slice();};
  const settle=async()=>{for(let i=0;i<32;i++)await Promise.resolve();};
  const advance=async ms=>{
    const end=now+ms;
    for(;;){const next=[...timers.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next||next[1].at>end)break;now=next[1].at;timers.delete(next[0]);next[1].callback();await settle();}
    now=end;await settle();
  };
  const same={year:memory.model.holiday_year,days:memory.model.holidays.map(x=>({
    date:`${memory.model.holiday_year}-${String(x.month).padStart(2,'0')}-${String(x.day).padStart(2,'0')}`,work:x.work}))};
  return {client,packets,settle,advance,same,release(){released=true;reply(held);}};
}

test('Full preflight waits through a 28-second refresh at status or raw read, then restores ordinary timeouts',async()=>{
  for(const phase of [0,1]){
    const f=timedPreflight(phase),messages=[];let done=false;
    const job=sync.save(f.client,f.same,{progress:x=>messages.push(x)}).finally(()=>{done=true;});job.catch(()=>{});
    await f.settle();await f.advance(28000);
    assert.equal(done,false);assert.equal(f.packets.filter(x=>x[1]===phase).length,1);
    f.release();assert.equal((await job).changed,false);assert.equal(f.client.timeout,5000);
    assert.ok(messages.some(x=>x.includes('等待设备响应')));assert.ok(f.packets.every(x=>x[1]===0||x[1]===1));
  }
});

test('a silent Full preflight still times out after three 30-second attempts without entering or writing',async()=>{
  const f=timedPreflight();const job=sync.save(f.client,f.same);job.catch(()=>{});
  await f.settle();await f.advance(90000);await assert.rejects(job,/资源请求超时/);
  assert.equal(f.client.timeout,5000);assert.equal(f.packets.length,3);assert.ok(f.packets.every(x=>x[1]===0));
});

test('disconnect cancels a waiting preflight immediately and restores the session timeout',async()=>{
  const f=timedPreflight();const job=sync.save(f.client,f.same);job.catch(()=>{});
  await f.settle();f.client.disconnect();await assert.rejects(job);
  assert.equal(f.client.timeout,5000);assert.equal(f.packets.length,1);
});

for (const scenario of ['same','missing','custom','disconnect','newer','override','cancel','full','offline']) {
  test('current-year shortcut respects existing calendar and connection: '+scenario, async () => {
    const elements = new Map(), writes = [];
    function element(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener(name, fn) { this[name] = fn; } });
      return elements.get(id);
    }
    const owner = {};
    let active = null;
    const check = token => { assert.equal(token,owner); assert.equal(active,owner); };
    const context = {
      Intl: { DateTimeFormat: class { format(){ return '2026'; } } },
      document: {getElementById:element}, confirm:()=>scenario!=='cancel',
      DeviceOperations: {begin(){active=owner;return owner;},assert:check,end(token){check(token);active=null;}},
      ChinaHolidays: {
        validateTable: value => value,
        async fetchYear(){
          if (scenario==='offline') throw Error('offline');
          if (scenario==='disconnect') context.CalendarSync.updateConnection({generation:2,ready:false});
          return {table};
        },
      },
      ConsoleUI:{ensureLazyWorkspaceBundle:async()=>{}},
      ExternalResourceInstaller: {async saveCalendar(data,available,token){
        check(token); assert.equal(data.year_min,2026); writes.push('calendar'); return {changed:true};
      }},
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../html/js/calendar_sync.js'),'utf8'),context);
    context.CalendarSync.updateConnection({
      generation:1,connected:true,ready:true,deviceId:'a',lite:scenario!=='full',full:scenario==='full',
      syncClock:async token=>{check(token);writes.push('clock');return true;},
      readInventory:async token=>{check(token);return {
        covers:()=>!['missing','override','full'].includes(scenario), differs:()=>scenario==='custom',
        hasOverride:scenario==='override', holidayYear:scenario==='newer'?2027:2026,
        matchesHoliday:()=>scenario==='same',
      };},
      saveLite:async(data,token)=>{check(token);writes.push('calendar');return {changed:true};},
      saveAnnual:async(value,token)=>{check(token);writes.push('annual');return true;},
    });
    await element('calendarQuickSync').click();
    assert.deepEqual(writes,scenario==='cancel'?[]:['missing','full'].includes(scenario)?
      ['clock','calendar','annual']:['clock']);
    assert.equal(active,null);
    if(scenario==='offline') assert.match(element('calendarQuickStatus').textContent,/时间已确认.*offline/);
  });
}
