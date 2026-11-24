import { lstatSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import { setImmediate as yieldToLoop } from "node:timers/promises";

// Host pressure and free-space monitor (issue #11). Owner-desk resource only; it never shells out and
// never runs per request: timers sample a few tiny /proc files and statfs every 30 s, and one bounded,
// cooperative scan of /tmp runs every 10 minutes. Requests read the last result. Each reading carries its
// source and sample time; a failed read is reported as unavailable (never as the previous number), and
// a reading older than three intervals is reported as stale.
export const MONITOR_INTERVAL_MS = 30_000;
export const TMP_SCAN_INTERVAL_MS = 600_000;
export const STALE_AFTER_MS = 3 * MONITOR_INTERVAL_MS;
export const TMP_STALE_AFTER_MS = 3 * TMP_SCAN_INTERVAL_MS;
export const TMP_TOP_COUNT = 5;

// statfs f_type magic numbers for RAM-backed filesystems.
const RAM_BACKED = new Map([[0x01021994, "tmpfs"], [0x858458f6, "ramfs"]]);

const percent = (text) => {
  const value = Number(text);
  if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(value) || value < 0 || value > 100) throw new Error("format");
  return value;
};

// "some avg10=0.00 avg60=0.00 avg300=0.00 total=0" (and "full ..." for memory and io).
export function parsePressure(text) {
  const result = {};
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    const [kind, ...fields] = line.trim().split(/\s+/);
    if (!["some", "full"].includes(kind) || result[kind]) throw new Error("format");
    const values = Object.fromEntries(fields.map((field) => field.split("=")));
    result[kind] = { avg10: percent(values.avg10 ?? ""), avg60: percent(values.avg60 ?? "") };
  }
  if (!result.some) throw new Error("format");
  return result;
}

// "0.52 0.58 0.59 1/1234 5678"
export function parseLoadavg(text) {
  const fields = String(text).trim().split(/\s+/);
  const load = fields.slice(0, 3).map((value) => /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN);
  if (fields.length < 4 || load.some((value) => !Number.isFinite(value))) throw new Error("format");
  return { load1: load[0], load5: load[1], load15: load[2] };
}

const reasonFor = (error, what) => {
  if (error?.code === "ENOENT") return `${what} is not available on this host.`;
  if (error?.code === "EACCES" || error?.code === "EPERM") return `${what} is not readable by the desk.`;
  if (error?.message === "format") return `${what} has an unexpected format.`;
  return `${what} could not be read.`;
};

// The real or fixture filesystem for the /tmp scan: directory entries, and lstat (never follows links).
// Synchronous calls on purpose: an async call per entry costs more than the lstat itself, so the walk
// does its work in short slices and yields to the event loop between them.
const realOps = {
  readdir: (path) => readdirSync(path, { withFileTypes: true }).map((entry) => ({ name: entry.name, directory: entry.isDirectory(), link: entry.isSymbolicLink() })),
  lstat: (path) => lstatSync(path),
};

// Allocated bytes under each first-level entry of `root`. Symlinks are not followed, other mounted
// filesystems are skipped, unreadable entries are counted, and the walk runs in `sliceMs` slices. It stops at
// maxEntries or maxMs (then `partial` is true, every total is a lower bound, and `unscannedTopLevel` counts
// the first-level entries never reached). Entries are visited largest-last-time first, so a tight budget is
// spent on the known big consumers; the rest start at a rotating offset so successive scans reach them all.
export async function scanTopLevel(root, {
  ops = realOps, now = Date.now, maxEntries = 150_000, maxMs = 8000, sliceMs = 8, top = TMP_TOP_COUNT,
  previous = new Map(), rotation = 0,
} = {}) {
  const started = now();
  const rootStat = ops.lstat(root);
  let scanned = 0, unreadable = 0, partial = false, sliceStart = started;
  const sizes = new Map();
  const over = () => scanned >= maxEntries || now() - started > maxMs;
  let topLevel;
  try { topLevel = ops.readdir(root); }
  catch (error) { throw Object.assign(new Error(error?.code === "ENOENT" ? "gone" : "unreadable"), { cause: error }); }
  const known = topLevel.filter((entry) => previous.has(entry.name)).sort((a, b) => previous.get(b.name) - previous.get(a.name));
  const rest = topLevel.filter((entry) => !previous.has(entry.name));
  const offset = rest.length ? rotation % rest.length : 0;
  for (const entry of [...known, ...rest.slice(offset), ...rest.slice(0, offset)]) {
    if (partial) break;
    const stack = [{ path: root + "/" + entry.name, directory: entry.directory, link: entry.link }];
    let bytes = 0;
    while (stack.length) {
      if (over()) { partial = true; break; }
      if (now() - sliceStart >= sliceMs) { await yieldToLoop(); sliceStart = now(); }
      const item = stack.pop();
      scanned++;
      let stat;
      try { stat = ops.lstat(item.path); } catch { unreadable++; continue; }
      if (stat.dev !== rootStat.dev) continue;
      bytes += (stat.blocks ?? Math.ceil(stat.size / 512)) * 512;
      if (!item.directory || item.link) continue;
      try { for (const child of ops.readdir(item.path)) stack.push({ path: item.path + "/" + child.name, directory: child.directory, link: child.link }); }
      catch { unreadable++; }
    }
    sizes.set(entry.name, bytes);
  }
  const entries = [...sizes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top).map(([name, bytes]) => ({ name, bytes }));
  return { entries, scanned, unreadable, partial, unscannedTopLevel: topLevel.length - sizes.size, durationMs: now() - started, sizes };
}

export function createHostMonitor({
  proc = "/proc", readText = (path) => readFileSync(path, "utf8"), statfs = statfsSync, now = Date.now,
  cpuCount = () => os.availableParallelism(), tmpRoot = "/tmp", scan = scanTopLevel,
} = {}) {
  const sections = { pressure: null, load: null, space: null, tmpTop: null };
  let timers = [], scanning = false, previousSizes = new Map(), rotation = 0;
  const ok = (source, sampledAt, value) => ({ state: "ok", source, sampledAt, ...value });
  const failed = (source, sampledAt, reason) => ({ state: "unavailable", source, sampledAt, reason });

  function samplePressure() {
    const at = now(), source = proc + "/pressure";
    const value = {};
    try {
      for (const name of ["cpu", "memory", "io"]) value[name] = parsePressure(readText(`${proc}/pressure/${name}`));
      return ok(source, at, value);
    } catch (error) {
      return failed(source, at, reasonFor(error, "Pressure stall information"));
    }
  }
  function sampleLoad() {
    const at = now(), source = proc + "/loadavg";
    try { return ok(source, at, { ...parseLoadavg(readText(source)), cpus: cpuCount() }); }
    catch (error) { return failed(source, at, reasonFor(error, "Load average")); }
  }
  function sampleSpace() {
    const at = now(), roots = [], problems = [];
    for (const path of ["/", tmpRoot]) {
      try {
        const stat = statfs(path);
        const fsType = RAM_BACKED.get(stat.type) ?? null;
        roots.push({ path, total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize, ramBacked: fsType !== null, fsType });
      } catch (error) { problems.push(reasonFor(error, `Free space for ${path}`)); }
    }
    return roots.length ? ok("statfs", at, { roots, problems }) : failed("statfs", at, problems.join(" "));
  }
  function sample() {
    sections.pressure = samplePressure();
    sections.load = sampleLoad();
    sections.space = sampleSpace();
  }
  async function scanTmp() {
    if (scanning) return;
    scanning = true;
    const source = `scan of ${tmpRoot} (first-level directories, no shell)`;
    try {
      const { sizes, ...result } = await scan(tmpRoot, { now, previous: previousSizes, rotation: rotation++ });
      // Remember what was measured so the next, budgeted scan starts with the largest consumers.
      if (sizes instanceof Map) previousSizes = new Map([...previousSizes].filter(([name]) => !sizes.has(name)).concat([...sizes]));
      sections.tmpTop = ok(source, now(), result);
    } catch (error) {
      sections.tmpTop = failed(source, now(), reasonFor(error?.cause ?? error, `${tmpRoot}`));
    } finally { scanning = false; }
  }
  function view(section, name, staleAfterMs, at) {
    if (!section) return { state: "unavailable", reason: "Not sampled yet.", name };
    const age = at - section.sampledAt;
    return { ...section, ageMs: age, stale: section.state === "ok" && age > staleAfterMs, staleAfterMs };
  }
  return {
    sample, scanTmp,
    start() {
      sample();
      void scanTmp();
      timers = [setInterval(sample, MONITOR_INTERVAL_MS), setInterval(() => void scanTmp(), TMP_SCAN_INTERVAL_MS)];
      for (const timer of timers) timer.unref();
    },
    stop() { for (const timer of timers) clearInterval(timer); timers = []; },
    snapshot() {
      const at = now();
      return {
        now: at, intervalMs: MONITOR_INTERVAL_MS, tmpScanIntervalMs: TMP_SCAN_INTERVAL_MS,
        pressure: view(sections.pressure, "pressure", STALE_AFTER_MS, at),
        load: view(sections.load, "load", STALE_AFTER_MS, at),
        space: view(sections.space, "space", STALE_AFTER_MS, at),
        tmpTop: view(sections.tmpTop, "tmpTop", TMP_STALE_AFTER_MS, at),
      };
    },
  };
}
