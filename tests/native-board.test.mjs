import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { NativeBoard, bindNativeBoardWindow, readNativeRegistration } from '../dist/main/native-board.js';

test('a reloaded or crashed page ends the native view it can no longer close', () => {
  const contents = new EventEmitter();
  let closed = 0;
  const parent = Object.assign(new EventEmitter(), { webContents: contents, close: () => { closed++; } });
  let disposed = 0, refreshed = 0;
  bindNativeBoardWindow(parent, { refreshLayout: () => { refreshed++; }, dispose: async () => { disposed++; } });
  parent.emit('moved');
  assert.equal(refreshed, 1);
  contents.emit('did-navigate', {}, 'file:///index.html');
  assert.equal(disposed, 1, 'a reload must not leave the child running behind a new page');
  contents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(disposed, 2, 'a crashed page must not leave the child running');
  assert.equal(closed, 0);
});

test('a guest child matches the installed version and stops accepting traffic after mount revocation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odm-native-guest-'));
  const entry = path.join(root, 'view.mjs');
  const config = path.join(root, 'native.json');
  const booted = path.join(root, 'booted');
  const releaseReady = path.join(root, 'release-ready');
  fs.writeFileSync(entry, `import fs from 'node:fs'; import {createInterface} from 'node:readline';
    for await (const line of createInterface({input:process.stdin})) {
      const p=JSON.parse(line);
      if (p.type==='init') {
        fs.writeFileSync(${JSON.stringify(booted)},JSON.stringify(p));
        const ready = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(releaseReady)})) return;
          clearInterval(ready);
          console.log(JSON.stringify({native:1,type:'ready'}));
        },10).unref();
      }
      if (p.type==='close') process.exit(0);
    }`);
  fs.writeFileSync(config, JSON.stringify({ addonId:'sample',viewId:'map',root,entry:'view.mjs',
    guest:{origin:'https://fixture.invalid',instanceId:'world-1',addonVersion:'1.2.3'} }));
  const manager = new NativeBoard(readNativeRegistration(config),{node:process.execPath,parentWindow:'123',emit(){}});
  t.after(async () => {
    await manager.dispose();
    for (const file of [config, entry, booted, releaseReady]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(root);
  });

  const key = {addonId:'sample',viewId:'map'};
  let stillMounted = true;
  const authorized = { attached: () => stillMounted, authorized: () => stillMounted };
  assert.equal(await manager.open(7,key,authorized),null);
  assert.equal(await manager.open(7,{...key,addonVersion:'2.0.0'},authorized),null);
  assert.equal(fs.existsSync(booted),false);
  fs.writeFileSync(releaseReady,'ready');
  const opened = await manager.open(7,{...key,addonVersion:'1.2.3'},authorized);
  assert.ok(opened?.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(booted,'utf8')),{native:1,type:'init',parentWindow:'123',settings:{}});
  stillMounted = false;
  assert.throws(() => manager.send(7,opened.id,{type:'snapshot'}),/Refused/);
  await manager.close(7,opened.id);
  fs.unlinkSync(booted);
  fs.unlinkSync(releaseReady);

  stillMounted = true;
  const opening = manager.open(7,{...key,addonVersion:'1.2.3'},authorized);
  for (let n=0; n<100 && !fs.existsSync(booted); n++) await new Promise(resolve => setTimeout(resolve,10));
  assert.ok(fs.existsSync(booted));
  stillMounted = false;
  fs.writeFileSync(releaseReady,'ready');
  await assert.rejects(opening,/stopped during startup/);
  assert.equal(manager.active,null);
});

test('a stopped guest child informs only its still-attached board, even after credential revocation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odm-native-guest-stop-'));
  const entry = path.join(root, 'view.mjs');
  const config = path.join(root, 'native.json');
  const stop = path.join(root, 'stop');
  fs.writeFileSync(entry, `import fs from 'node:fs'; import {createInterface} from 'node:readline';
    for await (const line of createInterface({input:process.stdin})) {
      const p=JSON.parse(line);
      if (p.type==='init') {
        console.log(JSON.stringify({native:1,type:'ready'}));
        setInterval(() => {
          if (fs.existsSync(${JSON.stringify(stop)})) {
            process.stdout.write(JSON.stringify({native:1,type:'message',message:{odm:1,type:'tile',x:2,y:4}})+'\\n', () => process.exit(0));
          }
        },10).unref();
      }
      if (p.type==='close') process.exit(0);
    }`);
  fs.writeFileSync(config, JSON.stringify({ addonId:'sample',viewId:'map',root,entry:'view.mjs',
    guest:{origin:'https://fixture.invalid',instanceId:'world-1',addonVersion:'1.2.3'} }));
  const messages=[];
  const manager=new NativeBoard(readNativeRegistration(config),{node:process.execPath,parentWindow:'123',emit:(_owner,_id,message)=>messages.push(message)});
  t.after(async () => {
    await manager.dispose();
    for (const file of [config,entry,stop]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(root);
  });

  const key={addonId:'sample',viewId:'map',addonVersion:'1.2.3'};
  for (const sameBoard of [true,false]) {
    let signedIn = true;
    let attached = true;
    assert.ok(await manager.open(7,key,{authorized:()=>signedIn,attached:()=>attached}));
    const exited = manager.active.exited;
    signedIn = false;
    attached = sameBoard;
    fs.writeFileSync(stop,'stop');
    await exited;
    assert.deepEqual(messages.splice(0),sameBoard ? [{odm:1,type:'error',message:'Native view stopped.'}] : []);
    fs.unlinkSync(stop);
  }
});

test('native view only launches its local registration; private pipes omit parent secrets and close cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odm-native-test-'));
  const entry = path.join(root, 'view.mjs');
  fs.writeFileSync(entry, `import fs from 'node:fs'; import {createInterface} from 'node:readline';
    for await (const line of createInterface({input:process.stdin})) {
      const p=JSON.parse(line);
      if(p.type==='init') console.log(JSON.stringify({native:1,type:'ready'}));
      if(p.type==='message' && p.message.type==='request-reload') console.log(JSON.stringify({native:1,type:'reload'}));
      else if(p.type==='message') console.log(JSON.stringify({native:1,type:'message',message:{odm:1,type:'tile',x:2,y:3,secretPresent:!!process.env.ODM_NATIVE_TEST_SECRET}}));
      if(p.type==='close'){fs.writeFileSync(${JSON.stringify(path.join(root,'closed'))},'closed');process.exit(0);}
    }`);
  const config = path.join(root, 'native.json');
  fs.writeFileSync(config, JSON.stringify({ addonId:'sample',viewId:'map',root,entry:'view.mjs',settings:{} }));
  const registration = readNativeRegistration(config);
  const packets=[];
  process.env.ODM_NATIVE_TEST_SECRET='must-not-reach-addon';
  const reloads=[];
  const manager=new NativeBoard(registration,{node:process.execPath,parentWindow:'123',emit:(_owner,_id,p)=>packets.push(p),reload:owner=>reloads.push(owner)});
  try {
    assert.equal(await manager.open(7,{addonId:'unregistered',viewId:'map'}),null);
    const opened=await manager.open(7,{addonId:'sample',viewId:'map'});
    assert.ok(opened?.id);
    assert.throws(()=>manager.send(8,opened.id,{type:'snapshot'}),/Refused/);
    manager.send(7,opened.id,{odm:1,type:'snapshot',snapshot:{width:4,height:4}});
    for(let i=0;i<100&&!packets.length;i++) await new Promise(r=>setTimeout(r,10));
    assert.deepEqual(packets[0],{odm:1,type:'tile',x:2,y:3,secretPresent:false});
    manager.send(7,opened.id,{type:'request-reload'});
    for(let i=0;i<100&&!reloads.length;i++) await new Promise(r=>setTimeout(r,10));
    assert.deepEqual(reloads,[7],'a native reload reaches its owning page');
    const layout={bounds:{x:0,y:0,width:100,height:80},occlusions:[],visible:true,scale:1};
    manager.layout(7,opened.id,layout);
    const stdin=manager.active.child.stdin;
    Object.defineProperty(stdin,'writableLength',{configurable:true,get:()=>5*1024*1024});
    assert.throws(()=>manager.layout(7,opened.id,layout),/not reading/);
    assert.doesNotThrow(()=>manager.refreshLayout(),'a window move must not throw in the main process');
    delete stdin.writableLength;
    await assert.rejects(manager.close(8,opened.id),/Refused/);
    const closing=Promise.all([manager.close(7,opened.id),manager.close(7,opened.id)]);
    const reopening=manager.open(7,{addonId:'sample',viewId:'map'});
    await closing;
    assert.equal(fs.readFileSync(path.join(root,'closed'),'utf8'),'closed');
    assert.throws(()=>manager.send(7,opened.id,{}),/Refused/);
    const reopened=await reopening;
    assert.ok(reopened?.id);
    await manager.close(7,reopened.id);
    // The page navigates away (dispose) while an open waits on the last
    // child's close: the open is refused, not left to start a child no page
    // owns, drawn over the window.
    const third=await manager.open(7,{addonId:'sample',viewId:'map'});
    const closingThird=manager.close(7,third.id);
    const stale=manager.open(7,{addonId:'sample',viewId:'map'});
    await manager.dispose();
    await closingThird;
    await assert.rejects(stale,/stopped during startup/,'an open waiting on a close is refused once its page has gone');
    assert.equal(manager.active,null,'and no child was started for it');
    fs.writeFileSync(config,JSON.stringify({addonId:'sample',viewId:'map',root,entry:'../outside.mjs'}));
    assert.throws(()=>readNativeRegistration(config),/native registration/i);
  } finally {
    delete process.env.ODM_NATIVE_TEST_SECRET;
    await manager.dispose();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('a renderer that fails during readiness cannot return a stale usable session', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'odm-native-race-'));
  fs.writeFileSync(path.join(root,'view.mjs'),String.raw`import fs from 'node:fs'; import {createInterface} from 'node:readline';
    for await(const line of createInterface({input:process.stdin})) {
      const p=JSON.parse(line);
      if(p.type==='init') {
        fs.writeFileSync(${JSON.stringify(path.join(root,'ready-written'))},'ready then malformed');
        process.stdout.write(JSON.stringify({native:1,type:'ready'})+'\nnot-json\n');
      }
      if(p.type==='close') process.exit(0);
    }`);
  const config=path.join(root,'native.json');
  fs.writeFileSync(config,JSON.stringify({addonId:'sample',viewId:'map',root,entry:'view.mjs'}));
  const manager=new NativeBoard(readNativeRegistration(config),{node:process.execPath,parentWindow:'123',emit(){}});
  try {
    await assert.rejects(manager.open(7,{addonId:'sample',viewId:'map'}),/Native view/);
    assert.equal(fs.readFileSync(path.join(root,'ready-written'),'utf8'),'ready then malformed');
  }
  finally{await manager.dispose();fs.rmSync(root,{recursive:true,force:true});}
});

test('a process that cannot spawn releases its registration after close', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'odm-native-spawn-'));
  fs.writeFileSync(path.join(root,'view.mjs'),'');
  const config=path.join(root,'native.json');
  fs.writeFileSync(config,JSON.stringify({addonId:'sample',viewId:'map',root,entry:'view.mjs'}));
  const manager=new NativeBoard(readNativeRegistration(config),{node:path.join(root,'missing-node.exe'),parentWindow:'123',emit(){}});
  try {
    await assert.rejects(manager.open(7,{addonId:'sample',viewId:'map'}));
    assert.equal(manager.active,null);
  } finally {
    await manager.dispose();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('a failed force kill retains the child and permits close to be retried', {skip:process.platform!=='win32'}, async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'odm-native-stuck-'));
  fs.writeFileSync(path.join(root,'view.mjs'),`import {createInterface} from 'node:readline';
    for await(const line of createInterface({input:process.stdin})) {
      const p=JSON.parse(line);
      if(p.type==='init') console.log(JSON.stringify({native:1,type:'ready'}));
    }`);
  const config=path.join(root,'native.json');
  fs.writeFileSync(config,JSON.stringify({addonId:'sample',viewId:'map',root,entry:'view.mjs'}));
  const manager=new NativeBoard(readNativeRegistration(config),{node:process.execPath,parentWindow:'123',emit(){}});
  let pid, childExited;
  try {
    const opened=await manager.open(7,{addonId:'sample',viewId:'map'});
    pid=manager.active.child.pid;
    childExited=new Promise(resolve=>manager.active.child.once('close',resolve));
    t.mock.method(childProcess,'execFile',(_file,_args,_options,callback)=>callback(new Error('taskkill refused')));
    await assert.rejects(manager.close(7,opened.id),/Native view timed out/);
    assert.equal(manager.active?.child.pid,pid,'the live child must remain owned');
    await assert.rejects(manager.open(7,{addonId:'sample',viewId:'map'}),/already open/);
    process.kill(pid,'SIGKILL');
    await manager.close(7,opened.id);
    assert.equal(manager.active,null);
  } finally {
    t.mock.restoreAll();
    if(pid) { try { process.kill(pid,'SIGKILL'); } catch {} }
    if(childExited) await childExited;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
