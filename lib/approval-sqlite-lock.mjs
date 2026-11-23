// Disposable proposal only (not wired). Per-owner kernel lock held as an EXCLUSIVE SQLite transaction on a
// dedicated lock database, the same primitive the desk singleton already uses; no python/flock helper.
// Same shape as approval-fd-lock: acquire(...) -> handle {identity, close}; assert(handle, owner) -> identity.
import { lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const held = new WeakMap();
// Linux only. statSync on /proc/self/fd/N follows the link to the inode actually open in this process, so this
// binds identity to SQLite's open file rather than to a pathname. A process-wide scan cannot prove WHICH fd is
// SQLite's lock fd; it proves this process holds that inode open. Nothing else here opens the lock file.
const openInodes = () => { const out = []; for (const n of readdirSync('/proc/self/fd')) { let l, s; try { l = readlinkSync('/proc/self/fd/' + n); s = statSync('/proc/self/fd/' + n, { bigint: true }); } catch { continue; }
  out.push({ link: l, dev: String(s.dev), ino: String(s.ino), reg: s.isFile() }); } return out; };
const holdsInode = (id) => openInodes().some(o => o.reg && o.dev === id.dev && o.ino === id.ino);
const statId = path => { let s; try { s = lstatSync(path, { bigint: true }); } catch (e) { throw Object.assign(Error('Owner lock identity changed'), { code: e.code }); } if (!s.isFile() || s.nlink !== 1n) throw Error('Owner lock identity unavailable'); return { dev: String(s.dev), ino: String(s.ino) }; };
export function acquireApprovalSqliteLock(directory, owner, { create = false, expected = null } = {}) {
  if (!/^[a-f0-9]{32}$/.test(owner)) throw new TypeError('Invalid owner');
  const file = join(directory, `approval-lock-${owner}.db`);
  let before; try { before = statId(file); } catch (e) { if (e.code !== 'ENOENT' || !create) throw e; }
  if (!create && (!before || !expected || before.dev !== expected.dev || before.ino !== expected.ino)) throw Error('Owner identity unavailable');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch { try { db.close(); } catch {} return null; } // live or unavailable
  try {
    const links = openInodes().filter(o => o.reg && o.link === file), inos = new Set(links.map(o => o.dev + ':' + o.ino));
    if (inos.size !== 1) throw Error('Owner identity changed'); // opened file no longer named by the path, or ambiguous
    const identity = { dev: links[0].dev, ino: links[0].ino };
    const named = statId(file); // the pathname must still name that same inode
    if (named.dev !== identity.dev || named.ino !== identity.ino) throw Error('Owner identity changed');
    if (before && (identity.dev !== before.dev || identity.ino !== before.ino)) throw Error('Owner identity changed');
    if (expected && (identity.dev !== expected.dev || identity.ino !== expected.ino)) throw Error('Owner identity changed');
    const state = { owner, db, ...identity, closed: false, file };
    const handle = { identity: Object.freeze(identity), close() { if (!state.closed) { state.closed = true; try { db.close(); } catch {} } } };
    held.set(handle, state); return Object.freeze(handle);
  } catch (e) { try { db.close(); } catch {} throw e; }
}
export function assertApprovalSqliteLock(handle, owner) {
  const s = held.get(handle);
  if (!s || s.owner !== owner || s.closed) throw Error('Owner lock unavailable');
  // DatabaseSync.isTransaction is not available on the supported floor (Node 22.13). Probe instead: while the
  // lock transaction is open, BEGIN must fail; if it succeeds the lock is gone, so undo it and fail closed.
  let inTransaction = false;
  try { s.db.exec('BEGIN'); try { s.db.exec('ROLLBACK'); } catch { /* nothing left to undo */ } } catch { inTransaction = true; }
  if (!inTransaction) throw Error('Owner lock unavailable');
  if (!holdsInode({ dev: s.dev, ino: s.ino })) throw Error('Owner lock identity changed'); // SQLite's open inode
  const id = statId(s.file); if (id.dev !== s.dev || id.ino !== s.ino) throw Error('Owner lock identity changed'); // path still names it
  return { dev: s.dev, ino: s.ino };
}
