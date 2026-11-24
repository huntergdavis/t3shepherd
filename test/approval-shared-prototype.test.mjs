import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync,readdirSync,readlinkSync,renameSync,writeFileSync,linkSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createApprovalSharedPrototype} from '../lib/approval-shared-prototype.mjs';
import {acquireApprovalFdLock} from '../lib/approval-fd-lock.mjs';
import net from 'node:net';
import http from 'node:http';
import {createHash} from 'node:crypto';

test('recovery retains uncertain send and clears preflight only after owner death', {timeout:60000}, async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db')); const store=createApprovalSharedPrototype(db,dir);
 const s={environment:'e',thread:'t',request:'r'}; let child;
 const program=`import {DatabaseSync} from 'node:sqlite'; import {acquireApprovalFdLock} from './lib/approval-fd-lock.mjs'; import {createApprovalSharedPrototype} from './lib/approval-shared-prototype.mjs'; const [dir,owner,phase]=process.argv.slice(1); const lock=acquireApprovalFdLock(dir,owner,{create:true}); const db=new DatabaseSync(dir+'/db'); const s={environment:'e',thread:'t',request:'r'}; const store=createApprovalSharedPrototype(db,dir); store.registerAndReserve(s,owner,owner,lock); if(phase==='uncertain') store.beforeSend(s,owner,owner,lock); console.log('ready'); process.stdin.resume();`;
 try {for(const [owner,phase] of [['a'.repeat(32),'preflight'],['b'.repeat(32),'uncertain']]) {
  child=spawn(process.execPath,['--input-type=module','-e',program,dir,owner,phase],{stdio:['pipe','pipe','ignore']});
  await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error('owner exited');})]);
  assert.equal(store.recover(s),'live-or-unavailable'); child.kill('SIGSTOP'); assert.equal(store.recover(s),'live-or-unavailable');
  const stopped=once(child,'exit'); child.kill('SIGKILL'); await stopped;
  assert.equal(store.recover(s),phase==='preflight'?'unsent':'uncertain');
  assert.equal(store.get(s)?.phase??null,phase==='preflight'?null:'uncertain');
 }} finally {if(child && child.exitCode===null && child.signalCode===null){const done=once(child,'exit');child.kill('SIGKILL');await done;}db.close();rmSync(dir,{recursive:true,force:true});}
});

test('real socket bytes followed by lost receipt remain uncertain after recovery', {timeout:15000}, async () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='f'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 const server=net.createServer(), received=Promise.withResolvers(); let lock,client;
 server.on('connection', socket => socket.once('data', data => { received.resolve(data.toString()); socket.destroy(); }));
 try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'attempt',lock);
  client=net.connect(server.address().port,'127.0.0.1'); await once(client,'connect');
  assert.equal(store.beforeSend(s,owner,'attempt',lock),true);
  store.sendCommitted(s,owner,'attempt',lock,()=>client.write('decision')); assert.equal(await received.promise,'decision');
  assert.throws(()=>store.sendCommitted(s,owner,'attempt',lock,()=>assert.fail('duplicate')),/Send unavailable/);
  lock.close(); assert.equal(store.recover(s),'uncertain'); assert.equal(store.get(s).phase,'uncertain');
  assert.throws(()=>store.beforeSend(s,owner,'attempt',lock),/Owner lock/);
 } finally {client?.destroy();lock?.close();await new Promise(resolve=>server.close(resolve));db.close();rmSync(dir,{recursive:true,force:true});}
});

test('closing owner after durable transition blocks send and retains uncertainty', () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='9'.repeat(32), s={environment:'e',thread:'t',request:'r'}; let lock;
 try {lock=acquireApprovalFdLock(dir,owner,{create:true});store.registerAndReserve(s,owner,'a',lock);assert.equal(store.beforeSend(s,owner,'a',lock),true);lock.close();
  assert.throws(()=>store.sendCommitted(s,owner,'a',lock,()=>assert.fail('sent')),/Owner lock/); assert.equal(store.recover(s),'uncertain');
 } finally {lock?.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

test('send fails closed if owner lock was released and a competing holder acquired it', () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='d'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 let lock, competitor;
 try {
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'attempt',lock);
  const path=join(dir,`approval-fd-${owner}`);
  const fd=readdirSync('/proc/self/fd').map(Number).find(n=>{try{return readlinkSync(`/proc/self/fd/${n}`)===path;}catch{return false;}});
  assert.ok(Number.isInteger(fd));
  assert.equal(spawnSync('python3',['-c','import fcntl; fcntl.flock(3, fcntl.LOCK_UN)'],{stdio:['ignore','ignore','ignore',fd]}).status,0);
  competitor=acquireApprovalFdLock(dir,owner,{expected:lock.identity}); assert.ok(competitor);
  assert.throws(()=>store.beforeSend(s,owner,'attempt',lock),/Owner lock unavailable/);
  assert.equal(store.get(s).phase,'preflight');
 } finally {competitor?.close();lock?.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

test('registration and send reject fabricated and closed owner handles', () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='c'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 let lock;
 try {
  assert.throws(()=>store.registerAndReserve(s,owner,'attempt',{}),/Owner lock/);
  lock=acquireApprovalFdLock(dir,owner,{create:true});
  store.registerAndReserve(s,owner,'attempt',lock);
  assert.throws(()=>store.beforeSend(s,owner,'attempt',{}),/Owner lock/);
  lock.close(); assert.throws(()=>store.beforeSend(s,owner,'attempt',lock),/Owner lock/);
  assert.equal(store.get(s).phase,'preflight');
 } finally {lock?.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

test('pathname swap, hardlink and restore never let recovery clear a live or uncertain reservation', () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='e'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 const path=join(dir,`approval-fd-${owner}`), aside=path+'.aside'; let lock;
 try {
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  renameSync(path,aside); writeFileSync(path,'', {mode:0o600}); // impostor with different inode, unlocked
  assert.equal(store.recover(s),'unavailable'); assert.equal(store.get(s).phase,'preflight');
  rmSync(path); renameSync(aside,path); // restore original while owner is still live
  assert.equal(store.recover(s),'live-or-unavailable');
  linkSync(path,aside); lock.close(); // extra hardlink: identity must be rejected
  assert.equal(store.recover(s),'unavailable'); assert.equal(store.get(s).phase,'preflight');
  rmSync(aside); assert.equal(store.recover(s),'unsent'); assert.equal(store.get(s),null);
 } finally {lock?.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

test('competing recoverers: live recoverer fences the owner; only one recovery clears preflight', () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='1'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 let lock, rec;
 try {
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  assert.equal(store.recover(s),'live-or-unavailable'); assert.equal(store.recover(s),'live-or-unavailable');
  // owner releases the lock before the durable transition; a recoverer takes it
  const path=join(dir,`approval-fd-${owner}`);
  const fd=readdirSync('/proc/self/fd').map(Number).find(n=>{try{return readlinkSync(`/proc/self/fd/${n}`)===path;}catch{return false;}});
  assert.equal(spawnSync('python3',['-c','import fcntl; fcntl.flock(3, fcntl.LOCK_UN)'],{stdio:['ignore','ignore','ignore',fd]}).status,0);
  rec=acquireApprovalFdLock(dir,owner,{expected:lock.identity}); assert.ok(rec);
  assert.equal(store.recover(s),'live-or-unavailable'); // second recoverer excluded
  assert.throws(()=>store.beforeSend(s,owner,'a',lock),/Owner lock unavailable/);
  assert.throws(()=>store.sendCommitted(s,owner,'a',lock,()=>assert.fail('sent')),/Send unavailable/);
  rec.close(); lock.close();
  assert.equal(store.recover(s),'unsent'); assert.equal(store.recover(s),'unavailable'); assert.equal(store.get(s),null);
 } finally {rec?.close();lock?.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

const unlock=(dir,owner)=>{const path=join(dir,`approval-fd-${owner}`);
 const fd=readdirSync('/proc/self/fd').map(Number).find(n=>{try{return readlinkSync(`/proc/self/fd/${n}`)===path;}catch{return false;}});
 assert.ok(Number.isInteger(fd)); assert.equal(spawnSync('python3',['-c','import fcntl; fcntl.flock(3, fcntl.LOCK_UN)'],{stdio:['ignore','ignore','ignore',fd]}).status,0);};

test('real WebSocket handshake and frame: bytes delivered, receipt lost, stays uncertain', {timeout:15000}, async () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='2'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 const received=Promise.withResolvers(); let lock, ws;
 const server=http.createServer(); // minimal RFC 6455 server fixture: one masked text frame, no reply
 server.on('upgrade',(req,socket)=>{
  const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.once('data',buf=>{const len=buf[1]&127, mask=buf.subarray(2,6), body=buf.subarray(6,6+len);
   received.resolve(Buffer.from(body.map((b,i)=>b^mask[i%4])).toString()); socket.destroy();});
 });
 try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  ws=new WebSocket(`ws://127.0.0.1:${server.address().port}`); await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=()=>rej(Error('ws error'));});
  assert.equal(store.beforeSend(s,owner,'a',lock),true);
  store.sendCommitted(s,owner,'a',lock,()=>ws.send('decision')); assert.equal(await received.promise,'decision');
  assert.throws(()=>store.sendCommitted(s,owner,'a',lock,()=>assert.fail('dup')),/Send unavailable/);
  lock.close(); assert.equal(store.recover(s),'uncertain'); assert.equal(store.get(s).phase,'uncertain');
 } finally {try{ws?.close();}catch{}lock?.close();await new Promise(r=>{server.closeAllConnections();server.close(r);});db.close();rmSync(dir,{recursive:true,force:true});}
});

test('same-owner lock release inside the send callback is detected and cannot cause clear or replay', () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='3'.repeat(32), s={environment:'e',thread:'t',request:'r'}; let lock, rec, wrote=0;
 try {
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock); assert.equal(store.beforeSend(s,owner,'a',lock),true);
  assert.throws(()=>store.sendCommitted(s,owner,'a',lock,()=>{unlock(dir,owner); rec=acquireApprovalFdLock(dir,owner,{expected:lock.identity}); assert.ok(rec); wrote++;}),/lock lost during send/);
  assert.equal(wrote,1); rec.close();
  assert.equal(store.get(s).phase,'uncertain'); assert.equal(store.recover(s),'uncertain'); assert.equal(store.get(s).phase,'uncertain');
  assert.throws(()=>store.sendCommitted(s,owner,'a',lock,()=>assert.fail('replay')),/Send unavailable/);
 } finally {rec?.close();lock?.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

const recoverer=`import {DatabaseSync} from 'node:sqlite'; import {createApprovalSharedPrototype} from './lib/approval-shared-prototype.mjs'; import {readFileSync,existsSync} from 'node:fs';
 const [dir]=process.argv.slice(1); const db=new DatabaseSync(dir+'/db'); db.exec('PRAGMA busy_timeout=10000'); const store=createApprovalSharedPrototype(db,dir);
 console.log('ready'); while(!existsSync(dir+'/go')) await new Promise(r=>setTimeout(r,1)); let out; try{out=store.recover({environment:'e',thread:'t',request:'r'});}catch(e){out='error:'+e.message;} console.log(out);`;
for (const phase of ['preflight','uncertain']) test(`parallel recoverer processes on dead ${phase} owner: ${phase==='preflight'?'exactly one clears':'none clears'}`, {timeout:30000}, async () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db'));
 const store=createApprovalSharedPrototype(db,dir), owner='4'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 const lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock); if(phase==='uncertain') store.beforeSend(s,owner,'a',lock); lock.close();
 const kids=[]; try {
  for(let i=0;i<6;i++){const c=spawn(process.execPath,['--input-type=module','-e',recoverer,dir],{stdio:['ignore','pipe','pipe']}); c.out=''; c.err=''; c.stdout.on('data',d=>c.out+=d); c.stderr.on('data',d=>c.err+=d); kids.push(c);}
  const deadline=Date.now()+15000; while(kids.some(c=>!c.out.includes('ready'))){ if(Date.now()>deadline) throw Error('children not ready'); await new Promise(r=>setTimeout(r,10)); }
  writeFileSync(join(dir,'go'),''); await Promise.all(kids.map(c=>once(c,'exit')));
  const results=kids.map(c=>c.out.replace('ready','').trim()); assert.ok(kids.every(c=>c.exitCode===0),results.join()+kids.map(c=>c.err).join());
  if(phase==='preflight'){ assert.equal(results.filter(r=>r==='unsent').length,1,results.join()); assert.ok(results.every(r=>['unsent','unavailable','live-or-unavailable','changed'].includes(r)),results.join()); assert.equal(store.get(s),null); }
  else { assert.ok(results.every(r=>['uncertain','live-or-unavailable'].includes(r)),results.join()); assert.ok(results.includes('uncertain')); assert.equal(store.get(s).phase,'uncertain'); }
 } finally {for(const c of kids) if(c.exitCode===null) c.kill('SIGKILL'); db.close();rmSync(dir,{recursive:true,force:true});}
});

async function waitFor(f,ms=20000){const end=Date.now()+ms; while(!f()){ if(Date.now()>end) throw Error('timed out waiting for observation'); await new Promise(r=>setTimeout(r,10)); }}
const spinner=`import {DatabaseSync} from 'node:sqlite'; import {createApprovalSharedPrototype} from './lib/approval-shared-prototype.mjs'; import {existsSync,writeFileSync} from 'node:fs';
 const [dir]=process.argv.slice(1); const db=new DatabaseSync(dir+'/db'); db.exec('PRAGMA busy_timeout=10000'); const store=createApprovalSharedPrototype(db,dir); const seen={};
 console.log('ready'); while(!existsSync(dir+'/go')) await new Promise(r=>setTimeout(r,1));
 while(!existsSync(dir+'/stop')){ let o; try{o=store.recover({environment:'e',thread:'t',request:'r'});}catch(e){o='error:'+e.message;} seen[o]=(seen[o]||0)+1; if(o==='live-or-unavailable') writeFileSync(dir+'/seen-live-'+process.pid,''); if(o==='uncertain') writeFileSync(dir+'/seen-unc-'+process.pid,''); await new Promise(r=>setTimeout(r,2)); }
 console.log(JSON.stringify(seen));`;
test('live owner transitions and sends while parallel recoverer processes hammer recovery', {timeout:40000}, async () => {
 const dir=mkdtempSync(join(process.cwd(),'.shared-approval-')), db=new DatabaseSync(join(dir,'db')); db.exec('PRAGMA busy_timeout=10000');
 const store=createApprovalSharedPrototype(db,dir), owner='5'.repeat(32), s={environment:'e',thread:'t',request:'r'};
 const server=net.createServer(), received=Promise.withResolvers(); server.on('connection',k=>k.once('data',d=>{received.resolve(d.toString());k.destroy();}));
 let lock, client; const kids=[];
 try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  lock=acquireApprovalFdLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  client=net.connect(server.address().port,'127.0.0.1'); await once(client,'connect');
  for(let i=0;i<5;i++){const c=spawn(process.execPath,['--input-type=module','-e',spinner,dir],{stdio:['ignore','pipe','pipe']}); c.out='';c.err='';c.stdout.on('data',d=>c.out+=d);c.stderr.on('data',d=>c.err+=d);kids.push(c);}
  const deadline=Date.now()+15000; while(kids.some(c=>!c.out.includes('ready'))){ if(Date.now()>deadline) throw Error('not ready'); await new Promise(r=>setTimeout(r,10)); }
  writeFileSync(join(dir,'go'),''); await waitFor(()=>readdirSync(dir).filter(f=>f.startsWith('seen-live-')).length===5);
  assert.equal(store.beforeSend(s,owner,'a',lock),true); await new Promise(r=>setTimeout(r,200));
  store.sendCommitted(s,owner,'a',lock,()=>client.write('decision')); assert.equal(await received.promise,'decision');
  await new Promise(r=>setTimeout(r,300)); assert.equal(store.get(s).phase,'uncertain');
  lock.close(); await waitFor(()=>readdirSync(dir).some(f=>f.startsWith('seen-unc-'))); writeFileSync(join(dir,'stop'),'');
  await Promise.all(kids.map(c=>once(c,'exit'))); assert.ok(kids.every(c=>c.exitCode===0),kids.map(c=>c.err).join());
  const seen=kids.map(c=>JSON.parse(c.out.replace('ready','').trim()));
  for(const m of seen){ assert.deepEqual(Object.keys(m).filter(k=>!['live-or-unavailable','uncertain'].includes(k)),[],JSON.stringify(seen)); assert.ok(m['live-or-unavailable']>0,'recoverer never observed live owner'); }
  assert.ok(seen.some(m=>m.uncertain>0),'no recoverer observed post-death uncertain'); assert.equal(store.get(s).phase,'uncertain');
 } finally {for(const c of kids) if(c.exitCode===null) c.kill('SIGKILL'); client?.destroy(); lock?.close(); await new Promise(r=>server.close(r)); db.close(); rmSync(dir,{recursive:true,force:true});}
});
