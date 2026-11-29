'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const context = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, TextDecoder,
    Uint8Array, DataView, window: {},
    document: { readyState: 'test', addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../html/js/main.js'), 'utf8'), context);
  vm.runInContext('addLog = () => {}; showToast = () => {};', context);
  return context;
}

test('broadcast ACK is routed before the 14-byte configuration fallback', () => {
  const context = fixture();
  const bytes = new Uint8Array(20);
  bytes.set([0xad, 1, 2, 9, 0], 3);
  context.packet = new DataView(bytes.buffer, 3, 14);
  vm.runInContext(`lastDeviceConfig = new Uint8Array([42]);
    globalThis.received = null;
    broadcastWaiter = { generation: connectionGeneration, token: 9, op: 1, record: 2,
      resolve: value => { received = value; } };
    handleNotify(packet);`, context);
  assert.equal(vm.runInContext('received.length', context), 14);
  assert.equal(vm.runInContext('lastDeviceConfig[0]', context), 42);
});

test('Bluetooth settings replies must match connection, token, operation and record', () => {
  for (const mismatch of ['generation: connectionGeneration - 1, token: 9, op: 1',
    'generation: connectionGeneration, token: 8, op: 1',
    'generation: connectionGeneration, token: 9, op: 0',
    'generation: connectionGeneration, token: 9, op: 1, record: 7']) {
    const context = fixture();
    context.packet = new DataView(Uint8Array.from([0xad, 1, 2, 9, 0]).buffer);
    vm.runInContext(`globalThis.received = null;
      broadcastWaiter = { record: 2, ${mismatch}, resolve: value => { received = value; } };
      handleNotify(packet);`, context);
    assert.equal(vm.runInContext('received', context), null);
  }
});

test('TIME_STATUS uses the notification view offset and preserves config', () => {
  const context = fixture();
  const bytes = new Uint8Array(30);
  const packet = new DataView(bytes.buffer, 5, 20);
  packet.setUint8(0, 0xac);
  packet.setUint8(1, 1);
  packet.setUint8(2, 1);
  packet.setUint8(3, 1);
  packet.setUint32(4, 1794355200, true);
  packet.setUint8(8, 1);
  packet.setUint8(12, 17);
  context.packet = packet;
  vm.runInContext('lastDeviceConfig = new Uint8Array([42]); handleNotify(packet);', context);
  assert.equal(vm.runInContext('deviceTimeStatus.lastDate', context), 1794355200);
  assert.equal(vm.runInContext('deviceTimeStatus.needsSync', context), true);
  assert.equal(vm.runInContext('deviceTimeStatus.token', context), 17);
  assert.equal(vm.runInContext('lastDeviceConfig[0]', context), 42);
});

test('malformed AC packets never enter the 14-byte config fallback', () => {
  for (const length of [14, 19, 21]) {
    const context = fixture();
    const bytes = new Uint8Array(length);
    bytes[0] = 0xac;
    context.packet = new DataView(bytes.buffer);
    vm.runInContext('lastDeviceConfig = new Uint8Array([42]); handleNotify(packet);', context);
    assert.equal(vm.runInContext('lastDeviceConfig[0]', context), 42);
    assert.equal(vm.runInContext('deviceTimeStatus', context), null);
  }
});

test('TIME_STATUS rejects stale generations and accepts 16-bit rollover', () => {
  const context = fixture();
  const packet = new DataView(new ArrayBuffer(20));
  packet.setUint8(0, 0xac);
  packet.setUint8(8, 1);
  context.packet = packet;
  for (const [generation, expected] of [[65534, 65534], [65533, 65534], [0, 0], [65535, 0]]) {
    packet.setUint16(10, generation, true);
    vm.runInContext('handleNotify(packet)', context);
    assert.equal(vm.runInContext('deviceTimeStatus.generation', context), expected);
  }
});

test('holiday JSON validates dates, bounds, duplicates and HOL1 roundtrip', () => {
  const context = fixture();
  vm.runInContext(`globalThis.value = {year:2027,days:[{date:'2027-12-31',work:false},{date:'2027-01-01',work:true}]};
    globalThis.encoded = encodeHolidayTable(value,2026,2027);
    globalThis.decoded = decodeHolidayTable(encoded,2026,2027);`, context);
  assert.equal(context.encoded.length, 20);
  assert.equal(context.encoded[16], 1);
  assert.equal(context.encoded[17], 2);
  assert.equal(context.decoded.days[0].date, '2027-01-01');
  for (const bad of [
    {year:2028,days:[]}, {year:2027,days:[{date:'2027-02-29',work:false}]},
    {year:2027,days:[{date:'2026-01-01',work:false}]},
    {year:2027,days:[{date:'2027-01-01',work:1}]},
    {year:2027,days:[{date:'2027-01-01',work:false},{date:'2027-01-01',work:true}]},
  ]) {
    context.bad = bad;
    assert.throws(() => vm.runInContext('encodeHolidayTable(bad,2026,2027)', context));
  }
  vm.runInContext('encoded[18] ^= 1', context);
  assert.throws(() => vm.runInContext('decodeHolidayTable(encoded,2026,2027)', context));
});

test('holiday replies match record, token, operation and connection before config fallback', () => {
  for (const [record, token, op, gen, expected] of [[3,9,4,0,true], [2,9,4,0,false],
    [3,8,4,0,false], [3,9,3,0,false], [3,9,4,-1,false]]) {
    const context = fixture();
    const bytes = new Uint8Array(14);bytes.set([0xad,op,record,token,0]);
    context.packet = new DataView(bytes.buffer);
    vm.runInContext(`lastDeviceConfig = new Uint8Array([42]);globalThis.received = null;
      holidayWaiter = {generation:connectionGeneration+${gen},token:9,op:4,record:3,resolve:value=>{received=value;}};
      handleNotify(packet);`, context);
    assert.equal(!!context.received, expected);
    assert.equal(vm.runInContext('lastDeviceConfig[0]', context),42);
  }
});

function holidayUploadFixture() {
  const context = fixture();
  vm.runInContext(`
      globalThis.packets=[];globalThis.saved=null;globalThis.staged=null;globalThis.calendarInvalidations=0;
      window.ChinaHolidayUI={invalidateDeviceTable(){calendarInvalidations++;}};
    globalThis.elements = {
      mtusize:{value:20}, liteHolidayState:{textContent:''},
      liteHolidayFile:{files:[{size:100,text:async()=>JSON.stringify({year:2027,days:[{date:'2027-01-01',work:false}]})}]}
    };
    document.getElementById = id => elements[id] || null;
      runDeviceOperation = async (kind,action) => {
        const owner={generation:connectionGeneration,characteristic:epdCharacteristic};
        DeviceOperations.current=owner;
        try{return await action(owner);}finally{DeviceOperations.current=null;}
      };
    write = async (cmd,payload) => {
      const q=Uint8Array.from([cmd,...payload]);packets.push(q);
      if(q.length>20) throw new Error('MTU20 exceeded');
      let r=Uint8Array.from([0xad,q[1],3,q[4],0]);
      if(q[1]===0 && q.length===5) {
        r=new Uint8Array(20);r.set([0xad,0,3,q[4],0]);const v=new DataView(r.buffer);
        v.setUint16(5,2026,true);v.setUint16(7,2027,true);
        if(saved) {v.setUint16(9,2027,true);v.setUint16(11,saved.length,true);v.setUint32(13,holidayCrc32(saved),true);}
      } else if(q[1]===0) {
        const offset=q[5]|q[6]<<8, chunk=saved.slice(offset,offset+11);
        r=new Uint8Array(9+chunk.length);r.set([0xad,0,3,q[4],0,offset&255,offset>>8,saved.length&255,saved.length>>8]);r.set(chunk,9);
      } else if(q[1]===2) {
        staged=new Uint8Array(q[9]|q[10]<<8);r=Uint8Array.from([...r,0,0]);
      } else if(q[1]===3) {
        const offset=q[5]|q[6]<<8, chunk=q.slice(10);
        if(holidayCrc16(chunk)!==(q[8]|q[9]<<8)) throw new Error('chunk CRC');
        staged.set(chunk,offset);const end=offset+chunk.length;r=Uint8Array.from([...r,end&255,end>>8]);
      } else if(q[1]===4) {
        saved=staged;r=new Uint8Array(13);r.set([0xad,4,3,q[4],0]);new DataView(r.buffer).setUint32(9,holidayCrc32(saved),true);
      }
      handleNotify(new DataView(r.buffer));return true;
    };
  `, context);
  return context;
}

test('personal reads use wider packets, fall back for earlier firmware and cache only verified records', async () => {
  for (const [mtu, modern, expectedReads] of [[20, true, 11], [244, true, 3], [244, false, 12]]) {
    const context = fixture();
    context.mtu = mtu;
    context.modern = modern;
    vm.runInContext(`
      globalThis.requests = [];
      globalThis.saved = Uint8Array.from({ length: 114 }, (_, index) => index);
      saved[0] = 112; saved[1] = 0;
      bleDevice = { id: 'one' };
      document.getElementById = id => id === 'mtusize' ? { value: mtu } : null;
      write = async (cmd, payload) => {
        const [, record, schema, token] = payload;
        requests.push(payload.slice());
        let reply;
        if (payload.length === 4) {
          reply = new Uint8Array(13);
          const fields = new DataView(reply.buffer);
          fields.setUint16(5, 1548, true);
          fields.setUint16(7, saved.length, true);
          fields.setUint32(9, holidayCrc32(saved), true);
        } else if (schema === 2 && !modern) {
          reply = Uint8Array.of(0xad, 0, record, token, 1);
        } else {
          const offset = payload[4] | payload[5] << 8;
          const chunk = saved.slice(offset, offset + (schema === 2 ? 55 : 11));
          reply = new Uint8Array(9 + chunk.length);
          new DataView(reply.buffer).setUint16(5, offset, true);
          new DataView(reply.buffer).setUint16(7, saved.length, true);
          reply.set(chunk, 9);
        }
        reply.set([0xad, 0, record, token]);
        handleNotify(new DataView(reply.buffer));
        return true;
      };`, context);
    const read = () => vm.runInContext('litePersonalRead(5, null)', context);
    const data = await read();
    assert.deepEqual(data, context.saved.slice(2));
    assert.equal(context.requests.filter(request => request.length > 4).length, expectedReads);
    data[0] ^= 1;
    vm.runInContext('connectionGeneration++', context);
    context.requests.length = 0;
    assert.deepEqual(await read(), context.saved.slice(2));
    assert.equal(context.requests.length, 1);
    vm.runInContext("bleDevice = { id: 'two' }; connectionGeneration++", context);
    context.requests.length = 0;
    assert.deepEqual(await read(), context.saved.slice(2));
    assert.equal(context.requests.length, expectedReads + 1);
    context.saved[8] ^= 1;
    assert.deepEqual(await read(), context.saved.slice(2));
  }
});

test('Lite TODO reads and saves survive a full refresh starting after the storage status reply', async () => {
  for (const operation of ['read', 'save']) {
    const context = fixture();
    context.operation = operation;
    vm.runInContext(`
      let deliverAfterRefresh, crc, delayed = false;
      globalThis.waitedForPanel = false;
      globalThis.saved = Uint8Array.of(16, 0, ...Array(16).fill(1));
      bleDevice = { id: 'timed-lite' };
      document.getElementById = id => id === 'mtusize' ? { value: 244 } : null;
      write = async (cmd, payload) => {
        const [op, record, schema, token, ...data] = payload;
        const reply = new Uint8Array(op === 0 ? (data.length ? 9 + saved.length : 13) : op === 4 ? 13 : 7);
        reply.set([0xad, op, record, token, 0]);
        const fields = new DataView(reply.buffer);
        if (op === 0) {
          fields.setUint16(7, saved.length, true);
          if (data.length) reply.set(saved, 9);
          else {
            fields.setUint16(5, 1548, true);
            fields.setUint32(9, holidayCrc32(saved), true);
          }
        } else if (op === 2) crc = new DataView(Uint8Array.from(data).buffer).getUint32(6, true);
        else if (op === 3) fields.setUint16(5, (data[0] | data[1] << 8) + data[2], true);
        else if (op === 4) fields.setUint32(9, crc, true);
        const deliver = () => handleNotify(fields);
        if (!delayed && (operation === 'read' ? op === 0 && data.length : op === 2)) {
          delayed = true;
          deliverAfterRefresh = deliver;
        } else deliver();
        return true;
      };
      withTimeout = async (promise, ms, description) => {
        if (deliverAfterRefresh) {
          if (ms < 31000) throw new Error(description);
          waitedForPanel = true;
          const deliver = deliverAfterRefresh;
          deliverAfterRefresh = null;
          deliver();
        }
        return promise;
      };
    `, context);
    if (operation === 'read')
      assert.deepEqual(await vm.runInContext('litePersonalRead(5, null)', context), context.saved.slice(2));
    else
      assert.equal(await vm.runInContext('litePersonalSave(5, saved.slice(2), ["call"], null)', context), true);
    assert.equal(context.waitedForPanel, true);
  }
});
test('a declined Lite save reads and verifies the existing record before sending any write command', async () => {
  const context = fixture();
  vm.runInContext(`
    globalThis.ops = [];
    const saved = Uint8Array.of(16, 0, ...Array(16).fill(9));
    document.getElementById = id => id === 'mtusize' ? { value: 244 } : null;
    write = async (cmd, [op, record, schema, token, ...data]) => {
      ops.push(op);
      if (op !== 0) throw new Error('declined save must not touch storage');
      const reply = new Uint8Array(data.length ? 9 + saved.length : 13);
      reply.set([0xad, op, record, token, 0]);
      const view = new DataView(reply.buffer);
      view.setUint16(7, saved.length, true);
      if (data.length) reply.set(saved, 9);
      else {
        view.setUint16(5, 1548, true);
        view.setUint32(9, holidayCrc32(saved), true);
      }
      handleNotify(view);
      return true;
    };
  `, context);
  const result = await vm.runInContext(`litePersonalSave(5, saved.slice(2), [], null, previous => {
    globalThis.previous = previous;
    return false;
  })`, context);
  assert.equal(result, null);
  assert.deepEqual(Array.from(context.previous), Array(16).fill(9));
  assert.deepEqual(Array.from(context.ops), [0, 0]);
});
test('Lite save aborts a reserved upload if the existing record changed before BEGIN', async () => {
  const context = fixture();
  vm.runInContext(`
    globalThis.ops = [];
    write = async (cmd, [op, record, schema, token]) => {
      ops.push(op);
      const reply = new Uint8Array(op === 0 ? 13 : 7);
      reply.set([0xad, op, record, token, 0]);
      const fields = new DataView(reply.buffer);
      if (op === 0) {
        fields.setUint16(5, 1548, true);
        if (ops.length > 1) {
          fields.setUint16(7, 23, true);
          fields.setUint32(9, 11, true);
        }
      }
      handleNotify(fields);
      return true;
    };
  `, context);
  await assert.rejects(vm.runInContext('litePersonalSave(5, new Uint8Array(21), [], null, () => true)', context), /设备待办在保存期间已变化/);
  assert.deepEqual(Array.from(context.ops), [0, 2, 0, 5]);
});
test('holiday upload at MTU20 verifies committed data by complete readback', async () => {
  const context=holidayUploadFixture();
  assert.equal(await vm.runInContext('uploadHolidayTable()',context),true);
  assert.equal(context.saved.length,18);
  assert.equal(context.packets.filter(q=>q[1]===3).length,2);
  assert.equal(context.packets.filter(q=>q[1]===0 && q.length===7).length,2);
  assert.match(context.elements.liteHolidayState.textContent,/2027/);
  assert.equal(context.calendarInvalidations,1);
  assert.equal((await vm.runInContext('uploadHolidayTable()',context)).changed,false);
  assert.equal(context.calendarInvalidations,1); // A read-only no-op keeps the verified state.
});

test('post-commit readback tolerates a 31-second display queue while ordinary replies keep short deadlines',async()=>{
  const context=holidayUploadFixture();
  vm.runInContext(`
    globalThis.replyDeadlines=[];globalThis.displayReleased=false;globalThis.queuedHolidayReply=null;
    globalThis.immediateHolidayWrite=write;
    write=async(cmd,payload,...args)=>{
      if(saved && payload[0]===0 && payload.length===4 && !displayReleased){
        queuedHolidayReply=()=>immediateHolidayWrite(cmd,payload,...args);return true;
      }
      return immediateHolidayWrite(cmd,payload,...args);
    };
    withTimeout=async(promise,ms)=>{
      replyDeadlines.push(ms);
      if(queuedHolidayReply){
        if(ms<31000)throw new Error('年度表回复超时');
        const deliver=queuedHolidayReply;queuedHolidayReply=null;displayReleased=true;await deliver();
      }
      return promise;
    };
  `,context);
  assert.equal(await vm.runInContext('uploadHolidayTable()',context),true);
  assert.equal(context.displayReleased,true);
  assert.equal(context.replyDeadlines.filter(ms=>ms===45000).length,1);
  assert.equal(context.replyDeadlines[0],5000);
  assert.equal(context.replyDeadlines.at(-1),5000);
  assert.ok(context.replyDeadlines.includes(30000));
});

test('holiday INVALID fails immediately; BUSY retries the same token', async () => {
  for (const result of [1,2]) {
    const context=fixture();context.result=result;
    vm.runInContext(`globalThis.calls=0;
      write=async(cmd,payload)=>{calls++;const r=Uint8Array.from([0xad,payload[0],3,payload[3],calls===1?result:0]);
        handleNotify(new DataView(r.buffer));return true;};`,context);
    if(result===1) await assert.rejects(vm.runInContext('holidayRequest(0,[],8,{})',context));
    else assert.equal((await vm.runInContext('holidayRequest(0,[],8,{})',context))[4],0);
    assert.equal(context.calls,result===1?1:2);
  }
});

test('Lite calendar sync verifies record 6 even when the optional holiday status refresh fails', async () => {
  const context = fixture();
  const calendarSync = require('../html/js/calendar_sync.js');
  context.window.CalendarSync = calendarSync;
  context.calendar = calendarSync.selectYears(calendarSync.bundledData, 2030, 2031);
  vm.runInContext(`
    let staged, saved, bytesRead = 0, commits = 0, holidayRefreshes = 0;
    const owner = DeviceOperations.begin('calendar-sync');
    currentMtuValue = () => 20;
    loadHolidayStatus = async () => { ++holidayRefreshes; throw new Error('年度表回复超时'); };
    write = async (cmd, payload) => {
      const [op, record, schema, token] = payload;
      const fields = new DataView(Uint8Array.from(payload.slice(4)).buffer);
      const size = op === 0 ? (record === 3 ? 20 : payload.length === 4 ? 13 : 9 + Math.min(11, saved.length - fields.getUint16(0, true))) : op === 4 ? 13 : 7;
      const reply = new Uint8Array(size), result = new DataView(reply.buffer);
      reply.set([0xad, op, record, token, 0]);
      if (op === 0 && record === 3) reply[19] = 2;
      else if (op === 0 && payload.length === 4) {
        result.setUint16(5, 123, true);
        if (saved) {
          result.setUint16(7, saved.length, true);
          result.setUint32(9, holidayCrc32(saved), true);
        }
      } else if (op === 0) {
        const offset = fields.getUint16(0, true);
        result.setUint16(5, offset, true);
        result.setUint16(7, saved.length, true);
        reply.set(saved.subarray(offset, offset + size - 9), 9);
        bytesRead += size - 9;
      } else if (op === 2) {
        if (record !== 6 || schema !== 1 || fields.getUint32(0)) throw new Error('bad BEGIN');
        staged = new Uint8Array(fields.getUint16(4, true));
      } else if (op === 3) {
        const offset = fields.getUint16(0, true), part = Uint8Array.from(payload.slice(9));
        if (part.length > 10 || holidayCrc16(part) !== fields.getUint16(3, true)) throw new Error('bad DATA');
        staged.set(part, offset);
        result.setUint16(5, offset + part.length, true);
      } else if (op === 4) {
        saved = staged;
        ++commits;
        result.setUint32(9, holidayCrc32(saved), true);
      }
      handleNotify(result);
      return cmd === 0x27;
    };
  `, context);
  const result = await vm.runInContext('uploadLiteCalendar(calendar, owner)', context);
  assert.equal(result.changed, true);
  assert.equal(result.min, 2030);
  assert.equal(result.max, 2031);
  assert.equal(vm.runInContext('bytesRead', context), 25);
  assert.equal(vm.runInContext('holidayRefreshes', context), 1);
  assert.equal(vm.runInContext('liteCalendarCapacity', context), 123);
  assert.equal((await vm.runInContext('uploadLiteCalendar(calendar, owner)', context)).changed, false);
  assert.equal(vm.runInContext('commits', context), 1);
});

test('lite never binds the external resource client; legacy full keeps fallback', () => {
  const context=fixture();
  vm.runInContext(`globalThis.binds=0;window.ExternalResourceInstaller={bind:()=>{++binds;}};
    gattServer={connected:true};epdCharacteristic={};appVersion=0x21;deviceCapabilities=0x5e03;
    globalThis.liteBound=rebindResourceInstaller();deviceCapabilities=0;
    globalThis.fullBound=rebindResourceInstaller();`,context);
  assert.equal(context.liteBound,false);assert.equal(context.fullBound,true);assert.equal(context.binds,1);
});

test('delayed holiday DATA/GET retry replies cannot resolve the next offset', () => {
  const context=fixture();
  vm.runInContext(`globalThis.received=null;
    holidayWaiter={generation:connectionGeneration,token:9,op:3,record:3,received:20,resolve:value=>{received=value;}};
    handleNotify(new DataView(Uint8Array.from([0xad,3,3,9,0,10,0]).buffer));`,context);
  assert.equal(context.received,null);
  vm.runInContext('handleNotify(new DataView(Uint8Array.from([0xad,3,3,9,0,20,0]).buffer))',context);
  assert.equal(context.received[5],20);
  vm.runInContext(`received=null;holidayWaiter={generation:connectionGeneration,token:9,op:0,record:3,offset:11,resolve:value=>{received=value;}};
    handleNotify(new DataView(Uint8Array.from([0xad,0,3,9,0,0,0,20,0,1]).buffer));`,context);
  assert.equal(context.received,null);
});
