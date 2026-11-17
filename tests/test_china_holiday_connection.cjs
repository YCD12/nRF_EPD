'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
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
