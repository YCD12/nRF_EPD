'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../html/js', name), 'utf8');

function fixture() {
  const elements = new Map(), logs = [], writes = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: id === 'epddriver' ? '07' : 20, style: {}, childNodes: [],
      classList: {toggle() {}, remove() {}},
    });
    return elements.get(id);
  };
  const context = vm.createContext({
    console, Uint8Array, DataView, TextEncoder, TextDecoder, URL, URLSearchParams,
    setTimeout, clearTimeout, Date, Promise, window: {},
    document: {readyState:'test', getElementById:element, querySelectorAll:()=>[], addEventListener() {}},
    record: message => logs.push(message), capture: packet => writes.push(Array.from(packet)),
  });
  const run = code => vm.runInContext(code, context);
  run(read('main.js'));
  run(`addLog=record; gattServer={connected:true}; bleDevice={gatt:{connected:true}};
    epdCharacteristic={writeValueWithResponse:async packet=>capture(packet)};`);
  const identity = bytes => {
    context.identity = new DataView(Uint8Array.from(bytes).buffer);
    run('applyDeviceIdentity(identity); updateButtonStatus()');
  };
  return {run, context, element, logs, writes, identity};
}

test('both Lite screen profiles enable calendar upload only after negotiating record 6', async () => {
  for (const identity of [[0x21, 1, 3, 0x7e], [0x21, 1, 0x1b, 0x7f]]) {
    const f = fixture();
    f.identity(identity);
    const check = 'devicePacketSupported([0x27, 0, 6, 1, 1])';
    assert.equal(f.run(check), false);
    f.run(`holidayRequest = async () => {
      const reply = new Uint8Array(20);
      reply[19] = 2;
      return reply;
    };`);
    await f.run('loadHolidayStatus({})');
    assert.equal(f.run(check), true);
    f.run('disconnect()');
    assert.equal(f.run(check), false);
  }
});

test('same version identifies lite/full by product bits and restores controls across reconnect', () => {
  const f=fixture();
  f.identity([0x21,1,3,0x7e]);
  assert.equal(f.element('firmwareProfile').innerText,'Lite 精简版');
  for(const id of ['clockmodebutton','legacyclockbutton','todocalendarmodebutton','todofullmodebutton']) {
    assert.equal(f.element(id).style.display,'none'); assert.equal(f.element(id).disabled,true);
  }
  assert.equal(f.element('liteHolidaySettings').hidden,false);
  assert.equal(f.element('liteBroadcastSettings').hidden,false);
  assert.equal(f.run('deviceWorkspaceAvailable("externalResources")'),false);
  f.run('disconnect()');
  assert.equal(f.element('firmwareProfile').innerText,'—');
  assert.equal(f.run('deviceWorkspaceAvailable("externalResources")'),true);
  f.run('gattServer={connected:true}; epdCharacteristic={};');
  f.identity([0x21,1,0xff,0x10]);
  assert.equal(f.element('firmwareProfile').innerText,'Full 完整版');
  assert.equal(f.element('clockmodebutton').style.display,'');
  assert.equal(f.element('legacyclockbutton').style.display,'inline-block');
  assert.equal(f.element('todofullmodebutton').disabled,false);
  assert.equal(f.element('liteHolidaySettings').hidden,true);
  assert.equal(f.run('deviceWorkspaceAvailable("externalResources")'),true);
});

test('4.2 Lite allows only fullscreen TODO and internal personal records', () => {
  const f = fixture();
  f.identity([0x21, 1, 0x1b, 0x7f]);
  assert.equal(f.run('deviceWorkspaceAvailable("todoWorkspace")'), true);
  assert.equal(f.run('deviceModeSupported(4)'), false);
  assert.equal(f.run('deviceModeSupported(5)'), true);
  assert.equal(f.run('devicePacketSupported([0x27,2,4,1,1])'), true);
  assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), true);
  assert.equal(f.run('devicePacketSupported([0x24,0])'), false);
  assert.equal(f.run('devicePacketSupported([0x24,2])'), true);
  assert.equal(f.run('devicePacketSupported([0x26,6])'), false);
  f.identity([0x21, 1, 0xff, 0x10]);
  assert.equal(f.run('deviceModeSupported(4)'), true);
  assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), false);
});

test('old one-byte identity keeps compatibility; explicit zero caps and unknown product are not full', () => {
  const f=fixture();
  f.identity([0x21]);
  assert.match(f.element('firmwareProfile').innerText,/类型未上报/);
  assert.equal(f.run('deviceSupports(5)'),true);
  f.identity([0x21,1,0,0]);
  assert.equal(f.run('deviceSupports(5)'),false);
  assert.equal(f.run('deviceModeSupported(1)'),false);
  f.identity([0x21,1,3,0x80]);
  assert.equal(f.element('firmwareProfile').innerText,'未知产品类型');
  assert.equal(f.run('deviceModeSupported(1)'),true);
});

test('incompatible/truncated identity fails while a compatible extended prefix is accepted', () => {
  for(const bytes of [[],[0x21,1],[0x21,1,3],[0x21,2,3,0x7e]]) {
    const f=fixture(); assert.throws(()=>f.identity(bytes),/不兼容/);
    assert.deepEqual(f.writes,[]);
  }
  const f=fixture(); f.identity([0x21,1,3,0x7e,99]);
  assert.equal(f.element('firmwareProfile').innerText,'Lite 精简版');
});

test('only product 3 with broadcast capability exposes demand mode and GPIO across reconnect', () => {
  const f=fixture();
  for(const [high,supported] of [[0x14,false],[0x7e,false],[0x84,false],[0xc4,true],[0xc0,false]]) {
    f.identity([0x21,1,3,high]);
    assert.equal(f.run('deviceOnDemandWakeSupported()'),supported);
    assert.equal(f.element('liteOnDemandOption').hidden,!supported);
    assert.equal(f.element('liteOnDemandOption').disabled,!supported);
    assert.equal(f.element('liteWakeupPin').hidden,!supported);
    assert.equal(f.element('liteWakeupPin').disabled,!supported);
    assert.equal(f.element('liteWakeupPinLabel').hidden,!supported);
    if(!supported) assert.equal(f.element('liteBroadcastMode').value,'0');
  }
  f.identity([0x21,1,3,0xc4]);
  assert.equal(f.element('firmwareProfile').innerText,'类型 3');
  assert.equal(f.element('liteBroadcastMode').disabled,false);
  assert.match(f.element('liteBroadcastHint').textContent,/按需模式/);
  f.identity([0x21,1,3,0x7e]);
  assert.doesNotMatch(f.element('liteBroadcastHint').textContent,/按需|GPIO/);
  f.identity([0x21]);assert.equal(f.run('deviceOnDemandWakeSupported()'),false);
});

test('raw packets cannot bypass the product restriction; constant broadcasting is retained', async () => {
  for(const high of [0x14,0x7e,0x84]) {
    const f=fixture();f.identity([0x21,1,3,high]);
    assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x27,1,2,1,9,1,0x40,6,1,0))'),false);
    assert.deepEqual(f.writes,[]);
    assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x27,1,2,1,9,0,0x40,6,1,0))'),true);
  }
  const f=fixture();f.identity([0x21,1,3,0xc4]);
  assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x27,1,2,1,9,1,0x40,6,1,0))'),true);
});

test('legacy Lite demand readback recovers to a constant setting without rewriting GPIO', async () => {
  const f=fixture();f.identity([0x21,1,3,0x7e]);
  f.run(`lastDeviceConfig=Uint8Array.from([20,19,6,5,4,3,2,7,16,18,255,1,0,0]);
    broadcastRequest=async()=>Uint8Array.from([0xad,0,2,1,0,1,0x40,6,1,0,1,0x40,6,1,0,0]);`);
  await f.run('loadBroadcastSettings()');
  assert.equal(f.element('liteBroadcastMode').value,'0');
  assert.equal(f.element('liteBroadcastInterval').value,'1000');
  assert.equal(f.element('liteWakeupPin').value,'');
  assert.match(f.element('liteBroadcastState').textContent,/不支持按需唤醒/);
  assert.deepEqual(f.writes,[]);
});

test('save rejects injected demand mode before any config read or write', async () => {
  const f=fixture();f.identity([0x21,1,3,0x7e]);
  f.element('liteBroadcastMode').value='1';
  f.run(`runDeviceOperation=async(kind,action)=>action({});
    readMigrationConfig=async()=>{throw new Error('unexpected GPIO read');};`);
  await assert.rejects(f.run('saveBroadcastSettings()'),/仅支持产品类型 3/);
  assert.deepEqual(f.writes,[]);
});

test('Lite interval-only save commits constant mode and never touches the recovery config', async () => {
  const f=fixture();f.identity([0x21,1,3,0x7e]);
  f.element('liteBroadcastInterval').value='1250';
  f.run(`const broadcastCalls=[];
    broadcastRequest=async(op,payload)=>{
      broadcastCalls.push([op,payload]);
      return op ? new Uint8Array(14) : Uint8Array.from([0xad,0,2,1,0,0,0xd0,7,1,0,0,0xd0,7,1,0,0]);
    };
    readMigrationConfig=async()=>{throw new Error('unexpected GPIO read');};`);
  assert.equal(await f.run('saveBroadcastSettings()'),true);
  assert.deepEqual(JSON.parse(f.run('JSON.stringify(broadcastCalls)')),[[1,[0,0xd0,7,1,0]],[0,[]]]);
  assert.deepEqual(f.writes,[]);
});

test('lite rejects unsupported direct mode, config, time, resource and raw writes before GATT', async () => {
  const f=fixture(); f.identity([0x21,1,3,0x7e]);
  for(const mode of [2,3,4,5]) {
    assert.equal(await f.run(`sendTimeCommand(${mode},'test')`),false);
    assert.equal(await f.run(`writeRawPacket(Uint8Array.of(0x22,${mode},1))`),false);
    assert.equal(await f.run(`writeRawPacket(Uint8Array.of(0x20,0,0,0,0,8,${mode}))`),false);
    assert.equal(await f.run(`writeRawPacket(Uint8Array.from([0x90,...Array(11).fill(0),${mode},0,0]))`),false);
  }
  for(const packet of [[0x24,2],[0x26,0],[0x27,0,9,1,1]]) {
    f.context.packet=Uint8Array.from(packet);
    assert.equal(await f.run('writeRawPacket(packet)'),false);
  }
  assert.deepEqual(f.writes,[]);
  for(const packet of [[0x23,0,0,0,0,8],[0x30,0,0,1],[0x27,0,2,1,1],[0x27,0,3,1,1]]) {
    f.context.packet=Uint8Array.from(packet);
    assert.equal(await f.run('writeRawPacket(packet)'),true);
  }
  assert.equal(f.writes.length,4);
  f.identity([0x21,1,0xff,0x10]);
  assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x22,3,1))'),true);
  assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x26,0))'),true);
});

test('late UC8179 config notification cannot re-enable lite full-screen clock', () => {
  const f=fixture(); f.identity([0x21,1,3,0x7e]);
  const driver=f.element('epddriver');
  const option={value:'07',textContent:'UC8179',getAttribute:()=>null};
  driver.options=[option]; driver.querySelector=()=>option;
  f.run('updateDitcherOptions=()=>{};');
  f.context.packet=new DataView(Uint8Array.from([1,2,3,4,5,6,7,7,0,0,0,1,0,0]).buffer);
  f.run('handleNotify(packet)');
  assert.equal(f.element('legacyclockbutton').style.display,'none');
  assert.equal(f.element('legacyclockbutton').disabled,true);
});

function navigationFixture() {
  const nodes=new Map(), events=new Map();
  let activeElement=null;
  const node=(id,attributes={})=>{
    const listeners=new Map();
    const n={id,hidden:false,style:{},value:'draft stays',attributes,
      classList:{add(){},remove(){}},
      getAttribute:key=>attributes[key],setAttribute:(key,value)=>{attributes[key]=value;},
      removeAttribute:key=>{delete attributes[key];},
      addEventListener:(key,callback)=>{listeners.set(key,callback);},
      focus:()=>{activeElement=n;}, contains:child=>child===n,
      querySelector:()=>null, closest:()=>n, insertBefore(){},
      dispatch:(key,event={})=>listeners.get(key)?.({preventDefault(){},...event}),
    };
    nodes.set(id,n); return n;
  };
  const ids=['deviceConnection','imageWorkspace','todoWorkspace','calendarWorkspace','externalResources'];
  const panels=ids.map(id=>node(id));
  const links=ids.map(id=>node('link-'+id,{href:'#'+id}));
  const shortcut=node('shortcut',{'data-workspace-link':'todoWorkspace'});
  node('workspaceNav').querySelectorAll=()=>links;
  node('workspaceViewport');
  const location={hash:'#todoWorkspace'};
  const sandbox={console,setTimeout,clearTimeout,URL,location,navigator:{},
    history:{replaceState(_s,_t,hash){location.hash=hash;},pushState(_s,_t,hash){location.hash=hash;}},
    document:{readyState:'loading',getElementById:id=>nodes.get(id)||null,
      createElement:()=>node('loading-hint'),
      querySelector:()=>null,querySelectorAll:selector=>selector==='[data-workspace-link]'?[shortcut]:[],
      addEventListener(){},get activeElement(){return activeElement;}},
    addEventListener:(key,callback)=>events.set(key,callback),
    deviceWorkspaceAvailable:id=>!sandbox.lite || !ids.slice(2).includes(id),
  };
  sandbox.window=sandbox;
  const context=vm.createContext(sandbox);
  vm.runInContext(read('console_ui.js'),context);
  context.ConsoleUI.init();
  return {context,panels,links,shortcut,location,events};
}

test('navigation hides unsupported workspaces without unmounting drafts; hashes and keyboard obey capabilities', () => {
  const f=navigationFixture();
  assert.equal(f.panels[2].hidden,false);
  f.context.lite=true;
  f.context.ConsoleUI.updateConnection({connected:true});
  assert.deepEqual(f.links.map(link=>link.hidden),[false,false,true,true,true]);
  assert.equal(f.shortcut.hidden,true);
  assert.equal(f.panels[0].hidden,false);
  assert.equal(f.location.hash,'#deviceConnection');
  assert.equal(f.panels[2].value,'draft stays');
  f.links[0].dispatch('keydown',{key:'End'});
  assert.equal(f.context.document.activeElement,f.links[1]);
  f.location.hash='#externalResources/advanced'; f.events.get('hashchange')();
  assert.equal(f.location.hash,'#deviceConnection');
  assert.equal(f.panels[4].hidden,true);
  f.context.lite=false; f.context.ConsoleUI.updateConnection({connected:false});
  assert(f.links.every(link=>!link.hidden)); assert.equal(f.shortcut.hidden,false);
  f.links[2].dispatch('click');
  assert.equal(f.panels[2].hidden,false); assert.equal(f.panels[2].value,'draft stays');
});
