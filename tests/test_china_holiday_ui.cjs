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
  function node(){return {value:'',checked:true,disabled:false,hidden:false,open:false,textContent:'',children:[],listeners:{},dataset:{},classList:{toggle(){}},
    appendChild(child){this.children.push(child);child.parentNode=this;},remove(){this.parentNode=null;},addEventListener(name,handler){this.listeners[name]=handler;},click(){}};}
  const elements=Object.fromEntries(['Year','Auto','Fetch','Sync','Export','Backup','BackupInfo','Warnings','Status','Preview','Panel','Summary','Overview','Manual'].map(x=>['chinaHoliday'+x,node()]));
  if(options.inventory) for (const id of ['annualUpdates','calendarCheck','holidayCheck','reviewCalendar','reviewHolidays','calendarDataPanel']) elements[id]=node();
  if(options.manualForm)elements.liteHolidaySettings=node();
  elements.chinaHolidayYear.value='2026';
  let fetches=0,saves=0,loads=0;
  const context=vm.createContext({console,setTimeout,clearTimeout,AbortController,Intl,Date,URL,Blob,
    document:{readyState:'complete',body:node(),getElementById:id=>elements[id]||null,createElement:()=>node()},
    ChinaHolidays:{...holidays,fetchYear:async(...args)=>{fetches++;return options.fetch?options.fetch(...args):result();}},
    ConsoleUI:{ensureLazyWorkspaceBundle:async()=>{loads++;}},
    ExternalResourceInstaller:{saveHolidays:async(value,owner,settings)=>{saves++;return options.save?options.save(value,settings):{changed:true,year:value.year};}},
  });
  vm.runInContext(fs.readFileSync(require.resolve('../html/js/china_holiday_ui.js'),'utf8'),context);
  const info={connected:true,ready:true,busy:false,generation:1,deviceId:'one',supported:true,capabilities:0x10ff};
  return {api:context.ChinaHolidayUI,context,elements,info,counts:()=>({fetches,saves,loads})};
}

test('connection suggests next year, opens preview only on request, and discards late results', async () => {
  const f = fixture({inventory:true});
  const year = Number(new Intl.DateTimeFormat('en',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date()));
  const info = {...f.info, inventory: {holidayYear:year, matchesHoliday:t=>t.year===year, covers:()=>true}};
  f.context.CalendarSync = {availableYears:()=>({missing:[2031,2032],different:[]})};
  const results = [year,year+1].map(y=>({status:'fulfilled',value:{...result(),table:{year:y,days:[{date:y+'-01-01',work:false}]}}}));
  f.context.ChinaHolidays.checkYears = async () => results;
  f.api.updateConnection(info); await tick();
  assert.match(f.elements.calendarCheck.textContent,/2031、2032/);
  assert.ok(f.elements.holidayCheck.textContent.includes((year+1)+' 年可同步'));
  const toggle = checked => {
    f.elements.chinaHolidayAuto.checked = checked;
    f.elements.chinaHolidayAuto.listeners.change();
  };
  toggle(false);
  assert.equal(f.elements.annualUpdates.hidden,true);
  toggle(true); await tick();
  assert.equal(f.elements.annualUpdates.hidden,false);
  assert.equal(f.elements.chinaHolidayPanel.open,false);
  f.elements.reviewHolidays.listeners.click();
  assert.equal(f.elements.chinaHolidayPanel.open,true);
  assert.equal(Number(f.elements.chinaHolidayYear.value),year+1);
  assert.equal(f.elements.reviewHolidays.hidden,false);
  assert.deepEqual(f.counts(),{fetches:0,saves:0,loads:0});
  let finish;
  f.context.ChinaHolidays.checkYears = () => new Promise(resolve=>{finish=resolve;});
  f.api.updateConnection({...info,generation:2});
  f.api.updateConnection({...info,generation:3,connected:false,ready:false});
  finish(results); await tick();
  assert.equal(f.elements.annualUpdates.hidden,true);
  assert.equal(f.counts().saves,0);
});
test('offline fetch/export is allowed and synchronization requires a connected capable device',async()=>{
  const f=fixture();await f.api.fetchTable();
  assert.equal(f.elements.chinaHolidayExport.disabled,false);assert.equal(f.elements.chinaHolidaySync.disabled,true);
  assert.equal(await f.api.synchronize(),false);assert.equal(f.counts().saves,0);
});
test('connection checks data once without writing; explicit sync uses the Full adapter',async()=>{
  const f=fixture();f.api.updateConnection(f.info);await tick();
  assert.equal(f.counts().fetches,1);assert.equal(f.counts().saves,0);
  assert.equal(f.elements.chinaHolidaySync.disabled,false);assert.equal(f.elements.chinaHolidayPanel.open,false);
  assert.match(f.elements.chinaHolidaySummary.textContent,/2026.*已获取.*待核对设备/);
  f.api.updateConnection({...f.info});await tick();assert.equal(f.counts().fetches,1);
  assert.equal(await f.api.synchronize(),true);assert.equal(f.counts().saves,1);assert.equal(f.counts().loads,1);
  assert.match(f.elements.chinaHolidayStatus.textContent,/回读核验/);
  assert.match(f.elements.chinaHolidaySummary.textContent,/已同步/);
  assert.equal(f.elements.chinaHolidaySummary.dataset.state,'success');
});

test('toggling checks after a calendar write cannot reuse the old inventory',async()=>{
  const f=fixture({inventory:true});
  f.context.CalendarSync={availableYears:()=>({missing:[2032],different:[]})};
  f.context.ChinaHolidays.checkYears=async()=>[];
  f.api.updateConnection({...f.info,inventory:{}});
  await tick();
  assert.equal(f.elements.annualUpdates.hidden,false);
  f.api.invalidateDeviceTable();
  for(const checked of [false,true]){
    f.elements.chinaHolidayAuto.checked=checked;
    f.elements.chinaHolidayAuto.listeners.change();
  }
  await tick();
  assert.equal(f.elements.annualUpdates.hidden,true);
  assert.equal(f.counts().saves,0);
});

test('automatic refresh and cached reconnection preserve the user disclosure choice',async()=>{
  const f=fixture();f.elements.chinaHolidayPanel.open=true;
  f.api.updateConnection(f.info);await tick();
  assert.equal(f.elements.chinaHolidayPanel.open,true);
  f.elements.chinaHolidayPanel.open=false;
  f.api.updateConnection({...f.info,generation:2});await tick();
  assert.equal(f.elements.chinaHolidayPanel.open,false);assert.equal(f.counts().fetches,1);
});

test('verified device status cannot carry across devices, disconnects or selected years',async()=>{
  const f=fixture();f.elements.chinaHolidayAuto.checked=false;f.api.updateConnection(f.info);
  await f.api.fetchTable();assert.ok(!f.elements.chinaHolidaySummary.textContent.includes('已同步'));
  await f.api.synchronize();assert.match(f.elements.chinaHolidaySummary.textContent,/已同步/);
  f.elements.chinaHolidayYear.value='2027';f.elements.chinaHolidayYear.listeners.input();
  assert.equal(f.elements.chinaHolidayOverview.hidden,true);assert.equal(f.elements.chinaHolidayPreview.hidden,true);
  assert.ok(!f.elements.chinaHolidaySummary.textContent.includes('已同步'));
  f.api.updateConnection({...f.info,deviceId:'two',generation:2});
  f.elements.chinaHolidayYear.value='2026';f.elements.chinaHolidayYear.listeners.input();
  assert.ok(!f.elements.chinaHolidaySummary.textContent.includes('已同步'));
  f.api.updateConnection({...f.info,connected:false,ready:false,generation:3});
  assert.equal(f.elements.chinaHolidaySummary.dataset.state,'neutral');
});

test('failed fetch is visible on a collapsed card without opening it or writing a device',async()=>{
  const f=fixture({fetch:async()=>{throw new Error('offline');}});
  f.api.updateConnection(f.info);await tick();
  assert.match(f.elements.chinaHolidaySummary.textContent,/获取失败/);
  assert.equal(f.elements.chinaHolidaySummary.dataset.state,'error');
  assert.equal(f.elements.chinaHolidayPanel.open,false);assert.equal(f.counts().saves,0);
});

test('existing Lite manual form is moved intact into more methods; Full needs no form',()=>{
  const f=fixture({manualForm:true});
  assert.equal(f.elements.liteHolidaySettings.parentNode,f.elements.chinaHolidayManual);
  assert.equal(f.elements.chinaHolidayManual.children[0],f.elements.liteHolidaySettings);
  assert.equal(fixture().elements.chinaHolidayManual.children.length,0);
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

test('external calendar writes invalidate verified state without polling; own writes can finish verification',async()=>{
  const f=fixture({save:async()=>{f.api.invalidateDeviceTable();return {changed:true,year:2026};}});
  f.elements.chinaHolidayAuto.checked=false;f.api.updateConnection(f.info);
  await f.api.fetchAndSynchronize();assert.match(f.elements.chinaHolidaySummary.textContent,/已同步/);
  f.api.updateConnection({...f.info,busy:true});f.api.updateConnection(f.info);
  assert.equal(f.elements.chinaHolidaySummary.dataset.state,'success');
  f.api.invalidateDeviceTable();
  assert.equal(f.elements.chinaHolidaySummary.dataset.state,'neutral');
  assert.match(f.elements.chinaHolidayStatus.textContent,/重新核对/);
  f.elements.chinaHolidayYear.value='2027';f.elements.chinaHolidayYear.listeners.input();
  f.elements.chinaHolidayYear.value='2026';f.elements.chinaHolidayYear.listeners.input();
  assert.doesNotMatch(f.elements.chinaHolidaySummary.textContent,/已同步|与设备一致/);
  assert.deepEqual(f.counts(),{fetches:1,saves:1,loads:1});
});

test('cross-year warnings are visible outside details and remain after sync; changing year hides them',async()=>{
  const warning='次年公告尚未取得；公布后请重新检查跨年安排。';
  const f=fixture({fetch:async()=>({...result(),warnings:[warning]})});
  f.elements.chinaHolidayAuto.checked=false;f.api.updateConnection(f.info);
  await f.api.fetchAndSynchronize();
  assert.equal(f.elements.chinaHolidayWarnings.hidden,false);
  assert.equal(f.elements.chinaHolidayWarnings.textContent,warning);
  assert.match(f.elements.chinaHolidaySummary.textContent,/已同步.*有提醒/);
  assert.equal(f.elements.chinaHolidayPanel.open,false);
  f.elements.chinaHolidayYear.value='2027';f.elements.chinaHolidayYear.listeners.input();
  assert.equal(f.elements.chinaHolidayWarnings.hidden,true);
  const clean=fixture();await clean.api.fetchTable();assert.equal(clean.elements.chinaHolidayWarnings.hidden,true);
});

test('backup retains original year/revision and device identity across disconnects and other devices',async()=>{
  const bytes=Uint8Array.of(1,2,3);
  const f=fixture({save:async(_,settings)=>{
    settings.onBackup(bytes,{year:2025,revision:7});return {changed:true,year:2026};
  }});
  f.elements.chinaHolidayAuto.checked=false;f.api.updateConnection(f.info);await f.api.fetchAndSynchronize();
  f.api.updateConnection({...f.info,deviceId:'two',generation:2});
  assert.equal(f.elements.chinaHolidayBackup.hidden,false);
  assert.match(f.elements.chinaHolidayBackupInfo.textContent,/one.*2025.*7/);
  assert.match(f.elements.chinaHolidayBackupInfo.textContent,/不同/);
  let blob,name,attached;
  f.context.URL={createObjectURL(value){blob=value;return 'blob:backup';},revokeObjectURL(){}};
  f.context.setTimeout=callback=>callback();
  f.context.document.createElement=()=>({remove(){},click(){name=this.download;attached=this.parentNode===f.context.document.body;}});
  f.elements.chinaHolidayBackup.listeners.click();
  assert.equal(attached,true);assert.match(name,/calendar-one-2025-v7-\d{8}T\d{6}Z\.ers$/);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),bytes);
  f.api.updateConnection({...f.info,connected:false,ready:false,generation:3});
  assert.equal(f.elements.chinaHolidayBackup.hidden,false);
});
