import { lstatSync, opendirSync, readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { Worker } from "node:worker_threads";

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
  if (error?.message === "timeout") return `${what} scan timed out.`;
  if (error?.message === "busy") return `The previous ${what} scan is still running.`;
  if (error?.code === "ENOENT") return `${what} is not available on this host.`;
  if (error?.code === "EACCES" || error?.code === "EPERM") return `${what} is not readable by the desk.`;
  if (error?.message === "format") return `${what} has an unexpected format.`;
  return `${what} could not be read.`;
};

// The real or fixture filesystem for the /tmp scan. lstat never follows links, and its answer (not the
// directory listing's) decides whether to descend, so an entry swapped for a symlink after it was listed is
// not followed. readdir returns names only.
const realOps = {
  // Entry by entry, so a directory with hundreds of thousands of names is never read in one blocking call
  // and the walk's budget applies inside it.
  *readdir(path) {
    const dir = opendirSync(path);
    try { for (let entry; (entry = dir.readSync());) yield entry.name; }
    finally { dir.closeSync(); }
  },
  lstat(path) {
    const stat = lstatSync(path);
    return { dev: stat.dev, ino: stat.ino, nlink: stat.nlink, blocks: stat.blocks, size: stat.size, directory: stat.isDirectory(), link: stat.isSymbolicLink() };
  },
};
const HARDLINK_TRACK_LIMIT = 100_000;
// The first-level listing is capped, and what is remembered is a subset of the listing, so memory is bounded by
// this one number: every listed name keeps its scan number, which is what makes the rotation reach all of them.
// (A smaller memory than the listing would evict recently measured names, which then look "never measured"
// and are measured again ahead of the unmeasured tail: the tail would starve.) Past the cap the rest of the
// directory is not examined at all and the reading says so (`listingTruncated`).
export const MAX_TOP_LEVEL = 200_000;
// A cut-short sample that cannot be compared with an older bigger one is not allowed to hide behind it for ever.
export const RETAIN_SCANS = 3;
export const TMP_FIRST_SCAN_DELAY_MS = 120_000;

// Allocated bytes under each first-level entry of `root`, in short slices that yield to the event loop.
// Symlinks are not followed, other filesystems are skipped, unreadable entries are counted, and a file with
// several links is counted once (first seen; past hardlinkLimit tracked inodes it may be counted more than
// once and `approximate` is set). The walk stops at maxEntries or maxMs; then `partial` is true.
//
// Fair under a budget. Every entry gets the SAME allowance, entryShare of the budget (a bigger entry is cut
// short and reported as "at least"), so two samples of one entry are always comparable. Order: the few entries
// that were big last time (at least half the largest and eight times the median; priorityShare/entryShare of
// them, at least one) go
// first, then everything else least-recently-measured first (never measured first), so no first-level entry
// can be starved by the big ones.
//
// `previous` maps name -> { bytes, scan, attempted, lowerBound, sampled, cut } (`scan`: when the value was
// measured, shown as its age; `attempted`: when the entry was last walked, which orders the rotation; `cut`: why
// a lower bound ended, "cap", "time" or "budget") and the returned `memory` is that map rebuilt from the CURRENT
// listing only (deleted names are dropped; at most MAX_TOP_LEVEL entries). See the replacement rule below.
// `entries` ranks every remembered entry with its age and whether it is a lower bound.
export async function scanTopLevel(root, {
  ops = realOps, now = Date.now, maxEntries = 150_000, maxMs = 8000, sliceMs = 8, top = TMP_TOP_COUNT,
  previous = new Map(), generation = 1, priorityShare = 0.5, entryShare = 0.25, hardlinkLimit = HARDLINK_TRACK_LIMIT, listingShare = 0.25, skipShare = 0.5, listingCursor = 0, cycleScans = 1, lastCycleScans = 0, cycleId = 1, memoryLimit = MAX_TOP_LEVEL, session = null,
} = {}) {
  const started = now();
  const rootStat = ops.lstat(root);
  let scanned = 0, unreadable = 0, partial = false, sliceStart = started, approximate = false;
  const measured = new Map(), seenInodes = new Set();
  const names = [];
  let listingTruncated = false, listingCut = null, nextCursor = 0;
  // Discovering the names is part of the budget. A listing too slow to finish in its time share is read in
  // WINDOWS across scans: the next scan skips what earlier windows already covered (skipping is bounded by
  // skipShare of the time, and counted as work), then discovers a fresh window for listingShare of the time,
  // wrapping to the start when it reaches the end. Whatever a scan did not reach is reported, never assumed absent.
  const skipDeadline = started + maxMs * skipShare;
  let listingDeadline = Infinity, index = 0;
  try {
    if (session) {
      // A long-lived reader (the persistent worker keeps `session` between scans): the directory handle stays open
      // and the next scan RESUMES where this one stopped, so no scan re-reads or skips what earlier ones covered.
      if (!session.iter || session.root !== root) {
        try { session.iter?.return?.(); } catch { /* already closed */ }
        if (session.root !== root) session.pending = []; // names carried from another root are not this root's
        session.iter = ops.readdir(root)[Symbol.iterator](); session.root = root; session.pos = 0;
      }
      // Names listed by an earlier scan that it had no budget to measure come first: progress is made on what was
      // already discovered before more is read, so a window is never discovered, forgotten and re-discovered.
      const carried = session.pending ?? [];
      session.pending = [];
      // A name can be both carried and listed again (a fast listing wraps within a scan or two): one copy only, or
      // the carry multiplies and the duplicates fill the cap that new names need.
      const queued = new Set();
      for (const name of carried) if (!queued.has(name)) { queued.add(name); names.push(name); }
      const carriedCount = names.length;
      const startPos = session.pos;
      listingDeadline = now() + maxMs * listingShare;
      let finished = false, advanced = 0;
      try {
        for (;;) {
          if (names.length >= MAX_TOP_LEVEL || names.length >= Math.max(1, maxEntries)) { listingCut = "cap"; break; }
          // Every advance of the iterator counts against the time share, duplicates of carried names included: a
          // listing that only repeats what is queued must not be able to consume the whole scan.
          if (advanced > 0 && now() > listingDeadline) { listingCut = "time"; break; }
          const step = session.iter.next();
          if (step.done) { finished = true; break; }
          session.pos++; advanced++;
          if (queued.has(step.value)) continue;
          queued.add(step.value);
          names.push(step.value);
        }
      } catch (error) { session.iter = null; throw error; }
      if (finished) { session.iter = null; session.pos = 0; nextCursor = 0; } else nextCursor = session.pos;
      if (listingCut || startPos > 0) { partial = true; listingTruncated = true; listingCut ??= "window"; }
    } else for (const name of ops.readdir(root)) {
      if (index < listingCursor) {
        index++;
        if (now() > skipDeadline) { partial = true; listingTruncated = true; listingCut = "time"; break; } // cannot reach the window: restart at the front next time
        continue;
      }
      if (names.length === 0) listingDeadline = now() + maxMs * listingShare;
      if (names.length >= MAX_TOP_LEVEL) { partial = true; listingTruncated = true; listingCut = "cap"; nextCursor = listingCursor + names.length; break; }
      if (names.length > 0 && now() > listingDeadline) { partial = true; listingTruncated = true; listingCut = "time"; nextCursor = listingCursor + names.length; break; }
      names.push(name);
    }
    if (!session && listingCursor > 0 && !listingCut) { partial = true; listingTruncated = true; listingCut = "window"; } // the front was covered by an earlier scan
  } catch (error) { throw Object.assign(new Error(error?.code === "ENOENT" ? "gone" : "unreadable"), { cause: error }); }
  const present = new Set(names);
  const memoryOf = (name) => previous.get(name);
  // Rotation follows when an entry was last WALKED, not when its stored value last changed: a value that was
  // kept (its walk was cut short) must not look "old" and be walked first, scan after scan, ahead of everyone.
  const lastAttempt = (name) => memoryOf(name)?.attempted ?? memoryOf(name)?.scan ?? 0;
  // Refreshed first: the few entries that are actually big (at least half the largest known one).
  // One pass over the listing: each name's remembered entry is looked up once.
  const knownNames = [], knownBytes = [];
  let largest = 0; // not Math.max(...): a spread of 100,000+ arguments overflows the stack
  for (const name of names) {
    const bytes = memoryOf(name)?.bytes;
    if (bytes > 0) { knownNames.push(name); knownBytes.push(bytes); if (bytes > largest) largest = bytes; }
  }
  const priorityCount = Math.max(1, Math.floor(priorityShare / entryShare));
  // "Big" must stand out from the typical entry too: uniformly sized entries have no refresh-first set.
  // Typed-array sort: 200,000 numbers in tens of ms, where a comparator callback is several times slower.
  const sorted = Float64Array.from(knownBytes).sort();
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const bigAt = Math.max(largest / 2, 8 * median);
  // Setup is inside the budget too: if discovery already used the time it was allowed, skip the refresh-first set.
  const priority = [];
  if (now() - started <= maxMs * (listingShare + skipShare)) {
    for (let i = 0; i < knownNames.length; i++) if (knownBytes[i] >= bigAt) priority.push(knownNames[i]);
    // The priorityCount biggest are chosen by size, then WALKED least recently first: when the allowance fits only
    // one walk, they alternate instead of the biggest taking every scan.
    priority.sort((a, b) => memoryOf(b).bytes - memoryOf(a).bytes || (a < b ? -1 : a > b ? 1 : 0)).splice(priorityCount);
    priority.sort((a, b) => lastAttempt(a) - lastAttempt(b));
  }
  const entryCap = Math.max(1, Math.ceil(maxEntries * entryShare)), entryMs = maxMs * entryShare;
  // The work AFTER measuring (rebuilding and selecting among up to 200,000 remembered entries, native passes of
  // roughly 10 us per entry) is inside the budget too, so measuring stops that much early on a big memory; the
  // reserve is at most a quarter of the budget and is zero for the small memories the time-bound tests use.
  const reserveMs = previous.size > 1000 ? Math.min(maxMs * 0.25, previous.size * 0.01) : 0;
  const exhausted = () => scanned >= maxEntries || now() - started > maxMs - reserveMs;

  async function measure(name, until = Infinity) {
    const deadline = Math.min(now() + entryMs, until);
    const stack = [root + "/" + name];
    let bytes = 0, complete = true, cut = null, failed = 0, gone = false;
    const startCount = scanned;
    // Why a walk ends early matters: only the entry cap is a fixed count; the time share and the global budget
    // cut after however many entries the disk allowed, so their counts are not comparable between scans.
    // A part that could not be read (permissions, I/O error, swapped directory) makes this entry's size a lower
    // bound whatever else happens; something that merely vanished mid-scan is not a failure.
    const fail = () => { unreadable++; failed++; };
    const reason = () => (scanned - startCount >= entryCap ? "cap" : now() > deadline ? "time" : exhausted() ? "budget" : null);
    while (stack.length) {
      if (reason() !== null) { partial = true; complete = false; cut = reason(); break; }
      if (now() - sliceStart >= sliceMs) { await yieldToLoop(); sliceStart = now(); }
      const path = stack.pop();
      scanned++;
      let stat;
      try { stat = ops.lstat(path); } catch (error) { if (error?.code !== "ENOENT") fail(); else if (scanned - startCount === 1) gone = true; continue; }
      if (stat.dev !== rootStat.dev) continue;
      if (!stat.directory && stat.nlink > 1 && Number.isFinite(stat.ino)) {
        const key = stat.dev + ":" + stat.ino;
        if (seenInodes.has(key)) continue;
        if (seenInodes.size < hardlinkLimit) seenInodes.add(key); else approximate = true;
      }
      bytes += (stat.blocks ?? Math.ceil(stat.size / 512)) * 512;
      if (!stat.directory || stat.link) continue;
      try {
        // Hold no more names than the walk can still visit: the entry allowance and the global budget, less what is
        // already queued. One name past that proves the listing was longer, and the walk is then cut short.
        const capRoom = entryCap - (scanned - startCount), budgetRoom = maxEntries - scanned;
        const room = Math.max(0, Math.min(capRoom, budgetRoom) - stack.length);
        const children = [];
        let truncated = false;
        for (const child of ops.readdir(path)) {
          if (children.length >= room) { truncated = true; break; }
          children.push(child);
          if (children.length % 1024 === 0 && (exhausted() || now() > deadline)) { partial = true; complete = false; cut = now() > deadline ? "time" : "budget"; break; }
        }
        if (truncated) { partial = true; complete = false; cut ??= capRoom <= budgetRoom ? "cap" : "budget"; }
        // The directory must still be the one that was measured; a swap between lstat and readdir is dropped.
        // This confirms only that this pathname still names the same inode. Paths are walked by name, so an ANCESTOR
        // replaced after it was checked (for example by a symlink) is not detected for the rest of that walk: the
        // scan is read-only and counts allocated bytes only, but a size can then include something outside the tree.
        const again = ops.lstat(path);
        if (again.ino !== stat.ino || again.dev !== stat.dev || !again.directory) { fail(); continue; }
        for (const child of children) stack.push(path + "/" + child);
      } catch (error) { if (error?.code !== "ENOENT") fail(); }
    }
    if (failed > 0) {
      partial = true; complete = false; cut ??= "unreadable";
    }
    return { bytes, complete, cut, sampled: scanned - startCount, failed, gone };
  }

  // What is left for measuring is the budget minus discovery and the post-measure reserve. The refresh-first phase
  // may use only priorityShare of THAT (each of its walks is cut at that line), so the rotation behind it always
  // has the rest: discovery, two priority walks and the reserve together must not consume the whole allowance.
  const measureStart = now();
  const measureAllowance = Math.max(0, maxMs - reserveMs - (measureStart - started));
  const priorityUntil = measureStart + measureAllowance * priorityShare;
  for (const name of priority) {
    if (exhausted()) { partial = true; break; }
    if (now() >= priorityUntil) break; // unreached priority entries fall back into the rotation below
    measured.set(name, await measure(name, priorityUntil));
  }
  // Everything the refresh phase did not reach goes least recently measured first.
  // Bucketed by the generation they were last walked (small integers), each bucket in plain code-unit order: no
  // comparator callback and no locale-aware compare over a 200,000-name listing, which took seconds under load.
  const buckets = new Map();
  for (const name of names) {
    if (measured.has(name)) continue;
    const key = lastAttempt(name);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(name);
  }
  const rest = [];
  for (const key of [...buckets.keys()].sort((a, b) => a - b)) for (const name of buckets.get(key).sort()) rest.push(name);
  for (const name of rest) {
    if (exhausted()) { partial = true; break; }
    measured.set(name, await measure(name));
  }
  if (session) session.pending = names.filter((name) => !measured.has(name)); // discovered, not yet measured
  const carriedUnmeasured = session ? session.pending.length : 0;
  // Rebuild what we remember from the current listing only.
  const memory = new Map();
  for (const name of present) {
    const before = previous.get(name);
    if (measured.has(name)) {
      const { bytes, complete, cut, sampled, failed, gone } = measured.get(name);
      if (gone) continue; // deleted since it was listed (or carried): forgotten at once, not remembered as 0 bytes
      const fresh = { bytes, scan: generation, attempted: generation, lowerBound: !complete, sampled, cut, unreadable: failed, seen: cycleId };
      // A complete walk always wins, and so does one that found more bytes (growth is proof). A cut-short walk
      // that found fewer is comparable with the earlier sample only when it stopped at the entry cap, the earlier
      // one was complete or also stopped at the cap, and it looked at no fewer entries: then the directory
      // changed and the new sample replaces it. A walk cut by time or by the global budget says nothing about a
      // bigger earlier sample, so that sample is kept (labelled with its true age) but only for RETAIN_SCANS scans.
      const comparable = cut === "cap" && failed === 0 && !before?.unreadable && (before?.lowerBound === false || before?.cut === "cap") && sampled >= (before?.sampled ?? 0);
      if ((complete && failed === 0) || !before || bytes >= before.bytes || comparable || generation - before.scan >= RETAIN_SCANS) memory.set(name, fresh);
      else memory.set(name, { ...before, attempted: generation, seen: cycleId });
    } else if (before) memory.set(name, { ...before, seen: cycleId });
  }
  // Every entry for a name in this listing was stamped (seen) with the listing cycle above, as it was built.
  // A truncated or windowed listing says nothing about names it did not reach, so those keep their remembered
  // value, with its true age. Retention counts LISTING CYCLES, not scans: an unlisted name is kept until the
  // listing has completed two whole cycles in which it was not seen (so a name that a changing
  // directory made the cursor step over once is not lost). Scan counts and per-scan latency cannot expire it
  // before its window comes round again; a deleted name is forgotten after at most two cycles.
  // Seen in cycle s: absent from cycle s+1 (one whole pass) and then from cycle s+2. It is dropped only when that
  // second pass COMPLETES (this scan reaches the end of the listing), never while that pass is still under way.
  const keepSeenFrom = nextCursor === 0 ? cycleId - 1 : cycleId - 2;
  let droppedForCapacity = 0;
  if (listingTruncated) {
    const isEligible = (name, before) => !present.has(name) && (before.seen ?? cycleId) >= keepSeenFrom;
    const room = Math.max(0, memoryLimit - memory.size);
    // Counted first, with no allocation: in the common case everything eligible fits.
    let eligibleCount = 0;
    for (const [name, before] of previous) if (isEligible(name, before)) eligibleCount++;
    if (eligibleCount <= room) {
      for (const [name, before] of previous) if (isEligible(name, before)) memory.set(name, before);
    } else {
      // At capacity the entries that stay are the LARGEST (the ones this monitor exists to show), never the first
      // in map order, and never chosen by a comparator sort after the scan budget is spent: a typed-array sort of
      // the sizes (native) gives the cut-off; entries above it stay and ties at the cut-off fill what is left.
      // The rest are counted and reported (`droppedForCapacity`), not silently forgotten.
      droppedForCapacity = eligibleCount - room;
      if (room > 0) {
        const sizes = new Float64Array(eligibleCount);
        let i = 0;
        for (const [name, before] of previous) if (isEligible(name, before)) sizes[i++] = before.bytes;
        const cutoff = sizes.sort()[eligibleCount - room];
        let above = 0;
        for (let k = 0; k < sizes.length; k++) if (sizes[k] > cutoff) above++;
        let ties = room - above;
        for (const [name, before] of previous) {
          if (!isEligible(name, before)) continue;
          if (before.bytes > cutoff) memory.set(name, before);
          else if (before.bytes === cutoff && ties > 0) { memory.set(name, before); ties--; }
        }
      }
    }
  }
  // Top N by selection, not a full sort of up to 200,000 remembered entries with a locale-aware comparator.
  const better = (a, b) => b[1].bytes - a[1].bytes || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const best = [];
  for (const item of memory) {
    if (best.length === top && better(item, best[top - 1]) >= 0) continue;
    let at = best.length;
    while (at > 0 && better(item, best[at - 1]) < 0) at--;
    best.splice(at, 0, item);
    if (best.length > top) best.pop();
  }
  const entries = best
    .map(([name, value]) => ({ name, bytes: value.bytes, scansAgo: generation - value.scan, lowerBound: Boolean(value.lowerBound), unreadable: value.unreadable ?? 0 }));
  return {
    entries, scanned, unreadable, partial, approximate, listingTruncated, listingCut, listingCursor: nextCursor, cycleScans: nextCursor === 0 ? 1 : cycleScans + 1,
    // Length of the last completed cycle: a measured name that is still there but outside this window is kept for
    // that long, so a wrap does not erase the leaders measured earlier in the cycle.
    lastCycleScans: nextCursor === 0 ? Math.max(cycleScans, lastCycleScans) : lastCycleScans,
    cycleId: nextCursor === 0 ? cycleId + 1 : cycleId, droppedForCapacity,
    carriedUnmeasured, topLevelTotal: present.size, unscannedTopLevel: present.size - measured.size,
    neverMeasured: [...present].filter((name) => !memory.has(name)).length, durationMs: now() - started, memory,
  };
}

// The scan runs on a worker thread so that no filesystem call, however slow under load, can stall the desk's
// event loop. One worker at a time; if it has not answered within maxMs plus a grace period it is terminated
// and the reading becomes unavailable, and no new scan starts until the old thread has actually exited.
let activeWorker = null, idleWorker = null;
const cleaned = new WeakSet();
export function scanInWorker(root, options = {}, { workerFile = new URL("./host-monitor-worker.mjs", import.meta.url), graceMs = 5000 } = {}) {
  if (activeWorker) return Promise.reject(new Error("busy"));
  const { maxEntries, maxMs = 8000, sliceMs, top, generation, priorityShare, previous, listingCursor, cycleScans, lastCycleScans, cycleId, listingShare, skipShare, includeMemory } = options;
  return new Promise((resolve, reject) => {
    // The worker is reused between scans so its open directory handle (the resumable root listing) survives.
    // Reuse only a worker of the same kind; any other idle one is retired.
    if (idleWorker && idleWorker.file !== String(workerFile)) { void idleWorker.worker.terminate(); idleWorker = null; }
    const worker = idleWorker?.worker ?? new Worker(workerFile);
    idleWorker = null;
    worker.ref();
    activeWorker = worker;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.off("message", onMessage); worker.off("error", onError); worker.off("exit", onExit);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => { finish(new Error("timeout")); void worker.terminate(); }, maxMs + graceMs);
    timer.unref();
    const onMessage = (message) => {
      if (activeWorker === worker) activeWorker = null;
      idleWorker = { worker, file: String(workerFile) }; worker.unref();
      finish(message.failure ? Object.assign(new Error(message.failure), { cause: { code: message.code } }) : null, message.result);
    };
    const onError = (error) => { void worker.terminate(); finish(error); };
    const onExit = (code) => finish(new Error("exit " + code));
    // Whatever happens to the scan, the thread's exit frees the slot: no new scan starts until the old one is gone.
    if (!cleaned.has(worker)) { // once per worker, not per scan: a reused worker must not collect a listener per scan
      cleaned.add(worker);
      worker.once("exit", () => { if (activeWorker === worker) activeWorker = null; if (idleWorker?.worker === worker) idleWorker = null; });
    }
    worker.on("message", onMessage); worker.on("error", onError); worker.on("exit", onExit);
    worker.postMessage({ root, options: { maxEntries, maxMs, sliceMs, top, generation, priorityShare, previous, listingCursor, cycleScans, lastCycleScans, cycleId, listingShare, skipShare, includeMemory } });
  });
}

export function createHostMonitor({
  proc = "/proc", readText = (path) => readFileSync(path, "utf8"), statfs = statfsSync, now = Date.now,
  cpuCount = () => os.availableParallelism(), tmpRoot = "/tmp", scan = scanInWorker,
} = {}) {
  const sections = { pressure: null, load: null, space: null, tmpTop: null };
  let timers = [], scanning = false, memory = new Map(), generation = 0, cursor = 0, cycle = 1, lastCycle = 0, cycleNo = 1;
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
    const source = `scan of ${tmpRoot} (first-level entries, no shell)`;
    try {
      // What was measured is remembered (current names only) so the next, budgeted scan stays fair.
      const { memory: next, ...result } = await scan(tmpRoot, { now, generation: ++generation, listingCursor: cursor, cycleScans: cycle, lastCycleScans: lastCycle, cycleId: cycleNo,
        // The worker keeps its own memory; only an injected scan that hands memory back is given it again, so a
        // large Map is never structured-cloned on this thread.
        ...(memory.size ? { previous: memory } : {}) });
      if (next instanceof Map) memory = next;
      cursor = result.listingCursor ?? 0; cycle = result.cycleScans ?? 1; lastCycle = result.lastCycleScans ?? 0; cycleNo = result.cycleId ?? 1;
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
      // The first scan waits two minutes: startup (and a busy host) should not also pay for a /tmp walk.
      // Until then the reading is "Not sampled yet", which the desk shows as unavailable.
      const first = setTimeout(() => {
        void scanTmp();
        timers.push(setInterval(() => void scanTmp(), TMP_SCAN_INTERVAL_MS));
        timers.at(-1).unref();
      }, TMP_FIRST_SCAN_DELAY_MS);
      timers = [setInterval(sample, MONITOR_INTERVAL_MS), first];
      for (const timer of timers) timer.unref();
    },
    stop() { for (const timer of timers) { clearInterval(timer); clearTimeout(timer); } timers = []; },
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
