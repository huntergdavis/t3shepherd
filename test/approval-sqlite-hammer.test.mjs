import {test} from 'node:test'; import assert from 'node:assert/strict'; import {spawn} from 'node:child_process'; import {once} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync,existsSync,readdirSync,readFileSync} from 'node:fs'; import {join} from 'node:path'; import {DatabaseSync} from 'node:sqlite'; import net from 'node:net';
import {createApprovalSharedPrototype} from '../lib/approval-shared-prototype.mjs';
import {acquireApprovalSqliteLock as acquire, assertApprovalSqliteLock as check} from '../lib/approval-sqlite-lock.mjs';
const backend={acquire,assert:check}, s={environment:'e',thread:'t',request:'r'}, tmp=()=>mkdtempSync(join(process.cwd(),'.sqlite-hammer-'));
const IMPORTS=`import {DatabaseSync} from 'node:sqlite'; import {existsSync,renameSync,writeFileSync,rmSync} from 'node:fs'; import {createApprovalSharedPrototype} from './lib/approval-shared-prototype.mjs'; import {acquireApprovalSqliteLock as acquire, assertApprovalSqliteLock as check} from './lib/approval-sqlite-lock.mjs';`;
const spinner=IMPORTS+`const [dir]=process.argv.slice(1); const db=new DatabaseSync(dir+'/db'); db.exec('PRAGMA busy_timeout=10000'); const store=createApprovalSharedPrototype(db,dir,{acquire,assert:check}); const seen={};
 console.log('ready'); while(!existsSync(dir+'/go')) await new Promise(r=>setTimeout(r,1));
 while(!existsSync(dir+'/stop')){ let o; try{o=store.recover({environment:'e',thread:'t',request:'r'});}catch(e){o='error:'+e.message;} seen[o]=(seen[o]||0)+1; if(o==='live-or-unavailable') writeFileSync(dir+'/seen-live-'+process.pid,''); if(o==='uncertain') writeFileSync(dir+'/seen-unc-'+process.pid,''); await new Promise(r=>setTimeout(r,1)); }
 console.log(JSON.stringify(seen));`;
const swapper=IMPORTS+`const [dir,owner]=process.argv.slice(1); const p=dir+'/approval-lock-'+owner+'.db', x=p+'.x'; let n=0; console.log('ready'); while(!existsSync(dir+'/go')) await new Promise(r=>setTimeout(r,1));
 while(!existsSync(dir+'/stop')){ renameSync(p,x); writeFileSync(p,''); await new Promise(r=>setTimeout(r,3)); rmSync(p); renameSync(x,p); n++; writeFileSync(dir+'/swaps',String(n)); await new Promise(r=>setTimeout(r,3)); }
 console.log(JSON.stringify({swaps:n}));`;
async function waitFor(f,ms=20000){const end=Date.now()+ms; while(!f()){ if(Date.now()>end) throw Error('timed out waiting for observation'); await new Promise(r=>setTimeout(r,10)); }}
const seenCount=(dir,k)=>readdirSync(dir).filter(f=>f.startsWith(k)).length;
async function kids(dir,progs){ const out=[]; for(const [prog,...args] of progs){const c=spawn(process.execPath,['--input-type=module','-e',prog,dir,...args],{stdio:['ignore','pipe','pipe']}); c.out='';c.err='';c.stdout.on('data',d=>c.out+=d);c.stderr.on('data',d=>c.err+=d);out.push(c);}
 const dl=Date.now()+15000; while(out.some(c=>!c.out.includes('ready'))){ if(Date.now()>dl) throw Error('not ready'); await new Promise(r=>setTimeout(r,10)); } return out; }
const results=c=>JSON.parse(c.out.replace('ready','').trim());

test('SQLite backend: live owner transitions and sends while 5 recoverer processes hammer', {timeout:40000}, async () => {
 const dir=tmp(), db=new DatabaseSync(join(dir,'db')); db.exec('PRAGMA busy_timeout=10000'); const store=createApprovalSharedPrototype(db,dir,backend), owner='5'.repeat(32);
 const server=net.createServer(), got=Promise.withResolvers(); server.on('connection',k=>k.once('data',d=>{got.resolve(String(d));k.destroy();}));
 let lock,client,ks=[]; try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  lock=acquire(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  client=net.connect(server.address().port,'127.0.0.1'); await once(client,'connect');
  ks=await kids(dir,Array(5).fill([spinner])); writeFileSync(join(dir,'go'),''); await waitFor(()=>seenCount(dir,'seen-live-')===5);
  assert.equal(store.beforeSend(s,owner,'a',lock),true); await new Promise(r=>setTimeout(r,200));
  store.sendCommitted(s,owner,'a',lock,()=>client.write('decision')); assert.equal(await got.promise,'decision');
  await new Promise(r=>setTimeout(r,300)); assert.equal(store.get(s).phase,'uncertain');
  lock.close(); await waitFor(()=>seenCount(dir,'seen-unc-')>0); writeFileSync(join(dir,'stop'),''); await Promise.all(ks.map(c=>once(c,'exit')));
  assert.ok(ks.every(c=>c.exitCode===0),ks.map(c=>c.err).join()); const seen=ks.map(results);
  for(const m of seen){ assert.deepEqual(Object.keys(m).filter(k=>!['live-or-unavailable','uncertain'].includes(k)),[],JSON.stringify(seen)); assert.ok(m['live-or-unavailable']>0); }
  assert.ok(seen.some(m=>m.uncertain>0)); assert.equal(store.get(s).phase,'uncertain');
 } finally {for(const c of ks) if(c.exitCode===null) c.kill('SIGKILL'); client?.destroy(); lock?.close(); await new Promise(r=>server.close(r)); db.close(); rmSync(dir,{recursive:true,force:true});}
});

test('SQLite backend: concurrent pathname swap/restore against live owner and recoverers never clears or replays', {timeout:40000}, async () => {
 const dir=tmp(), db=new DatabaseSync(join(dir,'db')); db.exec('PRAGMA busy_timeout=10000'); const store=createApprovalSharedPrototype(db,dir,backend), owner='6'.repeat(32);
 let lock,ks=[]; try {
  lock=acquire(dir,owner,{create:true}); store.registerAndReserve(s,owner,'a',lock);
  ks=await kids(dir,[[spinner],[spinner],[spinner],[swapper,owner]]); writeFileSync(join(dir,'go'),'');
  let ok=0,rejected=0; const swapsDone=()=>existsSync(join(dir,'swaps'))&&Number(readFileSync(join(dir,'swaps'),'utf8')||0)>5; const t0=Date.now(), hardEnd=t0+25000; while(Date.now()<hardEnd&&(Date.now()<t0+2500||!(ok>0&&rejected>0&&swapsDone()))){ try{check(lock,owner);ok++;}catch(e){assert.match(e.message,/identity/);rejected++;} await new Promise(r=>setTimeout(r,2)); }
  assert.equal(store.get(s).phase,'preflight'); writeFileSync(join(dir,'stop'),''); await Promise.all(ks.map(c=>once(c,'exit')));
  assert.ok(ks.every(c=>c.exitCode===0),ks.map(c=>c.err).join()); const r=ks.map(results);
  assert.ok(r[3].swaps>5,'swapper too slow'); assert.ok(rejected>0&&ok>0,`owner saw ok=${ok} rejected=${rejected}`);
  for(const m of r.slice(0,3)) assert.deepEqual(Object.keys(m).filter(k=>!['live-or-unavailable','unavailable'].includes(k)),[],JSON.stringify(r)); // never 'unsent'/'changed'
  assert.equal(store.get(s).phase,'preflight'); assert.deepEqual(check(lock,owner),lock.identity); // restored, still ours
  lock.close(); assert.equal(store.recover(s),'unsent'); assert.equal(store.get(s),null);
 } finally {for(const c of ks) if(c.exitCode===null) c.kill('SIGKILL'); lock?.close(); db.close(); rmSync(dir,{recursive:true,force:true});}
});

test('unlinked or replaced lock path fails closed for owner and recoverer', () => {
 const dir=tmp(), owner='7'.repeat(32), path=join(dir,`approval-lock-${owner}.db`); let a; try {
  a=acquire(dir,owner,{create:true}); const id=a.identity;
  rmSync(path); // unlinked: path names nothing, but SQLite still holds the original inode
  assert.throws(()=>check(a,owner),/ENOENT|identity/); // path check fails closed
  writeFileSync(path,''); assert.throws(()=>check(a,owner),/identity changed/); // impostor at path
  assert.throws(()=>acquire(dir,owner,{expected:id}),/identity/); // recoverer cannot adopt the impostor
 } finally {a?.close(); rmSync(dir,{recursive:true,force:true});}
});
