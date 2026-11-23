// Disposable prototype only. Caller must hold the owner's verified FD lock
// throughout registration, reservation, and send; recovery holds that same
// lock through the transaction. Not wired to the desk.
import { acquireApprovalFdLock as defaultAcquire, assertApprovalFdLock as defaultAssert } from './approval-fd-lock.mjs';
export function createApprovalSharedPrototype(db, directory, backend = { acquire: defaultAcquire, assert: defaultAssert }) {
 const acquireApprovalFdLock = backend.acquire, assertApprovalFdLock = backend.assert;
 db.exec(`CREATE TABLE IF NOT EXISTS prototype_owners(owner TEXT PRIMARY KEY, dev TEXT NOT NULL, ino TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS prototype_reservations(environment TEXT NOT NULL, thread TEXT NOT NULL, request TEXT NOT NULL,
 owner TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE, phase TEXT NOT NULL CHECK(phase IN ('preflight','uncertain')),
 PRIMARY KEY(environment,thread,request))`);
 const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const v=fn(); db.exec('COMMIT'); return v; } catch(e) { db.exec('ROLLBACK'); throw e; } };
 const valid = x => typeof x==='string' && x.length>0 && x.length<=512 && !x.includes('\0') && x.isWellFormed();
 const keys = s => { const k=[s.environment,s.thread,s.request]; if(!k.every(valid)) throw Error('Invalid scope'); return k; };
 const pendingSend = new WeakMap();
 return {
  registerAndReserve(s,owner,attempt,lock) {
   const k=keys(s), identity=assertApprovalFdLock(lock,owner); if(!/^[a-f0-9]{32}$/.test(owner)||!valid(attempt)) throw Error('Invalid owner');
   return tx(()=>{db.prepare('INSERT INTO prototype_owners VALUES(?,?,?)').run(owner,identity.dev,identity.ino); return db.prepare("INSERT INTO prototype_reservations VALUES(?,?,?,?,?,'preflight')").run(...k,owner,attempt).changes===1;});
  },
  beforeSend(s,owner,attempt,lock) { const k=keys(s), ok=tx(()=>{const i=assertApprovalFdLock(lock,owner), registered=db.prepare('SELECT dev,ino FROM prototype_owners WHERE owner=?').get(owner); if(!registered||registered.dev!==i.dev||registered.ino!==i.ino) throw Error('Owner identity changed'); return db.prepare("UPDATE prototype_reservations SET phase='uncertain' WHERE environment=? AND thread=? AND request=? AND owner=? AND attempt=? AND phase='preflight'").run(...k,owner,attempt).changes===1;}); if(ok) pendingSend.set(lock,JSON.stringify([...k,owner,attempt])); return ok; },
  sendCommitted(s,owner,attempt,lock,send) {
   const k=keys(s), token=JSON.stringify([...k,owner,attempt]);
   if(pendingSend.get(lock)!==token) throw Error('Send unavailable');
   pendingSend.delete(lock);
   const i=assertApprovalFdLock(lock,owner), row=db.prepare('SELECT r.owner,r.attempt,r.phase,o.dev,o.ino FROM prototype_reservations r JOIN prototype_owners o ON o.owner=r.owner WHERE r.environment=? AND r.thread=? AND r.request=?').get(...k);
   if(!row||row.owner!==owner||row.attempt!==attempt||row.phase!=='uncertain'||row.dev!==i.dev||row.ino!==i.ino) throw Error('Send unavailable');
   // This function is intentionally synchronous; uncertainty is already durable.
   const result=send(); if(result && typeof result.then==='function') throw Error('Send must be synchronous');
   // Characterization: the callback runs owner code, so it could release the lock itself. Recovery cannot
   // clear an 'uncertain' row, so no replay results; detect and report the loss while keeping uncertainty.
   try { assertApprovalFdLock(lock,owner); } catch { throw Object.assign(Error('Owner lock lost during send; outcome uncertain'),{uncertain:true}); }
   return result;
  },
  get(s) { return db.prepare('SELECT owner,attempt,phase FROM prototype_reservations WHERE environment=? AND thread=? AND request=?').get(...keys(s)) ?? null; },
  recover(s) {
   const k=keys(s), row=db.prepare('SELECT r.owner,r.attempt,o.dev,o.ino FROM prototype_reservations r JOIN prototype_owners o ON o.owner=r.owner WHERE r.environment=? AND r.thread=? AND r.request=?').get(...k);
   if(!row) return 'unavailable';
   let lock; try {lock=acquireApprovalFdLock(directory,row.owner,{expected:{dev:row.dev,ino:row.ino}});} catch {return 'unavailable';}
   if(!lock) return 'live-or-unavailable';
   try { return tx(()=>{const current=db.prepare('SELECT owner,attempt,phase FROM prototype_reservations WHERE environment=? AND thread=? AND request=?').get(...k);
    if(!current||current.owner!==row.owner||current.attempt!==row.attempt) return 'changed';
    if(current.phase==='uncertain') return 'uncertain';
    db.prepare('DELETE FROM prototype_reservations WHERE environment=? AND thread=? AND request=? AND owner=? AND attempt=? AND phase=\'preflight\'').run(...k,row.owner,row.attempt); return 'unsent'; });
   } finally {lock.close();}
  },
 };
}
