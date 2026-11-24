// Linux-only non-live prototype. The Python helper is an experimental syscall
// bridge, not an approved runtime dependency or product implementation.
import { constants, openSync, closeSync, fstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const held = new WeakMap();
export function assertApprovalFdLock(lock, owner) {
  const item = held.get(lock);
  if (!item || item.owner !== owner || item.closed) throw Error('Owner lock unavailable');
  const s = fstatSync(item.fd, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || String(s.dev) !== item.dev || String(s.ino) !== item.ino) throw Error('Owner lock identity changed');
  // Reacquire on the same open file description. If the lock was released and
  // another holder acquired it, this fails before a durable send transition.
  const check = spawnSync(item.helper, ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'], {stdio:['ignore','ignore','ignore',item.fd], timeout:3000});
  if (check.error || check.status !== 0) throw Error('Owner lock unavailable');
  return {dev:item.dev, ino:item.ino};
}

export function acquireApprovalFdLock(directory, owner, { create = false, expected = null, helper = 'python3' } = {}) {
  if (!/^[a-f0-9]{32}$/.test(owner)) throw new TypeError('Invalid owner');
  const file = join(directory, `approval-fd-${owner}`);
  let fd;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
    const stat = fstatSync(fd, { bigint: true });
    const identity = { dev: String(stat.dev), ino: String(stat.ino) };
    if (!stat.isFile() || stat.nlink !== 1n || (!create && (!expected || identity.dev !== expected.dev || identity.ino !== expected.ino))) throw Error('Owner identity unavailable');
    const child = spawnSync(helper, ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'], {stdio:['ignore','ignore','ignore',fd], timeout: 3000});
    if (child.error || child.status !== 0) { closeSync(fd); return null; }
    const owned = fd; fd = undefined;
    const state = {owner, fd:owned, dev:identity.dev, ino:identity.ino, closed:false, helper};
    const result = { identity: Object.freeze(identity), close() { if (!state.closed) { state.closed=true; closeSync(owned); } } };
    held.set(result, state);
    return Object.freeze(result);
  } catch (error) { if (fd !== undefined) closeSync(fd); throw error; }
}
