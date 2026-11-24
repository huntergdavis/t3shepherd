import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";

// Host pressure and free-space monitor (issue #11). Owner-desk resource only; it never shells out and never runs
// per request: one timer samples a few tiny /proc files and statfs every 30 s, and requests read the last result.
// Each reading carries its source and sample time; a failed read is reported as unavailable (never as the previous
// number), and a reading older than three intervals is reported as stale. (A per-directory /tmp consumers scan is
// deliberately not part of this monitor; it is a separate follow-up.)
export const MONITOR_INTERVAL_MS = 30_000;
export const STALE_AFTER_MS = 3 * MONITOR_INTERVAL_MS;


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

export function createHostMonitor({
  proc = "/proc", readText = (path) => readFileSync(path, "utf8"), statfs = statfsSync, now = Date.now,
  cpuCount = () => os.availableParallelism(), tmpRoot = "/tmp",
} = {}) {
  const sections = { pressure: null, load: null, space: null };
  let timers = [];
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
        // free = every free block (bfree), available = what a non-root user can use (bavail); the difference is the
        // reserved blocks. Occupied is total minus FREE, so reserved space is not counted as used.
        roots.push({ path, total: stat.blocks * stat.bsize, free: (stat.bfree ?? stat.bavail) * stat.bsize, available: stat.bavail * stat.bsize, ramBacked: fsType !== null, fsType });
      } catch (error) { problems.push(reasonFor(error, `Free space for ${path}`)); }
    }
    return roots.length ? ok("statfs", at, { roots, problems }) : failed("statfs", at, problems.join(" "));
  }
  function sample() {
    sections.pressure = samplePressure();
    sections.load = sampleLoad();
    sections.space = sampleSpace();
  }
  function view(section, name, staleAfterMs, at) {
    if (!section) return { state: "unavailable", reason: "Not sampled yet.", name };
    const age = at - section.sampledAt;
    return { ...section, ageMs: age, stale: section.state === "ok" && age > staleAfterMs, staleAfterMs };
  }
  return {
    sample,
    start() {
      sample();
      timers = [setInterval(sample, MONITOR_INTERVAL_MS)];
      for (const timer of timers) timer.unref();
    },
    stop() { for (const timer of timers) clearInterval(timer); timers = []; },
    snapshot() {
      const at = now();
      return {
        now: at, intervalMs: MONITOR_INTERVAL_MS,
        pressure: view(sections.pressure, "pressure", STALE_AFTER_MS, at),
        load: view(sections.load, "load", STALE_AFTER_MS, at),
        space: view(sections.space, "space", STALE_AFTER_MS, at),
      };
    },
  };
}
