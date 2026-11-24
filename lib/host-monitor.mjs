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
  cpuCount = () => os.availableParallelism(), tmpRoot = "/tmp", monotonic = () => performance.now(),
} = {}) {
  const sections = { pressure: null, load: null, space: null };
  let timers = [];
  // sampledAt is wall time for display only. Age is measured on a monotonic clock (sampledMono), so a wall-clock
  // step cannot make a reading look negative-aged, fresh for ever, or instantly stale.
  const ok = (source, sampledAt, value) => ({ state: "ok", source, sampledAt, sampledMono: monotonic(), ...value });
  const failed = (source, sampledAt, reason) => ({ state: "unavailable", source, sampledAt, sampledMono: monotonic(), reason });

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
        // bfree missing means occupied cannot be computed honestly: it is reported as unknown, never guessed from bavail.
        const bfree = stat.bfree ?? null;
        const sane = [stat.blocks, stat.bsize, stat.bavail].every((n) => Number.isFinite(n) && n >= 0) && (bfree === null || (Number.isFinite(bfree) && bfree >= 0));
        if (!sane || stat.bsize <= 0 || (bfree !== null && bfree > stat.blocks) || stat.bavail > (bfree ?? stat.blocks) || stat.bavail > stat.blocks) { problems.push(`Free space for ${path} was reported in an unexpected form.`); continue; }
        if (stat.blocks === 0) {
          // ramfs, and a tmpfs mounted with size=0, report no limit (zero blocks): the space is bounded only by RAM.
          // Say that; "0 B available" would be false. For any other filesystem a zero size is not a reading.
          if (fsType === null) { problems.push(`Free space for ${path} reported no size.`); continue; }
          roots.push({ path, unbounded: true, total: null, free: null, available: null, ramBacked: true, fsType });
          continue;
        }
        // free = every free block (bfree), available = what a non-root user can use (bavail); the difference is the
        // reserved blocks. Occupied is total minus FREE, so reserved space is not counted as used.
        roots.push({ path, total: stat.blocks * stat.bsize, free: bfree === null ? null : bfree * stat.bsize, available: stat.bavail * stat.bsize, ramBacked: fsType !== null, fsType });
      } catch (error) { problems.push(reasonFor(error, `Free space for ${path}`)); }
    }
    return roots.length ? ok("statfs", at, { roots, problems }) : failed("statfs", at, problems.join(" "));
  }
  function sample() {
    sections.pressure = samplePressure();
    sections.load = sampleLoad();
    sections.space = sampleSpace();
  }
  function view(section, name, staleAfterMs) {
    if (!section) return { state: "unavailable", reason: "Not sampled yet.", name };
    const { sampledMono, ...shown } = section;
    // The monotonic clock stops during a suspend, the wall clock does not: the larger elapsed time wins, so a reading
    // that slept for hours is stale on wake. A backward wall step is ignored (negative elapsed counts as 0).
    const age = Math.max(0, monotonic() - sampledMono, now() - section.sampledAt);
    return { ...shown, ageMs: age, stale: section.state === "ok" && age > staleAfterMs, staleAfterMs };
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
        pressure: view(sections.pressure, "pressure", STALE_AFTER_MS),
        load: view(sections.load, "load", STALE_AFTER_MS),
        space: view(sections.space, "space", STALE_AFTER_MS),
      };
    },
  };
}
