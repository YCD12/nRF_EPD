'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const store=require('../html/js/resource_store.js');
const builder=require('../html/js/resource_builder.js');
const calendar=require('../html/js/calendar_sync.js');

test('Lite checks only GET chunks, compares holiday CRC and keeps holes between ranges', async () => {
  const bytes = calendar.encodeLite(calendar.selectYears(calendar.bundledData,2031,2032),123);
  const offsets = [];
  const context = vm.createContext({
    setTimeout, clearTimeout, TextDecoder, Uint8Array, DataView,
    window:{CalendarSync:calendar}, document:{getElementById:()=>null},
    send(packet) {
      const [cmd,op,record,schema,token,lo,hi] = packet;
      assert.deepEqual([cmd,op,record,schema],[0x27,0,6,1]);
      const offset = lo + 256*hi;
      offsets.push(offset);
      context.reply = new DataView(Uint8Array.of(0xad,op,record,token,0,lo,hi,bytes.length,0,
        ...bytes.slice(offset,offset+11)).buffer);
      vm.runInContext('handleNotify(reply)', context);
    },
    table:{year:2027, days:[{date:'2027-01-01',work:false}]}, bytes,
  });
  vm.runInContext(fs.readFileSync(require.resolve('../html/js/main.js'),'utf8'),context);
  const inventory = await vm.runInContext(`appVersion=0x21; gattServer={connected:true};
    liteCalendarSyncSupported=true; deviceCapabilities=0x7e03; addLog=()=>{};
    epdCharacteristic={writeValueWithResponse:send};
    DeviceOperations.current={generation:connectionGeneration,characteristic:epdCharacteristic};
    const raw=encodeHolidayTable(table,2026,2032);
    readCalendarInventory(DeviceOperations.current,
      {year:2027,min:2026,max:2032,length:raw.length,crc:holidayCrc32(raw)},
      {length:bytes.length,max:123,crc:holidayCrc32(bytes)})`,context);
  assert.deepEqual(offsets,[0,11,22]);
  assert.ok(inventory.matchesHoliday(context.table));
  assert.equal(inventory.matchesHoliday({year:2027,days:[{date:'2027-01-01',work:true}]}),false);
  assert.deepEqual(calendar.availableYears(inventory,2026).missing,[2030]);
});

test('Full inventory reads only STATUS and READ from the installed ERS packages', async () => {
  const template = require('../html/resources/default-project.json');
  const flash = new Uint8Array(524288);
  const bundle = store.prepareBundle(template.files.map(f => ({
    name: f.name, bytes: Uint8Array.from(Buffer.from(f.base64, 'base64')),
  })));
  for (const {pack} of bundle.packages) {
    const offset = bundle.partitions.find(p => p.id === pack.id).offset;
    flash.set(builder.wrap(pack.id,pack.payload,pack.revision),offset);
  }
  const ops = new Set();
  const context = vm.createContext({
    setTimeout, clearTimeout, TextDecoder, Uint8Array, DataView,
    window:{EPDResourceStore:store, EPDResourceBuilder:builder, CalendarSync:calendar},
    document:{getElementById:()=>({value:244})},
    send(bytes) {
      const [cmd, op, token] = bytes;
      assert.equal(cmd, 0x26);
      ops.add(op);
      const offset = op === 1 ? new DataView(bytes.buffer).getUint32(3,true) : 0;
      const payload = op === 0 ? [0x1b,1,0,0,0,0,0,0,0,0,8,0] :
        flash.slice(offset,offset+bytes[7]);
      context.reply = new DataView(Uint8Array.of(0xa7,op,token,0,...payload).buffer);
      vm.runInContext('handleNotify(reply)',context);
    },
  });
  vm.runInContext(fs.readFileSync(require.resolve('../html/js/main.js'),'utf8'),context);
  const inventory = await vm.runInContext(`appVersion=0x21; gattServer={connected:true};
    epdCharacteristic={writeValueWithResponse:send};
    DeviceOperations.current={generation:connectionGeneration,characteristic:epdCharacteristic};
    readCalendarInventory(DeviceOperations.current)`,context);
  assert.deepEqual([...ops],[0,1]);
  assert.equal(inventory.holidayYear,2026);
  assert.equal(inventory.covers(2027),true);
  assert.equal(vm.runInContext('calendarReader',context),null);
});
test('shared connection hook distinguishes old Full fallback, explicit zero caps and Lite adapter',()=>{
  const nodes=new Map();const element=id=>{
    if(!nodes.has(id))nodes.set(id,{value:'',style:{},dataset:{},setAttribute(){},removeAttribute(){},classList:{toggle(){},add(){},remove(){}}});
    return nodes.get(id);
  };
  let info;
  const context=vm.createContext({console,setTimeout,clearTimeout,TextEncoder,TextDecoder,Uint8Array,DataView,
    window:{ChinaHolidayUI:{updateConnection:value=>{info=value;}}},
    document:{readyState:'test',addEventListener(){},getElementById:element,querySelectorAll(){return[];}},
  });
  vm.runInContext(fs.readFileSync(require.resolve('../html/js/main.js'),'utf8'),context);
  vm.runInContext(`updateModeButtons=()=>{}; updateFirmwareVersionDisplay=()=>{};
    gattServer={connected:true};bleDevice={id:'one'};appVersion=0x21;
    globalThis.setTestIdentity=bytes=>{
      if(typeof applyDeviceIdentity==='function')applyDeviceIdentity(new DataView(Uint8Array.from(bytes).buffer));
      updateButtonStatus();
    };`,context);
  context.setTestIdentity([0x21]);assert.equal(info.capabilities,null);assert.equal(info.supported,true);
  if(vm.runInContext(`typeof applyDeviceIdentity==='function'`,context)){
    context.setTestIdentity([0x21,1,0,0]);assert.equal(info.capabilities,0);
    context.setTestIdentity([0x21,1,3,0x7e]);assert.equal(info.capabilities,0x7e03);
    assert.equal(typeof info.saveHolidayTable,'function');
  }
});
