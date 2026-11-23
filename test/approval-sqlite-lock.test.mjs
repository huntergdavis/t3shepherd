import {test} from 'node:test'; import assert from 'node:assert/strict'; import {spawn} from 'node:child_process'; import {once} from 'node:events';
import {mkdtempSync,rmSync,renameSync,writeFileSync,linkSync} from 'node:fs'; import {join} from 'node:path';
import {acquireApprovalSqliteLock as acquire, assertApprovalSqliteLock as check} from '../lib/approval-sqlite-lock.mjs';
const owner='a'.repeat(32), tmp=()=>mkdtempSync(join(process.cwd(),'.sqlite-lock-'));
test('exclusion, assert, close, and fabricated handles', () => {
 const dir=tmp(); let a,b; try {
  a=acquire(dir,owner,{create:true}); assert.ok(a); assert.deepEqual(check(a,owner),a.identity);
  assert.throws(()=>check({},owner),/unavailable/); assert.throws(()=>check(a,'b'.repeat(32)),/unavailable/);
  assert.equal(acquire(dir,owner,{expected:a.identity}),null); // live holder excludes others
  a.close(); assert.throws(()=>check(a,owner),/unavailable/);
  b=acquire(dir,owner,{expected:a.identity}); assert.ok(b);
 } finally {a?.close();b?.close();rmSync(dir,{recursive:true,force:true});}
});
test('identity: swap, restore, hardlink, wrong expected', () => {
 const dir=tmp(), path=join(dir,`approval-lock-${owner}.db`); let a,r; try {
  a=acquire(dir,owner,{create:true}); const id=a.identity;
  assert.throws(()=>acquire(dir,owner,{expected:{dev:id.dev,ino:'1'}}),/identity/);
  renameSync(path,path+'.x'); writeFileSync(path,''); // impostor, different inode
  assert.throws(()=>check(a,owner),/identity changed/); // owner detects swap
  assert.throws(()=>acquire(dir,owner,{expected:id}),/identity/); // recoverer rejects impostor
  rmSync(path); renameSync(path+'.x',path); assert.deepEqual(check(a,owner),id); // restore
  linkSync(path,path+'.l'); assert.throws(()=>check(a,owner),/identity unavailable/); rmSync(path+'.l');
  a.close(); r=acquire(dir,owner,{expected:id}); assert.ok(r);
 } finally {a?.close();r?.close();rmSync(dir,{recursive:true,force:true});}
});
test('kernel releases on SIGKILL, holds across SIGSTOP', {timeout:20000}, async () => {
 const dir=tmp(); let child,rec; try {
  const prog=`import {acquireApprovalSqliteLock as a} from './lib/approval-sqlite-lock.mjs'; const l=a(process.argv[1],process.argv[2],{create:true}); console.log(JSON.stringify(l.identity)); process.stdin.resume();`;
  child=spawn(process.execPath,['--input-type=module','-e',prog,dir,owner],{stdio:['pipe','pipe','ignore']});
  const [d]=await once(child.stdout,'data'); const id=JSON.parse(String(d));
  assert.equal(acquire(dir,owner,{expected:id}),null); child.kill('SIGSTOP'); assert.equal(acquire(dir,owner,{expected:id}),null);
  const ex=once(child,'exit'); child.kill('SIGKILL'); await ex;
  rec=acquire(dir,owner,{expected:id}); assert.ok(rec);
 } finally {rec?.close(); if(child&&child.exitCode===null&&child.signalCode===null){const e=once(child,'exit');child.kill('SIGKILL');await e;} rmSync(dir,{recursive:true,force:true});}
});

import {DatabaseSync} from 'node:sqlite'; import net from 'node:net';
import {createApprovalSharedPrototype} from '../lib/approval-shared-prototype.mjs';
import {acquireApprovalSqliteLock,assertApprovalSqliteLock} from '../lib/approval-sqlite-lock.mjs';
test('shared reservation lifecycle on the SQLite lock backend: no replay, uncertain survives, preflight cleared once', {timeout:20000}, async () => {
 const dir=tmp(), db=new DatabaseSync(join(dir,'db')), s={environment:'e',thread:'t',request:'r'};
 const store=createApprovalSharedPrototype(db,dir,{acquire:acquireApprovalSqliteLock,assert:assertApprovalSqliteLock});
 const server=net.createServer(), got=Promise.withResolvers(); server.on('connection',k=>k.once('data',d=>{got.resolve(String(d));k.destroy();}));
 let lock,client; try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  lock=acquireApprovalSqliteLock(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  assert.equal(store.recover(s),'live-or-unavailable');
  client=net.connect(server.address().port,'127.0.0.1'); await once(client,'connect');
  assert.equal(store.beforeSend(s,owner,'a',lock),true);
  store.sendCommitted(s,owner,'a',lock,()=>client.write('decision')); assert.equal(await got.promise,'decision');
  assert.throws(()=>store.sendCommitted(s,owner,'a',lock,()=>assert.fail('replay')),/Send unavailable/);
  lock.close(); assert.equal(store.recover(s),'uncertain'); assert.equal(store.get(s).phase,'uncertain');
  const o2='c'.repeat(32), s2={...s,request:'r2'}, l2=acquireApprovalSqliteLock(dir,o2,{create:true});
  store.registerAndReserve(s2,o2,'b',l2); assert.equal(store.recover(s2),'live-or-unavailable'); l2.close();
  assert.equal(store.recover(s2),'unsent'); assert.equal(store.recover(s2),'unavailable');
 } finally {client?.destroy();lock?.close();await new Promise(r=>server.close(r));db.close();rmSync(dir,{recursive:true,force:true});}
});
