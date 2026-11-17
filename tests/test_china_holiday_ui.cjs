'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const holidays=require('../html/js/china_holidays.js');
const table={year:2026,days:[{date:'2026-01-01',work:false}]};
const result=()=>({table,source:holidays.SOURCE,repository:holidays.REPOSITORY,papers:['https://www.gov.cn/notice.htm'],warnings:[],fetchedAt:new Date().toISOString()});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(options={}){
  function node(){return {value:'',checked:true,disabled:false,hidden:false,textContent:'',children:[],listeners:{},classList:{toggle(){}},
    appendChild(child){this.children.push(child);},addEventListener(name,handler){this.listeners[name]=handler;},click(){}};}
  const elements=Object.fromEntries(['Year','Auto','Fetch','Sync','Export','Backup','Status','Preview','Panel'].map(x=>['chinaHoliday'+x,node()]));
  elements.chinaHolidayYear.value='2026';
  let fetches=0,saves=0,loads=0;
  const context=vm.createContext({console,setTimeout,clearTimeout,AbortController,Intl,Date,URL,Blob,
    document:{readyState:'complete',getElementById:id=>elements[id]||null,createElement:()=>node()},
    ChinaHolidays:{...holidays,fetchYear:async(...args)=>{fetches++;return options.fetch?options.fetch(...args):result();}},
    ConsoleUI:{ensureLazyWorkspaceBundle:async()=>{loads++;}},
    ExternalResourceInstaller:{saveHolidays:async(value,owner,settings)=>{saves++;return options.save?options.save(value,settings):{changed:true,year:value.year};}},
  });
  vm.runInContext(fs.readFileSync(require.resolve('../html/js/china_holiday_ui.js'),'utf8'),context);
  const info={connected:true,ready:true,busy:false,generation:1,deviceId:'one',supported:true,capabilities:0x10ff};
  return {api:context.ChinaHolidayUI,context,elements,info,counts:()=>({fetches,saves,loads})};
}
test('offline fetch/export is allowed and synchronization requires a connected capable device',async()=>{
  const f=fixture();await f.api.fetchTable();
  assert.equal(f.elements.chinaHolidayExport.disabled,false);assert.equal(f.elements.chinaHolidaySync.disabled,true);
  assert.equal(await f.api.synchronize(),false);assert.equal(f.counts().saves,0);
});
test('connection checks data once without writing; explicit sync uses the Full adapter',async()=>{
  const f=fixture();f.api.updateConnection(f.info);await tick();
  assert.equal(f.counts().fetches,1);assert.equal(f.counts().saves,0);
  assert.equal(f.elements.chinaHolidaySync.disabled,false);assert.equal(f.elements.chinaHolidayPanel.open,true);
  f.api.updateConnection({...f.info});await tick();assert.equal(f.counts().fetches,1);
  assert.equal(await f.api.synchronize(),true);assert.equal(f.counts().saves,1);assert.equal(f.counts().loads,1);
  assert.match(f.elements.chinaHolidayStatus.textContent,/回读核验/);
});
test('one-byte Full compatibility, zero capabilities and manual-check preference',async()=>{
  const f=fixture();f.api.updateConnection({...f.info,capabilities:null});await tick();
  assert.equal(f.elements.chinaHolidaySync.disabled,false);
  f.api.updateConnection({...f.info,capabilities:0});assert.equal(f.elements.chinaHolidaySync.disabled,true);
  const manual=fixture();manual.elements.chinaHolidayAuto.checked=false;manual.api.updateConnection(manual.info);await tick();
  assert.equal(manual.counts().fetches,0);
});
test('Lite uses its existing annual-table channel and a failed commit cannot show success',async()=>{
  const f=fixture();let calls=0;
  f.api.updateConnection({...f.info,capabilities:0x7e03,saveHolidayTable:async()=>{calls++;return false;}});await tick();
  assert.equal(await f.api.synchronize(),false);assert.equal(calls,1);assert.equal(f.counts().loads,0);
  assert.match(f.elements.chinaHolidayStatus.textContent,/未完成/);
  f.api.updateConnection({...f.info,capabilities:0x7e03,saveHolidayTable:async()=>({changed:false})});
  assert.equal(await f.api.synchronize(),true);assert.match(f.elements.chinaHolidayStatus.textContent,/无需重复写入/);
  for(const outcome of [undefined,null,{},0]){
    f.api.updateConnection({...f.info,capabilities:0x7e03,saveHolidayTable:async()=>outcome});
    assert.equal(await f.api.synchronize(),false);assert.match(f.elements.chinaHolidayStatus.textContent,/未完成|尚未确认/);
  }
});
test('disconnect aborts a pending automatic fetch; a late reply cannot enable synchronization',async()=>{
  let finish,signal;
  const f=fixture({fetch:async(y,options)=>{signal=options.signal;return new Promise(resolve=>{finish=resolve;});}});
  f.api.updateConnection(f.info);await tick();
  f.api.updateConnection({...f.info,connected:false,ready:false,generation:2});
  assert.equal(signal.aborted,true);finish(result());await tick();
  assert.equal(f.elements.chinaHolidaySync.disabled,true);assert.match(f.elements.chinaHolidayStatus.textContent,/取消/);
});
test('another connection arriving while Full tools load cannot receive the previous sync',async()=>{
  const f=fixture();f.api.updateConnection(f.info);await tick();
  f.context.ConsoleUI.ensureLazyWorkspaceBundle=async()=>{f.api.updateConnection({...f.info,generation:2,deviceId:'two'});};
  assert.equal(await f.api.synchronize(),false);assert.equal(f.counts().saves,0);
  assert.match(f.elements.chinaHolidayStatus.textContent,/连接已变化/);
});
test('invalid year and busy state disable sync; undefined Full result cannot show success',async()=>{
  const f=fixture({save:async()=>undefined});f.api.updateConnection(f.info);await tick();
  f.elements.chinaHolidayYear.value='';f.elements.chinaHolidayYear.listeners.input();
  assert.equal(f.elements.chinaHolidaySync.disabled,true);
  f.elements.chinaHolidayYear.value='2026';f.api.updateConnection({...f.info,busy:true});
  assert.equal(await f.api.synchronize(),false);
  f.api.updateConnection(f.info);assert.equal(await f.api.synchronize(),false);
  assert.match(f.elements.chinaHolidayStatus.textContent,/尚未确认/);
});
test('one explicit action fetches and synchronizes; a failed fetch never calls the device adapter',async()=>{
  const f=fixture();f.elements.chinaHolidayAuto.checked=false;f.api.updateConnection(f.info);
  assert.equal(f.elements.chinaHolidaySync.disabled,false);
  assert.equal(await f.api.fetchAndSynchronize(),true);assert.equal(f.counts().fetches,1);assert.equal(f.counts().saves,1);
  const failed=fixture({fetch:async()=>{throw new Error('offline');}});
  failed.elements.chinaHolidayAuto.checked=false;failed.api.updateConnection(failed.info);
  assert.equal(await failed.api.fetchAndSynchronize(),false);assert.equal(failed.counts().saves,0);
});
