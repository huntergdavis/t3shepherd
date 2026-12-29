import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const mainDb = "statev2.sqlite";
export const sqliteTrio = [mainDb, mainDb + "-wal", mainDb + "-shm"];
const omitted = new Set(["logs", mainDb + "-shm"]);
const oldName = "userdata.0117", candidateName = "userdata.0118";
export const entry = path => lstatSync(path, { throwIfNoEntry: false });

export function syncPath(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function durableJson(path, value, write = writeSync) {
  durableBytes(path, Buffer.from(JSON.stringify(value, null, 2) + "\n"), { write, check: saved => JSON.parse(saved.toString("utf8")) });
}

export function durableBytes(path, bytes, { write = writeSync, check = () => {}, mode = 0o600 } = {}) {
  const digest = data => createHash("sha256").update(data).digest("hex");
  const expected = digest(bytes);
  const verify = file => {
    const saved = readFileSync(file);
    if (saved.length !== bytes.length || digest(saved) !== expected) throw new Error("journal read-back mismatch: " + basename(path));
    check(saved);
  };
  const tmp = path + ".tmp-" + randomUUID();
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      for (let offset = 0; offset < bytes.length;) {
        const count = write(fd, bytes, offset, bytes.length - offset, null);
        if (!Number.isInteger(count) || count <= 0 || count > bytes.length - offset) throw new Error("journal write did not make valid progress");
        offset += count;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    verify(tmp);
    renameSync(tmp, path);
    syncPath(dirname(path));
    verify(path);
  } finally { if (entry(tmp)) unlinkSync(tmp); }
}

export function topology(home, link, oldBinary, newBinary) {
  const current = join(home, "userdata"), old = join(home, oldName), candidate = join(home, candidateName), partial = candidate + ".partial";
  const u = entry(current), o = entry(old), n = entry(candidate), p = entry(partial);
  const bin = readlinkSync(link);
  if (![oldBinary, newBinary].includes(bin) || (o && !o.isDirectory()) || (n && !n.isDirectory()) || (p && !p.isDirectory()))
    throw new Error("unexpected binary or userdata slot path");
  let selected;
  if (u?.isDirectory() && !o && !n && !p && bin === oldBinary) selected = "real";
  else if (!u && o) selected = "missing";
  else if (u?.isSymbolicLink() && o) {
    const target = readlinkSync(current);
    if (target === oldName) selected = "old";
    else if (target === candidateName && n && !p) selected = "new";
  }
  if (!selected) throw new Error("unexpected userdata layout; refusing to overwrite or start it");
  const original = selected === "real" ? current : old;
  if (!entry(join(original, mainDb))?.isFile()) throw new Error("original main DB is missing or not a regular file");
  for (const name of [...sqliteTrio.slice(1), mainDb + "-journal"]) {
    const sidecar = entry(join(original, name));
    if (sidecar && !sidecar.isFile()) throw new Error("original DB sidecar is not a regular file: " + name);
  }
  return { current, old, candidate, partial, original, selected, bin, candidateExists: !!n, partialExists: !!p };
}

// expected is null only for the rename gap; never replace a real directory or an
// unexpected symlink. The temp lives on the same mount and contains no state data.
export function selectLink(path, target, expected) {
  const check = () => {
    const info = entry(path);
    if (expected === null ? !!info : !info?.isSymbolicLink() || readlinkSync(path) !== expected)
      throw new Error("selector changed or is not the expected link: " + path);
  };
  check();
  if (target === expected) return;
  const temp = path + ".t3-upgrade-" + randomUUID();
  symlinkSync(target, temp);
  try { check(); renameSync(temp, path); syncPath(dirname(path)); }
  finally { if (entry(temp)) unlinkSync(temp); }
  if (readlinkSync(path) !== target) throw new Error("selector verification failed: " + path);
}

const decode = p => p.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
export function mountPoints(text = readFileSync("/proc/self/mountinfo", "utf8")) {
  return new Set(text.trim().split("\n").map(row => decode(row.split(" ")[4] || "")));
}

export function copyPlan(source, { exclude = () => false, mounts = mountPoints() } = {}) {
  const root = entry(source);
  if (!root?.isDirectory() || root.dev !== lstatSync(dirname(realpathSync(source))).dev || mounts.has(realpathSync(source)))
    throw new Error("userdata is not a plain same-filesystem directory");
  const physical = realpathSync(source);
  const items = new Map(), originalInodes = new Set(), pruned = new Set();
  let bytes = 0;
  function walk(name, skip = false) {
    const p = join(source, name);
    const st = lstatSync(p);
    if (mounts.has(join(physical, name)) || st.dev !== root.dev || st.isSymbolicLink()) throw new Error("mount or symlink inside copied userdata: " + name);
    if (!st.isDirectory() && !st.isFile()) throw new Error("unsupported userdata entry: " + name);
    if (!skip && (omitted.has(name) || exclude(name))) { pruned.add(name); skip = true; }
    if (!skip) {
      items.set(name, st.isDirectory() ? { kind: "dir", mode: st.mode & 0o7777 } : { kind: "file", size: st.size });
      originalInodes.add(`${st.dev}:${st.ino}`);
    }
    if (st.isDirectory()) for (const child of readdirSync(p).sort()) walk(join(name, child), skip);
    else if (!skip) bytes += st.size;
  }
  for (const name of readdirSync(source).sort()) walk(name);
  if (items.get(mainDb)?.kind !== "file") throw new Error("main DB must be copied as a regular file");
  return { items, originalInodes, pruned, bytes };
}

export async function buildWorkingCopy(source, dest, plan, copy) {
  mkdirSync(dest, { mode: 0o700 }); // exclusive, never resume into a partial candidate
  // Copy whole unaffected subtrees in one cp; recurse only above held entries.
  const split = new Set();
  for (const path of plan.pruned) for (let p = dirname(path); p !== "."; p = dirname(p)) split.add(p);
  const children = new Map();
  for (const name of plan.items.keys()) {
    const p = dirname(name);
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(name);
  }
  async function transfer(name) {
    const out = join(dest, name);
    if (split.has(name)) {
      mkdirSync(out, { mode: plan.items.get(name).mode });
      for (const child of children.get(name) ?? []) await transfer(child);
    } else await copy(join(source, name), out);
  }
  for (const name of children.get(".") ?? []) await transfer(name);
}

export function verifyWorkingCopy(dest, plan) {
  const seen = new Set();
  function verify(name) {
    const path = join(dest, name), st = lstatSync(path), want = plan.items.get(name);
    if (!want || plan.originalInodes.has(`${st.dev}:${st.ino}`)) throw new Error("unplanned or aliased working entry: " + name);
    seen.add(name);
    if (want.kind === "dir" && st.isDirectory()) {
      for (const child of readdirSync(path)) verify(join(name, child));
      syncPath(path);
    } else if (want.kind === "file" && st.isFile() && st.size === want.size) syncPath(path);
    else throw new Error("copy verification failed: " + name);
  }
  for (const name of readdirSync(dest)) verify(name);
  if (seen.size !== plan.items.size) throw new Error("working copy is missing entries");
  syncPath(dest);
}

export function formatGiB(bytes) {
  return typeof bytes === "number" ? (bytes / 1e9).toFixed(1) + " GB" : "unknown";
}

export function assessCopyInputs({ statfs, plan }) {
  const result = { free: null, bytes: null, problems: [] };
  try {
    const fs = statfs();
    result.free = fs.bavail * fs.bsize;
  } catch (error) {
    result.problems.push("filesystem capacity unavailable: " + error.message);
  }
  try {
    result.bytes = plan().bytes;
  } catch (error) {
    result.problems.push(error.message);
  }
  return result;
}