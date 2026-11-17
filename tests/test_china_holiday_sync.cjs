'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const sync=require('../html/js/china_holiday_sync.js');
const store=require('../html/js/resource_store.js');
const builder=require('../html/js/resource_builder.js');
const fs=require('node:fs'), vm=require('node:vm');
const template=require('../html/resources/default-project.json');
const originalBundle=store.prepareBundle(template.files.map(f=>({name:f.name,bytes:new Uint8Array(Buffer.from(f.base64,'base64'))})));
const calendar=()=>builder.decodeCalendar(originalBundle.packages.find(x=>x.pack.id===5).pack.payload);
const table={year:2026,days:[{date:'2026-01-01',work:false},{date:'2026-01-04',work:true}]};
function fixture(options={}) {
  const model=calendar(), calls=[],uploads=[];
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
      return {code:0,revision:p.revision,length:p.payload.length,crc:p.crc ^ (corrupt?1:0)};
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
