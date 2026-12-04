import { open, readFile, readlink, readdir } from "node:fs/promises";
import { join } from "node:path";

const fail = () => new Error("stage_supervision_refused");
export const directoryAnchor = directory => `/proc/self/fd/${directory.fd}`;
export const fileIdentity = info => `${info.dev}:${info.ino}`;

export async function spendStage(directory, approvalId, epoch) {
  // Separate exclusive markers fence collisions on either identifier. Retain
  // the first marker if the second cannot be acquired.
  if (![approvalId, epoch].every(value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value))) {
    throw fail();
  }
  for (const name of [`spent-approval-${approvalId}`, `spent-epoch-${epoch}`]) {
    const file = await open(join(directoryAnchor(directory), name), "wx", 0o600);
    try { await file.sync(); }
    finally { await file.close(); }
    await directory.sync();
  }
}

export function stageWindow({ notBefore, deadline }, now, signal) {
  const parse = value => {
    const time = Date.parse(value);
    if (!Number.isSafeInteger(time) || new Date(time).toISOString() !== value) throw fail();
    return time;
  };
  const start = parse(notBefore);
  const end = parse(deadline);
  if (end <= start || end - start > 3_600_000) throw fail();
  const check = () => {
    const at = now();
    if (at < start || at >= end || signal?.aborted) throw fail();
    return at;
  };
  const lifetime = () => AbortSignal.any([
    AbortSignal.timeout(end - check()), ...(signal ? [signal] : []),
  ]);
  return { check, lifetime, start, end };
}

export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw fail();
  const dir = `/proc/${pid}`;
  const stat = async () => {
    const raw = await readFile(join(dir, "stat"), "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") throw fail();
    return { parent: Number(fields[1]), start: fields[19] };
  };
  const before = await stat();
  const [status, network, namespace] = await Promise.all([
    readFile(join(dir, "status"), "utf8"),
    readlink(join(dir, "ns/net")),
    readlink(join(dir, "ns/pid")),
  ]);
  const after = await stat();
  const local = Number(/^NSpid:\s+([\d\t ]+)$/m.exec(status)?.[1].trim().split(/\s+/).at(-1));
  if (before.start !== after.start || before.parent !== after.parent || !local) throw fail();
  return { pid, ...before, network, namespace, local };
}

export async function descendantProcesses(launcher, proof, locals, { includeWorker = false } = {}) {
  const root = await processIdentity(launcher.pid);
  if (root.start !== launcher.start || proof.network === await readlink("/proc/self/ns/net") || proof.namespace === root.namespace) throw fail();
  const table = new Map();
  await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(async name => {
    const row = await processIdentity(Number(name)).catch(() => null);
    if (row) table.set(row.pid, row);
  }));
  const ancestor = (row, expected) => {
    for (let parent = table.get(row.parent); parent && BigInt(parent.start) >= BigInt(expected.start); parent = table.get(parent.parent)) {
      if (parent.pid === expected.pid) return parent.start === expected.start;
      if (parent.pid === 1 || parent.pid === parent.parent) break;
    }
    return false;
  };
  const lookup = local => {
    const matches = [...table.values()].filter(row =>
      row.local === local && row.network === proof.network && row.namespace === proof.namespace && ancestor(row, root));
    if (matches.length !== 1) throw fail();
    return matches[0];
  };
  const worker = lookup(proof.local);
  if (worker.start !== proof.start) throw fail();
  const rows = Object.fromEntries(Object.entries(locals).map(([role, local]) => [role, lookup(local)]));
  if (new Set(Object.values(rows).map(row => row.pid)).size !== Object.keys(rows).length ||
      !Object.values(rows).every(row => ancestor(row, worker)) ||
      (rows.claude && (!rows.t3 || !ancestor(rows.claude, rows.t3)))) throw fail();
  for (const row of [root, worker, ...Object.values(rows)]) {
    const current = await processIdentity(row.pid);
    if (current.start !== row.start || current.parent !== row.parent) throw fail();
  }
  return includeWorker ? { ...rows, worker } : rows;
}
