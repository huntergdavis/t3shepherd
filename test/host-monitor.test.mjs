import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createHostMonitor, MAX_TOP_LEVEL, RETAIN_SCANS, MONITOR_INTERVAL_MS, parseLoadavg, parsePressure, scanInWorker, scanTopLevel, STALE_AFTER_MS,
  TMP_FIRST_SCAN_DELAY_MS, TMP_SCAN_INTERVAL_MS, TMP_STALE_AFTER_MS,
} from "../lib/host-monitor.mjs";

const TMPFS = 0x01021994, EXT4 = 0xef53;
const psi = (some, full) => `some avg10=${some[0]} avg60=${some[1]} avg300=0.00 total=12345\n` +
  (full ? `full avg10=${full[0]} avg60=${full[1]} avg300=0.00 total=99\n` : "");

function procFixture(t, { pressure = true, load = "0.52 0.58 0.59 1/1234 5678\n" } = {}) {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "host-proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (pressure) {
    mkdirSync(join(root, "pressure"));
    writeFileSync(join(root, "pressure/cpu"), psi(["1.50", "0.80"]));
    writeFileSync(join(root, "pressure/memory"), psi(["0.20", "0.10"], ["0.05", "0.02"]));
    writeFileSync(join(root, "pressure/io"), psi(["12.00", "7.25"], ["10.00", "6.00"]));
  }
  if (load !== null) writeFileSync(join(root, "loadavg"), load);
  return root;
}
const fakeStatfs = (table) => (path) => {
  const entry = table[path];
  if (entry instanceof Error) throw entry;
  return entry;
};
const errno = (code) => Object.assign(new Error(code), { code });

test("PSI parser reads some and optional full avg10/avg60 and rejects malformed input", () => {
  assert.deepEqual(parsePressure(psi(["1.50", "0.80"], ["0.05", "0.02"])), {
    some: { avg10: 1.5, avg60: 0.8 }, full: { avg10: 0.05, avg60: 0.02 },
  });
  assert.deepEqual(parsePressure(psi(["0.00", "0.00"])), { some: { avg10: 0, avg60: 0 } });
  for (const bad of ["", "full avg10=0.00 avg60=0.00 avg300=0 total=0\n", "some avg10=abc avg60=1 avg300=1 total=1\n",
    "some avg10=101.00 avg60=1 avg300=1 total=1\n", "some avg10=1 avg300=1 total=1\n",
    "some avg10=1 avg60=1 total=1\nsome avg10=2 avg60=2 total=2\n", "bogus avg10=1 avg60=1\n", "some avg10=-1 avg60=1\n"])
    assert.throws(() => parsePressure(bad), /format/, JSON.stringify(bad));
});

test("loadavg parser reads the three averages and rejects malformed input", () => {
  assert.deepEqual(parseLoadavg("0.52 0.58 0.59 1/1234 5678\n"), { load1: 0.52, load5: 0.58, load15: 0.59 });
  for (const bad of ["", "0.5 0.5 0.5", "a b c d", "0.5 -1 0.5 1/1 1\n", "NaN 0 0 1/1 1"])
    assert.throws(() => parseLoadavg(bad), /format/, JSON.stringify(bad));
});

test("a fixture /proc and statfs yield source, timestamp and values; RAM-backed /tmp is identified", t => {
  const proc = procFixture(t);
  let clock = 1_700_000_000_000;
  const monitor = createHostMonitor({ proc, now: () => clock, cpuCount: () => 8,
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1000, bsize: 4096, bavail: 250 }, "/tmp": { type: TMPFS, blocks: 2048, bsize: 4096, bavail: 1024 } }) });
  monitor.sample();
  clock += 5000;
  const snap = monitor.snapshot();
  assert.equal(snap.now, clock);
  assert.equal(snap.pressure.state, "ok");
  assert.equal(snap.pressure.source, proc + "/pressure");
  assert.equal(snap.pressure.sampledAt, 1_700_000_000_000);
  assert.equal(snap.pressure.ageMs, 5000);
  assert.deepEqual(snap.pressure.io, { some: { avg10: 12, avg60: 7.25 }, full: { avg10: 10, avg60: 6 } });
  assert.deepEqual(snap.pressure.cpu, { some: { avg10: 1.5, avg60: 0.8 } });
  assert.deepEqual(snap.load, { state: "ok", source: proc + "/loadavg", sampledAt: 1_700_000_000_000, load1: 0.52, load5: 0.58, load15: 0.59, cpus: 8,
    ageMs: 5000, stale: false, staleAfterMs: STALE_AFTER_MS });
  assert.equal(snap.space.source, "statfs");
  assert.deepEqual(snap.space.roots, [
    { path: "/", total: 4096000, free: 1024000, ramBacked: false, fsType: null },
    { path: "/tmp", total: 8388608, free: 4194304, ramBacked: true, fsType: "tmpfs" },
  ]);
  assert.equal(snap.tmpTop.state, "unavailable");
  assert.equal(snap.tmpTop.reason, "Not sampled yet.");
});

test("missing, unreadable and malformed sources are unavailable with a fixed reason and never leak file content or paths", t => {
  const noPsi = createHostMonitor({ proc: procFixture(t, { pressure: false, load: null }), statfs: fakeStatfs({ "/": errno("EACCES"), "/tmp": errno("ENOENT") }) });
  noPsi.sample();
  const snap = noPsi.snapshot();
  assert.equal(snap.pressure.state, "unavailable");
  assert.equal(snap.pressure.reason, "Pressure stall information is not available on this host.");
  assert.equal(snap.load.reason, "Load average is not available on this host.");
  assert.equal(snap.space.state, "unavailable");
  assert.match(snap.space.reason, /Free space for \/ is not readable by the desk\./);
  assert.match(snap.space.reason, /Free space for \/tmp is not available on this host\./);
  const secret = "SECRET-FILE-CONTENT";
  const bad = createHostMonitor({ readText: () => secret, statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 }, "/tmp": errno("EIO") }) });
  bad.sample();
  const badSnap = bad.snapshot();
  assert.equal(badSnap.pressure.reason, "Pressure stall information has an unexpected format.");
  assert.equal(badSnap.load.reason, "Load average has an unexpected format.");
  assert.equal(badSnap.space.state, "ok");
  assert.deepEqual(badSnap.space.problems, ["Free space for /tmp could not be read."]);
  assert.ok(!JSON.stringify(badSnap).includes(secret));
});

test("a failed read replaces the previous reading rather than leaving old numbers on screen", t => {
  const proc = procFixture(t);
  const monitor = createHostMonitor({ proc, statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 } }) });
  monitor.sample();
  assert.equal(monitor.snapshot().pressure.state, "ok");
  writeFileSync(join(proc, "pressure/cpu"), "garbage\n");
  monitor.sample();
  const snap = monitor.snapshot();
  assert.equal(snap.pressure.state, "unavailable");
  assert.equal(snap.pressure.cpu, undefined);
  assert.equal(snap.load.state, "ok");
});

test("readings become stale after three intervals and /tmp scans after three scan intervals, exactly", t => {
  let clock = 0;
  const monitor = createHostMonitor({ proc: procFixture(t), now: () => clock, statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 } }),
    scan: async () => ({ entries: [], scanned: 0, unreadable: 0, partial: false, unscannedTopLevel: 0, durationMs: 0 }) });
  monitor.sample();
  clock = STALE_AFTER_MS;
  assert.equal(monitor.snapshot().pressure.stale, false, "exactly three intervals is not yet stale");
  clock = STALE_AFTER_MS + 1;
  const snap = monitor.snapshot();
  assert.equal(snap.pressure.stale, true);
  assert.equal(snap.load.stale, true);
  assert.equal(snap.space.stale, true);
  assert.equal(STALE_AFTER_MS, 3 * MONITOR_INTERVAL_MS);
  assert.equal(TMP_STALE_AFTER_MS, 3 * TMP_SCAN_INTERVAL_MS);
});

test("timers sample at the stated cadence, snapshots read nothing, and the first scan waits two minutes then repeats every ten", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const reads = [], scans = [];
  const monitor = createHostMonitor({ readText: (path) => { reads.push(path); return path.endsWith("loadavg") ? "1 1 1 1/1 1" : psi(["0", "0"]); },
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 } }),
    scan: async () => { scans.push(1); return { entries: [], scanned: 0, unreadable: 0, partial: false, unscannedTopLevel: 0, durationMs: 0 }; } });
  monitor.start();
  t.after(() => monitor.stop());
  assert.equal(reads.length, 4, "pressure x3 and loadavg at start");
  assert.equal(scans.length, 0, "startup does not also pay for a /tmp walk");
  assert.equal(monitor.snapshot().tmpTop.reason, "Not sampled yet.");
  for (let i = 0; i < 100; i++) monitor.snapshot();
  assert.equal(reads.length, 4, "a request never reads /proc");
  t.mock.timers.tick(MONITOR_INTERVAL_MS - 1);
  assert.equal(reads.length, 4);
  t.mock.timers.tick(1);
  assert.equal(reads.length, 8);
  t.mock.timers.tick(TMP_FIRST_SCAN_DELAY_MS - MONITOR_INTERVAL_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scans.length, 1, "first scan after the start-up delay");
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scans.length, 2, "then every ten minutes");
  assert.equal(TMP_FIRST_SCAN_DELAY_MS, 120_000);
});

test("the monitor never shells out", () => {
  const source = readFileSync(new URL("../lib/host-monitor.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /child_process|execFile|spawn|exec\(/);
});

// --- /tmp first-level scan ---
function tree(t) {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "host-tmp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path, bytes) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), Buffer.alloc(bytes, 1)); };
  file("big/a.bin", 3 * 1024 * 1024); file("big/deep/b.bin", 1024 * 1024);
  file("medium/c.bin", 2 * 1024 * 1024);
  file("small/d.bin", 64 * 1024);
  file("top-level-file.bin", 512 * 1024);
  mkdirSync(join(root, "empty"));
  return root;
}

test("scanTopLevel totals allocated bytes per first-level entry and ranks them", async t => {
  const result = await scanTopLevel(tree(t), { top: 3 });
  assert.deepEqual(result.entries.map((e) => e.name), ["big", "medium", "top-level-file.bin"]);
  assert.ok(result.entries[0].bytes >= 4 * 1024 * 1024 && result.entries[0].bytes < 5 * 1024 * 1024, "big ~ 4 MiB allocated");
  assert.ok(result.entries.every((e) => e.scansAgo === 0));
  assert.equal(result.partial, false);
  assert.equal(result.unreadable, 0);
  assert.equal(result.unscannedTopLevel, 0);
  assert.equal(result.topLevelTotal, 5);
  assert.ok(result.scanned >= 9);
});

test("scanTopLevel does not follow symlinks and counts a hard-linked file once", async t => {
  const root = tree(t);
  symlinkSync(join(root, "big"), join(root, "link-to-big"));
  mkdirSync(join(root, "hl"));
  writeFileSync(join(root, "hl/a"), Buffer.alloc(1024 * 1024, 2));
  for (let i = 0; i < 9; i++) linkSync(join(root, "hl/a"), join(root, `hl/link${i}`));
  const sizes = Object.fromEntries((await scanTopLevel(root, { top: 10 })).entries.map((e) => [e.name, e.bytes]));
  assert.ok(sizes["link-to-big"] < 8192, "the link itself, not its 4 MiB target");
  assert.ok(sizes.hl >= 1024 * 1024 && sizes.hl < 1.5 * 1024 * 1024, `ten names for one inode count once, got ${sizes.hl}`);
});

// A fake /r tree. Numbers are file blocks, objects are directories. lstat reports the type, as the real one does.
const fake = (layout, { devs = {}, inos = {}, nlinks = {}, swap = {}, links = [] } = {}) => {
  const calls = { lstat: {} };
  return {
    calls,
    readdir(path) {
      const dir = path === "/r" ? layout : path.split("/").slice(2).reduce((v, part) => v?.[part], layout);
      if (dir instanceof Error) throw dir;
      if (typeof dir !== "object") throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
      calls.readdir = [...(calls.readdir ?? []), path];
      return Object.keys(dir);
    },
    lstat(path) {
      calls.lstat[path] = (calls.lstat[path] ?? 0) + 1;
      const value = path === "/r" ? layout : path.split("/").slice(2).reduce((v, part) => v?.[part], layout);
      if (value instanceof Error) throw value;
      const ino = swap[path] && calls.lstat[path] > 1 ? swap[path] : (inos[path] ?? path);
      return { dev: devs[path] ?? 1, ino, nlink: nlinks[path] ?? 1, blocks: typeof value === "number" ? value : 0, size: 0,
        directory: typeof value === "object" && !links.includes(path), link: links.includes(path) };
    },
  };
};

test("scanTopLevel skips other filesystems, counts unreadable entries and keeps going", async () => {
  const layout = { a: { x: 8 }, mnt: { y: 800 }, denied: new Error("EACCES") };
  const ops = fake(layout, { devs: { "/r/mnt": 2, "/r/mnt/y": 2 } });
  ops.lstat = ((original) => (path) => { if (path === "/r/denied") throw new Error("EACCES"); return original(path); })(ops.lstat);
  const result = await scanTopLevel("/r", { ops, top: 10 });
  const sizes = Object.fromEntries(result.entries.map((e) => [e.name, e.bytes]));
  assert.equal(sizes.a, 4096, "8 blocks of 512 bytes");
  assert.equal(sizes.mnt, 0, "another device is not counted");
  assert.equal(result.unreadable, 1);
});

test("an entry that lstat reports as a symlink is not followed even if the listing said directory; a swapped directory is dropped", async () => {
  const layout = { evil: { secret: 9000 }, real: { ok: 8 }, swapped: { inner: 9000 } };
  const ops = fake(layout, { links: ["/r/evil"], swap: { "/r/swapped": "other-inode" } });
  const result = await scanTopLevel("/r", { ops, top: 10 });
  assert.ok(!ops.calls.readdir.includes("/r/evil"), "no descent into a symlink");
  assert.ok(!(ops.calls.lstat["/r/evil/secret"]));
  const sizes = Object.fromEntries(result.entries.map((e) => [e.name, e.bytes]));
  assert.equal(sizes.evil, 0);
  assert.equal(sizes.real, 4096);
  assert.equal(sizes.swapped, 0, "children of a directory whose inode changed are discarded");
  assert.equal(result.unreadable, 1);
});

test("hard links: one inode seen under several names (and entries) is counted once", async () => {
  const layout = { a: { f1: 8, f2: 8 }, b: { f3: 8 } };
  const ops = fake(layout, { inos: { "/r/a/f1": 7, "/r/a/f2": 7, "/r/b/f3": 7 }, nlinks: { "/r/a/f1": 3, "/r/a/f2": 3, "/r/b/f3": 3 } });
  const result = await scanTopLevel("/r", { ops, top: 10 });
  assert.equal(result.entries.reduce((sum, e) => sum + e.bytes, 0), 4096, "one inode, once");
  assert.equal(result.approximate, false);
});

test("scanTopLevel stops at its entry budget, says so, and reports cut-short entries as lower bounds", async () => {
  const layout = { a: { x: 1, y: 1 }, b: { x: 9 }, c: { x: 9 }, d: { x: 9 } };
  const result = await scanTopLevel("/r", { ops: fake(layout), maxEntries: 3 });
  assert.equal(result.partial, true);
  assert.ok(result.scanned <= 3);
  assert.equal(result.topLevelTotal, 4);
  assert.ok(result.unscannedTopLevel >= 1);
  assert.ok(result.entries.every((e) => e.lowerBound), "each entry that was cut short is a lower bound");
});

test("scanTopLevel stops at its time budget", async () => {
  let clock = 0;
  const ops = fake({ a: { x: 1 }, b: { x: 1 } });
  const lstat = ops.lstat;
  ops.lstat = (path) => { clock += 2000; return lstat(path); };
  const result = await scanTopLevel("/r", { ops, now: () => clock, maxMs: 3000 });
  assert.equal(result.partial, true);
});

test("a known big entry cannot spend more than its share of the budget", async () => {
  const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["f" + i, 9]));
  const layout = { huge: wide, s1: { x: 1 }, s2: { x: 1 } };
  const previous = new Map([["huge", { bytes: 1e9, scan: 1 }]]);
  const result = await scanTopLevel("/r", { ops: fake(layout), previous, generation: 2, maxEntries: 20, top: 1, priorityShare: 0.4 });
  assert.equal(result.partial, true);
  assert.ok(result.scanned <= 20);
  assert.equal(result.unscannedTopLevel, 0, "the small entries were reached despite the huge one");
  assert.deepEqual(result.entries.map((e) => e.name), ["huge"]);
});

test("a /tmp scan result and failure appear in the snapshot with source and time", async t => {
  const clock = 1000;
  const good = createHostMonitor({ proc: procFixture(t), now: () => clock, statfs: fakeStatfs({}),
    scan: async () => ({ entries: [{ name: "big", bytes: 5, scansAgo: 0 }], scanned: 3, unreadable: 0, partial: false, unscannedTopLevel: 0, topLevelTotal: 1, neverMeasured: 0, durationMs: 4, memory: new Map() }) });
  await good.scanTmp();
  assert.deepEqual(good.snapshot().tmpTop.entries, [{ name: "big", bytes: 5, scansAgo: 0 }]);
  assert.equal(good.snapshot().tmpTop.memory, undefined, "the remembered table is not published");
  assert.equal(good.snapshot().tmpTop.source, "scan of /tmp (first-level entries, no shell)");
  const failing = createHostMonitor({ proc: procFixture(t), now: () => clock, statfs: fakeStatfs({}), scan: async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } });
  await failing.scanTmp();
  assert.equal(failing.snapshot().tmpTop.state, "unavailable");
  assert.equal(failing.snapshot().tmpTop.reason, "/tmp is not available on this host.");
});

// --- Regressions through the actual monitor across repeated scans ---
const tenDirs = () => {
  const layout = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ["d" + i, { f1: i === 9 ? 1e9 : 8, f2: i === 9 ? 1e9 : 8 }]));
  return fake(layout);
};

test("repeated budgeted scans through the monitor reach every directory, including a huge unseen one", async t => {
  const ops = tenDirs();
  const measuredPerScan = [];
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: async (root, options) => {
      const result = await scanTopLevel(root, { ...options, ops, maxEntries: 12 });
      measuredPerScan.push([...result.memory].filter(([, v]) => v.scan === options.generation).map(([name]) => name));
      return result;
    } });
  let firstSeen = null;
  for (let scan = 1; scan <= 50; scan++) {
    await monitor.scanTmp();
    if (firstSeen === null && monitor.snapshot().tmpTop.entries.some((e) => e.name === "d9")) firstSeen = scan;
  }
  assert.ok(firstSeen !== null && firstSeen <= 6, `the huge d9 appears within the first rotation, not never (first seen: ${firstSeen})`);
  const final = monitor.snapshot().tmpTop;
  assert.equal(final.entries[0].name, "d9");
  assert.ok(final.partial);
  // No directory goes unmeasured for long: every window of 8 consecutive scans measured all ten.
  for (let start = 0; start + 8 <= measuredPerScan.length; start++) {
    const window = new Set(measuredPerScan.slice(start, start + 8).flat());
    assert.equal(window.size, 10, `scans ${start + 1}-${start + 8} left someone unmeasured: ${[...window]}`);
  }
});

test("churn: the monitor's memory follows the current listing and does not grow with deleted names", async t => {
  let names = 0;
  const sizes = [];
  const churn = { readdir: (p) => p === "/C" ? Array.from({ length: 100 }, () => "t" + names++) : [], lstat: () => ({ dev: 1, ino: 1, nlink: 1, blocks: 8, directory: false, link: false }) };
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/C",
    scan: (root, options) => { sizes.push(options.previous?.size ?? 0); return scanTopLevel(root, { ...options, ops: churn }); } });
  for (let i = 0; i < 20; i++) await monitor.scanTmp();
  assert.deepEqual(sizes, [0, ...Array(19).fill(100)], "only the previous listing's names are remembered");
  assert.ok(monitor.snapshot().tmpTop.entries.every((e) => Number(e.name.slice(1)) >= 1900), "deleted names are not ranked");
});

test("a shrinking listing forgets deleted entries immediately and a carried size shows its age", async () => {
  const live = { a: { x: 100 }, b: { x: 1 } };
  const valueAt = (p) => p.split("/").slice(2).reduce((v, part) => v?.[part], live);
  const ops = { readdir: (p) => Object.keys(valueAt(p) ?? {}),
    lstat: (p) => { const v = valueAt(p); return { dev: 1, ino: p, nlink: 1, blocks: typeof v === "number" ? v : 0, directory: typeof v === "object", link: false }; } };
  const first = await scanTopLevel("/r", { ops: { ...ops, readdir: (p) => (p === "/r" ? Object.keys(live) : ops.readdir(p)), lstat: (p) => (p === "/r" ? { dev: 1, ino: "r", directory: true } : ops.lstat(p)) }, generation: 1 });
  assert.deepEqual(first.entries.map((e) => e.name), ["a", "b"]);
  delete live.a;
  const second = await scanTopLevel("/r", { ops: { ...ops, readdir: (p) => (p === "/r" ? Object.keys(live) : ops.readdir(p)), lstat: (p) => (p === "/r" ? { dev: 1, ino: "r", directory: true } : ops.lstat(p)) },
    previous: first.memory, generation: 3, maxEntries: 0 });
  assert.deepEqual([...second.memory.keys()], ["b"], "deleted a is gone");
  assert.deepEqual(second.entries.map((e) => [e.name, e.scansAgo]), [["b", 2]], "b was last measured two scans ago");
});

// --- The scan runs off the event loop ---
test("the default scan runs on a worker thread against the real filesystem and remembers sizes for the next scan", async t => {
  const root = tree(t);
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: root });
  await monitor.scanTmp();
  const first = monitor.snapshot().tmpTop;
  assert.equal(first.state, "ok");
  assert.deepEqual(first.entries.map((e) => e.name).slice(0, 3), ["big", "medium", "top-level-file.bin"]);
  assert.equal(first.memory, undefined);
  await monitor.scanTmp();
  assert.ok(monitor.snapshot().tmpTop.entries.every((e) => e.scansAgo === 0));
});

test("a worker that never answers is terminated, reported as a timeout, and a new scan is refused until it has exited", async t => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "host-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hang = join(dir, "hang.mjs");
  writeFileSync(hang, "setInterval(() => {}, 1000);\n");
  await assert.rejects(scanInWorker("/x", { maxMs: 30 }, { workerFile: hang, graceMs: 30 }), /timeout/);
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/x",
    scan: (root, options) => scanInWorker(root, { ...options, maxMs: 30 }, { workerFile: hang, graceMs: 30 }) });
  await monitor.scanTmp();
  assert.equal(monitor.snapshot().tmpTop.state, "unavailable");
  assert.match(monitor.snapshot().tmpTop.reason, /scan timed out\.|is still running\./);
  // The hung thread exits after terminate(); then scanning works again.
  // Wait (up to 30 s, not a fixed 2 s: terminate() can take long on a loaded host) until the old thread has exited.
  let settled = false;
  for (let i = 0; i < 1500 && !settled; i++) {
    try { await scanInWorker("/nonexistent-scan-root", { maxMs: 30 }); settled = true; } catch (error) { if (error.message !== "busy") settled = true; else await new Promise((r) => setTimeout(r, 20)); }
  }
  assert.equal(settled, true, "the terminated worker exited and scanning is accepted again");
});

test("the reviewer's starvation fixture (10 dirs, budget 6) shows the huge directory and keeps it on top", async t => {
  const ops = tenDirs();
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: (root, options) => scanTopLevel(root, { ...options, ops, maxEntries: 6 }) });
  let first = null;
  for (let scan = 1; scan <= 50; scan++) {
    await monitor.scanTmp();
    const names = monitor.snapshot().tmpTop.entries.map((e) => e.name);
    if (first === null && names.includes("d9")) first = scan;
  }
  assert.ok(first !== null && first <= 6, `d9 first shown at scan ${first}`);
  const final = monitor.snapshot().tmpTop;
  assert.equal(final.entries[0].name, "d9");
  assert.equal(final.partial, true);
  assert.equal(final.entries[0].lowerBound, true, "a budget smaller than the directory is reported as at least");
});

test("hard-link tracking past its limit is flagged approximate instead of silently overstating", async () => {
  const layout = { a: { f1: 8 }, b: { f2: 8 }, c: { f3: 8 } };
  const ops = fake(layout, { inos: { "/r/a/f1": 1, "/r/b/f2": 2, "/r/c/f3": 3 }, nlinks: { "/r/a/f1": 2, "/r/b/f2": 2, "/r/c/f3": 2 } });
  assert.equal((await scanTopLevel("/r", { ops, hardlinkLimit: 100 })).approximate, false);
  assert.equal((await scanTopLevel("/r", { ops, hardlinkLimit: 1 })).approximate, true);
});

test("the budget applies inside a directory with an endless listing", async () => {
  let clock = 0;
  const ops = {
    lstat: () => ({ dev: 1, ino: 1, nlink: 1, blocks: 8, directory: true, link: false }),
    *readdir(path) { if (path === "/r") { yield "wide"; return; } for (let i = 0; ; i++) { clock += 1; yield "n" + i; } },
  };
  const result = await scanTopLevel("/r", { ops, now: () => clock, maxMs: 3000, maxEntries: 1_000_000 });
  assert.equal(result.partial, true);
  assert.ok(clock < 10_000, "the endless listing was cut off, not read to the end");
});

test("a wide real directory is scanned on the worker while the main thread keeps running", async t => {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "host-wide-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "wide"));
  for (let i = 0; i < 20_000; i++) writeFileSync(join(root, "wide", "f" + i), "x");
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "other/big"), Buffer.alloc(2 * 1024 * 1024, 1));
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: root });
  // Not timing-based, so a loaded host cannot fail it: the reading must say a worker thread (never the main
  // thread, id 0) did the walk, and the main thread must have run timer callbacks while the scan was pending.
  let ticksWhilePending = 0, pending = true;
  const timer = setInterval(() => { if (pending) ticksWhilePending++; }, 5);
  try {
    // An earlier test's worker may still be exiting; the monitor correctly refuses to overlap it, so retry.
    for (let attempt = 0; attempt < 50; attempt++) {
      const scan = monitor.scanTmp();
      await scan;
      if (monitor.snapshot().tmpTop.state === "ok") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    pending = false;
  } finally { clearInterval(timer); }
  const reading = monitor.snapshot().tmpTop;
  assert.equal(reading.state, "ok", JSON.stringify(reading));
  assert.ok(reading.scanned > 0);
  assert.ok(reading.entries.some((e) => e.name === "wide") && reading.entries.some((e) => e.name === "other"), JSON.stringify(reading.entries));
  assert.ok(reading.workerThreadId > 0, `the walk ran on a worker thread (id ${reading.workerThreadId})`);
  assert.ok(ticksWhilePending >= 1, `the main thread ran while the scan was pending (ticks: ${ticksWhilePending})`);
});

// --- Repeated scans with the DEFAULT budgets (150,000 entries, 25% per entry) ---
const bigLayout = (files) => ({
  lstat(p) { const d = p === "/r" || p.split("/").length === 3; return { dev: 1, ino: 0, nlink: 1, blocks: 8, directory: d, link: false }; },
  *readdir(p) { if (p === "/r") { yield* Object.keys(files); return; } for (let i = 0; i < files[p.slice(3)]; i++) yield "f" + i; },
});
const line = (e) => `${e.name}:${(e.bytes / 2 ** 20).toFixed(1)}${e.lowerBound ? "+" : ""}@${e.scansAgo}`;

test("default-budget scans keep three huge directories fresh, follow a shrinking one and never freeze an old value", async t => {
  const files = { A: 100_000, B: 100_000, C: 100_000, small: 10 };
  const ops = bigLayout(files);
  let clock = 0;
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: (root, options) => scanTopLevel(root, { ...options, ops, now: () => (clock += 0.0001) }) });
  const history = [];
  for (let scan = 1; scan <= 6; scan++) {
    if (scan === 3) files.B = 20_000; // B shrinks below one scan's per-entry allowance (37,500 entries)
    await monitor.scanTmp();
    const reading = monitor.snapshot().tmpTop;
    history.push(reading.entries.map(line));
    assert.ok(reading.entries.every((e) => e.scansAgo === 0), `scan ${scan}: every entry measured this scan: ${reading.entries.map(line)}`);
    assert.ok(reading.scanned > 90_000 && reading.scanned <= 150_000, `scan ${scan}: budget used (scanned ${reading.scanned})`);
  }
  const final = Object.fromEntries(monitor.snapshot().tmpTop.entries.map((e) => [e.name, e]));
  assert.equal(final.A.lowerBound, true);
  assert.equal(final.C.lowerBound, true);
  assert.equal(final.A.bytes, final.C.bytes, "equal samples, equal lower bounds");
  assert.equal(final.B.lowerBound, false, "B now fits in one scan, so it is a complete measurement");
  assert.equal(final.B.bytes, 20_001 * 4096, "the shrunken size replaced the old 'at least' value");
  assert.ok(history[0].some((entry) => entry.startsWith("B:") && entry.includes("+")), "before shrinking B was an 'at least'");
});

test("a directory that shrinks but stays larger than one scan's allowance keeps the same honest 'at least', freshly measured", async () => {
  const files = { A: 100_000, small: 3 };
  const ops = bigLayout(files);
  let memory = new Map(), clock = 0;
  const run = async (generation) => {
    const result = await scanTopLevel("/r", { ops, previous: memory, generation, now: () => (clock += 0.0001) });
    memory = result.memory;
    return result.entries.find((e) => e.name === "A");
  };
  const first = await run(1);
  files.A = 60_000;
  const second = await run(2);
  assert.deepEqual([second.lowerBound, second.scansAgo, second.bytes], [true, 0, first.bytes]);
});

test("a walk the global budget cut short never replaces a bigger earlier sample, and the older value keeps its true age", async () => {
  const layout = { Z: 8, X: Object.fromEntries(Array.from({ length: 50 }, (_, i) => ["f" + i, 8])) };
  const previous = new Map([["Z", { bytes: 4096, scan: 0, lowerBound: false, sampled: 1 }], ["X", { bytes: 99_999, scan: 1, lowerBound: true, sampled: 10, cut: "cap" }]]);
  const result = await scanTopLevel("/r", { ops: fake(layout), previous, generation: 2, maxEntries: 3, entryShare: 1 });
  const x = result.memory.get("X");
  assert.deepEqual([x.bytes, x.scan, x.lowerBound, x.sampled], [99_999, 1, true, 10]);
  assert.equal(result.entries.find((e) => e.name === "X").scansAgo, 1, "its last real measurement was one scan ago");
  // A sample that stopped at the entry cap having looked at no fewer entries IS comparable and does replace it.
  const alone = { X: layout.X };
  const fresh = await scanTopLevel("/r", { ops: fake(alone), previous: new Map([["X", { bytes: 99_999, scan: 1, lowerBound: true, sampled: 2, cut: "cap" }]]), generation: 2, maxEntries: 5, entryShare: 1 });
  assert.equal(fresh.memory.get("X").scan, 2);
});

test("uniformly sized directories have no refresh-first set, so none can crowd out the rest", async () => {
  const ops = tenDirs();
  const first = await scanTopLevel("/r", { ops, maxEntries: 12, generation: 1 });
  const second = await scanTopLevel("/r", { ops, previous: new Map([...first.memory].map(([n, v]) => [n, { ...v, bytes: 4096 }])), generation: 2, maxEntries: 12 });
  const measuredNow = [...second.memory].filter(([, v]) => v.scan === 2).map(([n]) => n);
  assert.equal(measuredNow.length, 4, "the whole budget went to the least recently measured, not to a fixed favourite set");
  assert.ok(!measuredNow.every((name) => ["d0", "d1"].includes(name)));
});

// --- Very many first-level names: memory is bounded by the listing cap and the tail is not starved ---
const manyNames = (count) => ({
  lstat(p) { return { dev: 1, ino: p, nlink: 1, blocks: p === "/r" ? 0 : 8, directory: p === "/r", link: false }; },
  *readdir(p) { if (p === "/r") for (let i = 0; i < count; i++) yield "n" + String(i).padStart(7, "0"); },
});

test("150,000 first-level names: every one is reached by rotation, none evicted, and nothing overflows the stack", async () => {
  const ops = manyNames(150_000);
  let memory = new Map();
  const reached = new Set();
  for (let generation = 1; generation <= 6; generation++) {
    const result = await scanTopLevel("/r", { ops, previous: memory, generation, maxEntries: 30_000, now: () => 0 });
    memory = result.memory;
    for (const [name, value] of memory) if (value.scan === generation) reached.add(name);
    assert.equal(memory.size, Math.min(150_000, generation * 30_000), `scan ${generation}: every measured name is still remembered (none evicted to re-enter as never-measured)`);
    assert.equal(result.neverMeasured, 150_000 - memory.size);
    assert.equal(result.topLevelTotal, 150_000);
    assert.equal(result.listingTruncated, false);
  }
  assert.equal(reached.size, 150_000, "after ceil(150k / 30k) + 1 scans the alphabetical tail has been measured as well");
});

test("a directory listing past the cap is cut, said so, and the cap bounds what is remembered", async () => {
  const result = await scanTopLevel("/r", { ops: manyNames(MAX_TOP_LEVEL + 5), maxEntries: 10, now: () => 0 });
  assert.equal(result.listingTruncated, true);
  assert.equal(result.partial, true);
  assert.equal(result.topLevelTotal, MAX_TOP_LEVEL);
  assert.ok(result.memory.size <= MAX_TOP_LEVEL);
});

// --- A complete sample must not outlive a rewritten directory, and kept values must not starve the rest ---
const sizedDirs = (dirs) => ({
  lstat(p) { const parts = p.split("/"); const d = p === "/r" || parts.length === 3; return { dev: 1, ino: 0, nlink: 1, blocks: d ? 8 : dirs[parts[2]].blocks, directory: d, link: false }; },
  *readdir(p) { if (p === "/r") { yield* Object.keys(dirs); return; } for (let i = 0; i < dirs[p.slice(3)].n; i++) yield "f" + i; },
});
const GiB = 2 ** 30, MiB = 2 ** 20;

test("a directory measured complete at 30,000 x 1 MiB and rewritten as 60,000 x 4 KiB no longer reports the old 29 GiB", async t => {
  const dirs = { cache: { n: 30_000, blocks: 2048 }, a: { n: 10, blocks: 8 }, b: { n: 10, blocks: 8 } };
  let clock = 0;
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: (root, options) => scanTopLevel(root, { ...options, ops: sizedDirs(dirs), now: () => (clock += 0.00001) }) });
  await monitor.scanTmp();
  const before = monitor.snapshot().tmpTop.entries.find((e) => e.name === "cache");
  assert.deepEqual([before.lowerBound, before.bytes > 29 * GiB], [false, true], "measured complete at ~29.3 GiB");
  dirs.cache = { n: 60_000, blocks: 8 }; // now ~234 MiB, and larger than one scan reads (37,500 entries)
  for (let scan = 2; scan <= 6; scan++) {
    await monitor.scanTmp();
    const cache = monitor.snapshot().tmpTop.entries.find((e) => e.name === "cache");
    assert.ok(cache.bytes < GiB, `scan ${scan}: ${(cache.bytes / MiB).toFixed(1)} MiB, not the stale 29 GiB`);
    assert.deepEqual([cache.lowerBound, cache.scansAgo], [true, 0], `scan ${scan}: an up-to-date 'at least'`);
  }
});

test("entries whose value was kept do not crowd the rest out of every scan", async t => {
  const dirs = {};
  for (const name of ["big1", "big2", "big3", "big4"]) dirs[name] = { n: 30_000, blocks: 2048 };
  for (let i = 0; i < 40; i++) dirs["s" + i] = { n: 100, blocks: 8 };
  let clock = 0, memory;
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: async (root, options) => { const result = await scanTopLevel(root, { ...options, ops: sizedDirs(dirs), now: () => (clock += 0.00001) }); memory = result.memory; return result; } });
  for (let scan = 1; scan <= 12; scan++) {
    if (scan === 3) for (const name of ["big1", "big2", "big3", "big4"]) dirs[name] = { n: 60_000, blocks: 8 }; // each now exceeds one scan's allowance
    await monitor.scanTmp();
    const idle = Math.max(...[...memory.values()].map((value) => scan - value.attempted));
    assert.ok(idle <= 1, `scan ${scan}: every entry was walked within the last two scans (worst idle ${idle})`);
    const smalls = [...memory].filter(([name]) => name.startsWith("s")).map(([, value]) => value.bytes);
    assert.ok(smalls.every((bytes) => bytes === 101 * 4096), "the small directories are measured completely each time they are reached");
  }
});

test("the comparable-sample rule: a no-smaller entry-cap walk replaces a complete one that found more bytes; a budget-cut one is kept, aged", async () => {
  const layout = { X: Object.fromEntries(Array.from({ length: 50 }, (_, i) => ["f" + i, 1])) };
  const complete = { bytes: 10_000_000, scan: 3, attempted: 3, lowerBound: false, sampled: 20 };
  // Allowance of 30 entries (the cap) >= the 20 the complete sample looked at, but it finds far fewer bytes: the directory changed.
  const changed = await scanTopLevel("/r", { ops: fake(layout), previous: new Map([["X", complete]]), generation: 5, maxEntries: 120, entryShare: 0.25 });
  assert.deepEqual([changed.memory.get("X").lowerBound, changed.memory.get("X").scan, changed.memory.get("X").cut, changed.memory.get("X").bytes < 10_000_000], [true, 5, "cap", true]);
  // Only 10 entries of budget left when X is reached (fewer than the 20 behind the old sample): not comparable, kept, aged.
  const withZ = { Z: 8, ...layout };
  const cut = await scanTopLevel("/r", { ops: fake(withZ), previous: new Map([["X", complete], ["Z", { bytes: 4096, scan: 0, attempted: 0, lowerBound: false, sampled: 1 }]]),
    generation: 5, maxEntries: 11, entryShare: 1 });
  const kept = cut.memory.get("X");
  assert.deepEqual([kept.bytes, kept.scan, kept.sampled, kept.attempted], [10_000_000, 3, 20, 5], "the value and its age stay; only the attempt is recorded");
  assert.equal(cut.entries.find((e) => e.name === "X").scansAgo, 2);
});

// A fake clock where each lstat costs `perOp` ms, so the per-entry TIME share (25% of maxMs), not the entry cap, ends the walk.
const timedScan = (files, clockBox, previous, generation) => scanTopLevel("/r", {
  previous, generation, maxMs: 1000, maxEntries: 1_000_000, sliceMs: 1e12, now: () => clockBox.t,
  ops: { lstat(p) { clockBox.t += clockBox.perOp; return { dev: 1, ino: 0, nlink: 1, blocks: 8, directory: p === "/r" || p.split("/").length === 3, link: false }; },
    *readdir(p) { if (p === "/r") { yield "big"; return; } for (let i = 0; i < files; i++) yield "f" + i; } },
});

test("time-cut samples are not comparable by entry count: a higher-latency sample is kept for RETAIN_SCANS scans, then replaces it", async () => {
  const box = { t: 0, perOp: 0.5 };
  let memory = new Map();
  const first = await timedScan(100_000, box, memory, 1);
  memory = first.memory;
  const fast = memory.get("big");
  assert.equal(fast.cut, "time", "the per-entry time share, not the entry cap, ended the walk");
  assert.ok(fast.sampled > 400 && fast.sampled <= 500, `about 250 ms / 0.5 ms entries (${fast.sampled})`);
  box.perOp = 2; // the disk gets four times slower: the same time share now reads a quarter of the entries
  const seen = [];
  for (let generation = 2; generation <= 6; generation++) {
    const result = await timedScan(100_000, box, memory, generation);
    memory = result.memory;
    const value = memory.get("big");
    seen.push([generation, value.scan, result.entries[0].scansAgo, value.attempted === generation]);
  }
  assert.deepEqual(seen.map(([, , age]) => age), [1, 2, 0, 0, 0],
    `kept at ages 1 and 2 (< RETAIN_SCANS=${RETAIN_SCANS}), replaced at age 3, then refreshed every scan: ${JSON.stringify(seen)}`);
  assert.ok(seen.every(([, , , attempted]) => attempted), "the attempt is recorded every scan even when the value is kept");
  assert.ok(memory.get("big").sampled < fast.sampled, "the new value comes from the slower, smaller sample");
});

test("rotation follows when an entry was last walked, not when its value last changed", async () => {
  const layout = { X: 8, Y: 8 };
  const previous = new Map([
    ["X", { bytes: 4096, scan: 1, attempted: 5, lowerBound: false, sampled: 1 }], // value is old, but it was walked last scan
    ["Y", { bytes: 4096, scan: 3, attempted: 3, lowerBound: false, sampled: 1 }], // value is newer, walked longer ago
  ]);
  const result = await scanTopLevel("/r", { ops: fake(layout), previous, generation: 6, maxEntries: 2, entryShare: 1 });
  assert.equal(result.memory.get("Y").scan, 6, "the entry walked least recently goes first");
  assert.equal(result.memory.get("X").scan, 6, "then the other, both fit the budget of two");
  const tight = await scanTopLevel("/r", { ops: fake(layout), previous, generation: 6, maxEntries: 1, entryShare: 1 });
  assert.deepEqual([tight.memory.get("Y").scan, tight.memory.get("X").scan], [6, 1], "with room for one, the less recently walked Y is measured");
});

test("time-bound scans rotate through every entry, retained big values included, as latency rises", async t => {
  const files = {};
  for (let i = 0; i < 6; i++) files["big" + i] = 100_000;
  for (let i = 0; i < 40; i++) files["mid" + String(i).padStart(2, "0")] = 300;
  const box = { t: 0, perOp: 0.1 };
  let memory;
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: async (root, options) => {
      const result = await scanTopLevel(root, { ...options, maxMs: 1000, maxEntries: 1_000_000, sliceMs: 1e12, now: () => box.t,
        ops: { lstat(p) { box.t += box.perOp; return { dev: 1, ino: 0, nlink: 1, blocks: 8, directory: p === "/r" || p.split("/").length === 3, link: false }; },
          *readdir(p) { if (p === "/r") { yield* Object.keys(files); return; } for (let i = 0; i < files[p.slice(3)]; i++) yield "f" + i; } } });
      memory = result.memory;
      return result;
    } });
  for (let scan = 1; scan <= 40; scan++) {
    box.perOp = scan < 8 ? 0.1 : 0.5; // the disk slows down after a few scans; the time share now binds on the big ones
    await monitor.scanTmp();
    if (scan < 12) continue;
    const idle = Math.max(...[...memory.values()].map((value) => scan - value.attempted));
    assert.ok(idle <= 9, `scan ${scan}: every entry walked within the last ${idle + 1} scans`);
    assert.ok([...memory.values()].filter((value) => value.cut === "time").length >= 1, "the time share is what binds");
  }
  assert.equal(memory.size, 46, "every entry has been measured");
});

// An unreadable part makes the entry a lower bound; it is a failure, not a comparable cap.
const lockedOps = (box) => ({
  lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r" || p.split("/").length === 3, link: false }),
  *readdir(p) {
    if (p === "/r") { yield "locked"; return; }
    if (box.denied) throw errno("EACCES");
    for (let i = 0; i < 12_800; i++) yield "f" + i; // 12,800 children x 4 KiB, about 50 MiB, plus the directory
  },
});

test("an EACCES directory is an incomplete lower bound, flagged unreadable, not an exact 4 KiB", async () => {
  const result = await scanTopLevel("/r", { ops: lockedOps({ denied: true }) });
  assert.deepEqual(result.entries[0], { name: "locked", bytes: 4096, scansAgo: 0, lowerBound: true, unreadable: 1 });
  assert.equal(result.partial, true);
  assert.equal(result.unreadable, 1);
  assert.equal(result.memory.get("locked").lowerBound, true);
  assert.equal(result.memory.get("locked").cut, "unreadable");
});

test("a vanished entry is not an unreadable failure", async () => {
  const ops = lockedOps({ denied: false });
  ops.readdir = function* (p) { if (p === "/r") { yield "locked"; return; } throw errno("ENOENT"); };
  const result = await scanTopLevel("/r", { ops });
  assert.equal(result.unreadable, 0);
  assert.equal(result.entries[0].lowerBound, false);
});

test("a newly unreadable directory does not replace a larger earlier measurement until it is too old", async t => {
  const box = { denied: false };
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: (root, options) => scanTopLevel(root, { ...options, ops: lockedOps(box) }) });
  await monitor.scanTmp();
  const big = monitor.snapshot().tmpTop.entries[0];
  assert.equal(big.lowerBound, false);
  assert.ok(big.bytes > 40 * 2 ** 20);
  box.denied = true;
  for (const ago of [1, 2]) {
    await monitor.scanTmp();
    const kept = monitor.snapshot().tmpTop.entries[0];
    assert.equal(kept.bytes, big.bytes, `kept at age ${ago}`);
    assert.equal(kept.scansAgo, ago);
    assert.equal(monitor.snapshot().tmpTop.partial, true);
  }
  await monitor.scanTmp();
  const replaced = monitor.snapshot().tmpTop.entries[0];
  assert.equal(replaced.bytes, 4096);
  assert.equal(replaced.lowerBound, true);
  assert.equal(replaced.unreadable, 1);
  assert.equal(replaced.scansAgo, 0);
});

test("a real chmod 000 directory is reported as an unreadable lower bound", async t => {
  if (process.getuid?.() === 0) return t.skip("root ignores permissions");
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hm-eacces-"));
  mkdirSync(join(root, "locked"));
  writeFileSync(join(root, "locked", "f"), "x".repeat(10_000));
  chmodSync(join(root, "locked"), 0o000);
  t.after(() => { chmodSync(join(root, "locked"), 0o755); rmSync(root, { recursive: true, force: true }); });
  const result = await scanTopLevel(root);
  const entry = result.entries.find((e) => e.name === "locked");
  assert.equal(entry.lowerBound, true);
  assert.equal(entry.unreadable, 1);
  assert.equal(result.unreadable, 1);
  assert.equal(result.partial, true);
});

test("a capped walk that also hit an unreadable part is not comparable with an earlier complete sample", async () => {
  const ops = {
    lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r" || p.split("/").length <= 4, link: false }),
    *readdir(p) {
      if (p === "/r") { yield "d"; return; }
      if (p === "/r/d") { yield "locked"; for (let i = 0; i < 100; i++) yield "f" + i; return; }
      throw errno("EACCES");
    },
  };
  const previous = new Map([["d", { bytes: 50 * 2 ** 20, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null }]]);
  const result = await scanTopLevel("/r", { ops, previous, generation: 2, maxEntries: 40 });
  assert.equal(result.memory.get("d").cut === "cap" && result.memory.get("d").scan === 2, false, "the older, larger sample is kept");
  assert.equal(result.entries[0].bytes, 50 * 2 ** 20);
  assert.equal(result.entries[0].scansAgo, 1);
});

// Pending traversal is bounded by the remaining allowance, not by the size of the listing.
const wideOps = (counts) => ({
  names: 0,
  lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r" || p.split("/").length <= 3, link: false }),
  *readdir(p) {
    if (p === "/r") { yield "d"; return; }
    for (let i = 0; i < counts; i++) { this.names++; yield "f" + i; }
  },
});

test("a 10,000-name nested listing under maxEntries=4 holds only the allowance and reports the cap", async () => {
  const ops = wideOps(10_000);
  const result = await scanTopLevel("/r", { ops, maxEntries: 4, entryShare: 1 });
  assert.ok(ops.names <= 5, `read ${ops.names} names, not 10,000`);
  assert.equal(result.scanned, 4);
  assert.equal(result.partial, true);
  assert.equal(result.memory.get("d").cut, "cap");
  assert.equal(result.memory.get("d").lowerBound, true);
  assert.equal(result.entries[0].lowerBound, true);
});

test("an exact-fit listing is complete, and the global budget is named when it binds", async () => {
  const fit = await scanTopLevel("/r", { ops: wideOps(3), maxEntries: 4, entryShare: 1 });
  assert.equal(fit.memory.get("d").lowerBound, false, "1 directory + 3 names = 4 entries, nothing dropped");
  const tight = await scanTopLevel("/r", { ops: wideOps(50), maxEntries: 4, entryShare: 10 });
  assert.equal(tight.memory.get("d").cut, "budget");
});

test("a bounded listing still gets the post-list validation: a swapped directory is dropped as unreadable", async () => {
  const ops = wideOps(10);
  let n = 0;
  const lstat = ops.lstat;
  ops.lstat = (p) => ({ ...lstat(p), ino: p === "/r/d" && ++n > 1 ? "other" : p });
  const result = await scanTopLevel("/r", { ops, maxEntries: 100, entryShare: 1 });
  assert.equal(result.entries[0].unreadable, 1);
  assert.equal(result.entries[0].lowerBound, true);
});

// Root discovery is inside the time budget.
const slowRoot = (box, count, perName = 1) => ({
  lstat: () => ({ dev: 1, ino: 1, nlink: 1, blocks: 8, directory: true, link: false }),
  *readdir(p) { if (p === "/r") { for (let i = 0; i < count; i++) { box.t += perName; box.listed++; yield "n" + i; } return; } },
});

test("a slow root listing stops at its time share and is reported as truncated", async () => {
  const box = { t: 0, listed: 0 };
  const result = await scanTopLevel("/r", { ops: slowRoot(box, 10_000), now: () => box.t, maxMs: 8, sliceMs: 1e12 });
  assert.ok(box.listed <= 4, `listed ${box.listed} names, not 10,000`);
  assert.equal(result.listingTruncated, true);
  assert.equal(result.listingCut, "time");
  assert.equal(result.partial, true);
  assert.ok(result.durationMs <= 8 + 10, `duration ${result.durationMs} ms stays near the budget`);
});

// A scan that FINISHES a windowed listing (resumed from position 5, iterator exhausted after one more name).
const completingScan = (previous, cycleId, generation) => {
  const session = { root: "/r", iter: ["tail"][Symbol.iterator](), pos: 5, pending: [] };
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }), readdir: () => [] };
  return scanTopLevel("/r", { ops, session, previous, generation, cycleId });
};

test("a listing cut by time keeps what it did not reach through intermediate windows and drops it only when the second absent cycle completes", async () => {
  const box = { t: 0, listed: 0 };
  const names = Array.from({ length: 6 }, (_, i) => "n" + i);
  const previous = new Map(names.map((n, i) => [n, { bytes: 1000 * (i + 1), scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 }]));
  const window = (cycleId, generation) => scanTopLevel("/r", { ops: slowRoot(box, 10_000), now: () => box.t, maxMs: 8, sliceMs: 1e12, previous, generation, cycleId });
  assert.equal((await window(1, 50)).memory.has("n5"), true, "kept in the cycle that saw it, however many scans ago");
  assert.equal((await window(2, 60)).memory.has("n5"), true, "kept through the first absent cycle");
  const during = await window(3, 90);
  assert.equal(during.memory.has("n5"), true, "kept through the intermediate windows of the second absent cycle");
  assert.equal(during.entries.find((e) => e.name === "n5").scansAgo, 89, "with its true age");
  assert.equal((await completingScan(previous, 2, 91)).memory.has("n5"), true, "kept when the scan completes the FIRST absent cycle");
  assert.equal((await completingScan(previous, 3, 92)).memory.has("n5"), false, "forgotten when the scan completes the second absent cycle");
});

test("an untruncated listing still drops names that are gone", async () => {
  const box = { t: 0, listed: 0 };
  const previous = new Map([["gone", { bytes: 9, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null }]]);
  const result = await scanTopLevel("/r", { ops: slowRoot(box, 2, 0), now: () => box.t, previous, generation: 2 });
  assert.equal(result.listingTruncated, false);
  assert.equal(result.memory.has("gone"), false);
});

test("the worker answers a scan of a slow-listing root within its watchdog", async t => {
  const box = { t: 0, listed: 0 };
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: (root, options) => scanTopLevel(root, { ...options, ops: slowRoot(box, 10_000), now: () => box.t, maxMs: 8, sliceMs: 1e12 }) });
  await monitor.scanTmp();
  const top = monitor.snapshot().tmpTop;
  assert.equal(top.state, "ok");
  assert.equal(top.listingTruncated, true);
});

// Windowed root discovery: a listing too slow for one scan is covered across scans.
const stableTail = (box, count, perName) => ({
  lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: p === "/r/n" + (count - 1) ? 16 * 2 ** 20 : 8, directory: p === "/r", link: false }),
  *readdir(p) { if (p === "/r") for (let i = 0; i < count; i++) { box.t += perName; yield "n" + i; } },
});

test("a stable-order tail the first listing never reaches is discovered, measured and ranked first within a few scans", async t => {
  const box = { t: 0 };
  const ops = stableTail(box, 12_000, 0.2); // 12,000 names at 0.2 ms each: more than one listing share (2 s of 8 s) can read
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: (root, options) => scanTopLevel(root, { ...options, ops, now: () => box.t, sliceMs: 1e12 }) });
  const seen = [];
  for (let scan = 1; scan <= 8; scan++) {
    await monitor.scanTmp();
    const top = monitor.snapshot().tmpTop;
    seen.push({ cut: top.listingCut, first: top.entries[0].name });
    assert.equal(top.state, "ok");
    assert.equal(top.partial, true, `scan ${scan}: reported partial while discovery is windowed`);
  }
  assert.equal(seen[0].cut, "time");
  assert.ok(seen.slice(1, 3).some((s) => s.first === "n11999"), `the 8 GiB tail entry shows by scan 3: ${JSON.stringify(seen)}`);
  assert.equal(seen[7].first, "n11999", "and stays on top across later windows (carried, not forgotten)");
});

test("windowed discovery covers a listing in order, wraps, and counts skipping as bounded work", async () => {
  const box = { t: 0 };
  const ops = stableTail(box, 100, 1);
  const opts = { ops, now: () => box.t, maxMs: 240, sliceMs: 1e12 }; // 60 ms of discovery, up to 120 ms of skipping
  let state = { listingCursor: 0, cycleScans: 1 }, previous = new Map(), covered = new Set(), wrapped = 0, last = 0;
  for (let scan = 1; scan <= 30 && !wrapped; scan++) {
    const r = await scanTopLevel("/r", { ...opts, ...state, previous, generation: scan, top: 200 });
    assert.ok(r.listingCursor === 0 || r.listingCursor > last, `scan ${scan}: the cursor advances (${last} -> ${r.listingCursor})`);
    last = r.listingCursor;
    for (const [name, value] of r.memory) if (value.scan === scan) covered.add(name);
    previous = r.memory; state = { listingCursor: r.listingCursor, cycleScans: r.cycleScans };
    if (r.listingCursor === 0) wrapped = scan;
  }
  assert.ok(wrapped > 1, "it wraps to the front after covering the end");
  assert.equal(covered.size, 100, "every name was measured at least once within one cycle");
  const stuck = await scanTopLevel("/r", { ...opts, maxMs: 40, listingCursor: 90 });
  assert.equal(stuck.listingCursor, 0, "a window it cannot reach restarts from the front instead of repeating");
});

test("names deleted while windowed are forgotten when the second absent cycle completes, not by scan count", async () => {
  const box = { t: 0 };
  const previous = new Map([["gone", { bytes: 9, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 }]]);
  const opts = { ops: stableTail(box, 100, 1), now: () => box.t, maxMs: 40, sliceMs: 1e12, previous };
  assert.equal((await scanTopLevel("/r", { ...opts, generation: 500, cycleId: 3 })).memory.has("gone"), true, "still there during the second absent cycle, however many scans");
  assert.equal((await completingScan(previous, 3, 501)).memory.has("gone"), false, "gone once that cycle completes");
});



// Resumable discovery: a session keeps the directory handle, so progress never depends on re-skipping.
test("with a session, 100 names at 1 ms each under an 8 ms budget are all measured: the listing resumes, it does not repeat", async t => {
  const box = { t: 0 };
  const session = {};
  const covered = new Set(), cursors = [];
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: async (root, options) => {
      const result = await scanTopLevel(root, { ...options, session, ops: stableTail(box, 100, 1), now: () => box.t, sliceMs: 1e12, maxMs: 8 });
      cursors.push(result.listingCursor);
      for (const [name, value] of result.memory) if (value.scan === options.generation) covered.add(name);
      return result;
    } });
  let wrapped = 0;
  for (let scan = 1; scan <= 60 && !wrapped; scan++) {
    await monitor.scanTmp();
    assert.equal(monitor.snapshot().tmpTop.state, "ok");
    if (cursors.at(-1) === 0) wrapped = scan;
  }
  assert.ok(wrapped > 3, `a cycle needs several windows (wrapped at ${wrapped})`);
  assert.deepEqual(cursors.slice(0, wrapped - 1), [...cursors.slice(0, wrapped - 1)].sort((a, b) => a - b), "the cursor only moves forward until it wraps");
  assert.equal(new Set(cursors.slice(0, wrapped - 1)).size, wrapped - 1, "no cursor value repeats (the old 3 -> 6 -> 0 loop)");
  assert.equal(covered.size, 100, "every name measured within one cycle");
  assert.equal(monitor.snapshot().tmpTop.partial, true);
});

test("the persistent worker resumes the root listing across scans on the real filesystem", async t => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hm-resume-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 12; i++) writeFileSync(join(root, "f" + String(i).padStart(2, "0")), "x");
  let previous = new Map(), state = {}, threads = new Set(), cursors = [];
  const covered = new Set();
  for (let generation = 1; generation <= 40; generation++) {
    const result = await scanInWorker(root, { generation, includeMemory: true, listingShare: -1, maxMs: 8000, ...state }); // a window of exactly one name
    threads.add(result.workerThreadId);
    cursors.push(result.listingCursor);
    for (const [name, value] of result.memory) if (value.scan === generation) covered.add(name);
    previous = result.memory; state = { listingCursor: result.listingCursor, cycleScans: result.cycleScans };
    if (result.listingCursor === 0) break;
  }
  assert.equal(threads.size, 1, "one worker thread kept its directory handle between scans");
  assert.deepEqual(cursors.slice(0, 5), [1, 2, 3, 4, 5]);
  assert.equal(covered.size, 12, "all 12 files measured across the windows");
  assert.equal(cursors.at(-1), 0, "and the listing wrapped");
});

test("scanning 205,000 names with remembered values does no locale-aware comparison and keeps setup inside the budget", async () => {
  const N = 205_000;
  const names = Array.from({ length: N }, (_, i) => "n" + String(i).padStart(7, "0"));
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }), *readdir(p) { if (p === "/r") yield* names; } };
  const previous = new Map(names.map((name, i) => [name, { bytes: 4096 * (1 + (i % 7)), scan: 1, attempted: 1 + (i % 3), lowerBound: false, sampled: 1, cut: null }]));
  const original = String.prototype.localeCompare;
  let compares = 0;
  String.prototype.localeCompare = function (...args) { compares++; return original.apply(this, args); };
  let result, cpu;
  try {
    const c0 = process.cpuUsage();
    result = await scanTopLevel("/r", { ops, previous, generation: 5, maxEntries: 1000 });
    const c1 = process.cpuUsage(c0);
    cpu = (c1.user + c1.system) / 1000;
  }
  finally { String.prototype.localeCompare = original; }
  assert.equal(compares, 0, "the rest ordering uses attempt buckets, not a locale comparator over the whole listing");
  assert.ok(result.scanned > 0, "setup left time to measure");
  // The 8 s budget is a soft target (README) and wall time on a loaded host is not a property of the code, so it is
  // not asserted here: the scan's own CPU cost is. The watchdog (abandon after 8 s + 5 s) is tested separately.
  assert.ok(cpu < 8000, `205,000 names cost ${cpu} ms of CPU, inside the 8 s target`);
  assert.equal(result.entries.length, 5);
});

// Regression for the cross-wrap starvation: maxEntries=1 measures one name per scan out of a larger window.
test("through the actual monitor, 100 stable files at 1 ms/name with maxEntries=1 are all measured within bounded generations, wrap after wrap", async t => {
  const box = { t: 0 };
  const session = {};
  const measuredAt = new Map();
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: async (root, options) => {
      const result = await scanTopLevel(root, { ...options, session, ops: stableTail(box, 100, 1), now: () => box.t, sliceMs: 1e12, maxMs: 8, maxEntries: 1 });
      for (const [name, value] of result.memory) if (value.scan === options.generation) measuredAt.set(name, [...(measuredAt.get(name) ?? []), options.generation]);
      return result;
    } });
  for (let generation = 1; generation <= 340; generation++) await monitor.scanTmp();
  assert.equal(measuredAt.size, 100, `distinct measured names after 340 generations: ${measuredAt.size}`);
  const gaps = [...measuredAt.values()].flatMap((gens) => gens.slice(1).map((g, i) => g - gens[i]));
  assert.ok(Math.max(...gaps) <= 250, `every name is re-measured within bounded generations (max gap ${Math.max(...gaps)})`);
  assert.ok([...measuredAt.values()].every((gens) => gens.length >= 2), "every name measured on more than one wrap");
});

test("many consecutive scanInWorker calls add no per-scan listeners to the reused worker", async t => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hm-listen-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "a"), "x");
  const warnings = [];
  const onWarning = (w) => warnings.push(w.name);
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));
  let previous = new Map();
  for (let generation = 1; generation <= 25; generation++) await scanInWorker(root, { generation });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(warnings.filter((name) => name === "MaxListenersExceededWarning"), []);
});

// Cross-wrap retention and ranking: a measured leader that is still present survives the wrap.
test("through the monitor, a big measured leader stays ranked first and in memory across many wraps", async t => {
  const box = { t: 0 };
  const session = {};
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: p === "/r/n50" ? 10_000 : 1, directory: p === "/r", link: false }),
    *readdir(p) { if (p === "/r") for (let i = 0; i < 100; i++) { box.t += 1; yield "n" + i; } } };
  let size = 0;
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: async (root, options) => {
      const result = await scanTopLevel(root, { ...options, session, ops, now: () => box.t, sliceMs: 1e12, maxMs: 8, maxEntries: 1 });
      size = result.memory.size;
      return result;
    } });
  let found = 0, lastLeaderLoss = 0;
  for (let generation = 1; generation <= 520; generation++) {
    await monitor.scanTmp();
    const leader = monitor.snapshot().tmpTop.entries[0];
    if (leader.name === "n50") found ||= generation;
    else if (found) lastLeaderLoss = generation;
  }
  assert.ok(found > 0 && found <= 120, `the leader is found within about a cycle (generation ${found})`);
  assert.equal(lastLeaderLoss, 0, `once measured, n50 never stops leading (lost at generation ${lastLeaderLoss})`);
  assert.ok(size >= 90, `memory keeps nearly every present measured name after wraps (${size})`);
});

test("through the monitor with the real worker, memory stays in the worker: no previous Map is cloned per scan", async t => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hm-own-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 6; i++) writeFileSync(join(root, "f" + i), "x".repeat(1000 * (i + 1)));
  const { Worker } = await import("node:worker_threads");
  const posted = [], original = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) { posted.push(message); return original.call(this, message, ...rest); };
  t.after(() => { Worker.prototype.postMessage = original; });
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: root,
    scan: (dir, options) => scanInWorker(dir, { ...options, maxEntries: 2, listingShare: -1 }) });
  for (let i = 0; i < 8; i++) await monitor.scanTmp();
  assert.equal(posted.length, 8);
  assert.ok(posted.every((message) => message.options.previous === undefined), "no remembered entries are posted");
  const top = monitor.snapshot().tmpTop;
  assert.equal(top.state, "ok");
  assert.ok(top.entries.length >= 4, `the worker remembered measurements across scans (${top.entries.length} entries)`);
});

test("80,000 names at 0.2 ms with default budgets: a big entry in the middle window is shown in every scan after it is found, across wraps", async t => {
  const box = { t: 0 };
  const session = {};
  const N = 80_000, BIG = "n" + String(35_000).padStart(6, "0"); // the fourth of eight windows
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: p === "/r/" + BIG ? 20_000 : 1, directory: p === "/r", link: false }),
    *readdir(p) { if (p === "/r") for (let i = 0; i < N; i++) { box.t += 0.2; yield "n" + String(i).padStart(6, "0"); } } };
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r", now: () => box.t,
    scan: (root, options) => scanTopLevel(root, { ...options, session, ops, now: () => box.t, sliceMs: 1e12 }) });
  let found = 0, lost = [], cuts = new Set();
  for (let generation = 1; generation <= 40; generation++) {
    await monitor.scanTmp();
    const top = monitor.snapshot().tmpTop;
    cuts.add(top.listingCut);
    if (top.entries[0].name === BIG) found ||= generation; else if (found) lost.push(generation);
  }
  assert.ok(found > 0 && found <= 8, `found within one cycle of eight windows (generation ${found})`);
  assert.deepEqual(lost, [], "never absent after being found, through at least four wraps");
  assert.ok(cuts.has("time"), "windowed scans are reported as truncated listings");
});

// Fast root listing + expensive entries: the carried queue must stay a set and coverage must stay steady.
const dirsOps = (dirs, files) => ({
  lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r" || p.split("/").length === 3, link: false }),
  *readdir(p) { if (p === "/r") { for (let i = 0; i < dirs; i++) yield "d" + String(i).padStart(4, "0"); return; } for (let i = 0; i < files; i++) yield "f" + i; },
});

test("through the actual monitor, 2000 expensive directories under a fast listing: the carry stays deduplicated and bounded, coverage is steady", async t => {
  const session = {};
  const measuredPerScan = [], seen = new Set(), carries = [];
  const monitor = createHostMonitor({ proc: procFixture(t), statfs: fakeStatfs({}), tmpRoot: "/r",
    scan: async (root, options) => {
      const result = await scanTopLevel(root, { ...options, session, ops: dirsOps(2000, 200), maxEntries: 9000, sliceMs: 1e12 });
      let n = 0;
      for (const [name, value] of result.memory) if (value.scan === options.generation) { n++; seen.add(name); }
      measuredPerScan.push(n); carries.push(result.carriedUnmeasured);
      assert.equal(new Set(session.pending).size, session.pending.length, "no name is queued twice");
      return result;
    } });
  for (let generation = 1; generation <= 90; generation++) await monitor.scanTmp();
  assert.ok(Math.max(...carries) <= 2000, `the carry never exceeds the number of distinct names (${Math.max(...carries)})`);
  assert.ok(measuredPerScan.slice(1).every((n) => n >= 20), `steady distinct measurement every scan (min ${Math.min(...measuredPerScan.slice(1))})`);
  assert.equal(seen.size, 2000, "every directory measured");
});

test("the real worker, 120 expensive directories under a fast listing: distinct coverage stays steady and the carry is bounded", async t => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hm-fast-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let d = 0; d < 120; d++) { mkdirSync(join(root, "d" + String(d).padStart(3, "0"))); for (let f = 0; f < 40; f++) writeFileSync(join(root, "d" + String(d).padStart(3, "0"), "f" + f), "x"); }
  const seen = new Set(), perScan = [], carries = [];
  for (let generation = 1; generation <= 40; generation++) {
    const result = await scanInWorker(root, { generation, includeMemory: true, maxEntries: 400 }); // about nine directories per scan
    let n = 0;
    for (const [name, value] of result.memory) if (value.scan === generation) { n++; seen.add(name); }
    perScan.push(n); carries.push(result.carriedUnmeasured);
  }
  assert.ok(Math.max(...carries) <= 120, `carry bounded by distinct names (${Math.max(...carries)})`);
  assert.ok(perScan.every((n) => n >= 4), `steady distinct walks every scan (${perScan.join(",")})`);
  assert.equal(seen.size, 120, "all 120 directories measured");
});

test("a carried name deleted before it is measured is forgotten, not remembered as 0 bytes", async () => {
  const session = { pending: ["gone1", "alive"], iter: null };
  const ops = { lstat: (p) => { if (p === "/r/gone1") throw errno("ENOENT"); return { dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }; }, *readdir(p) { if (p === "/r") yield "alive"; } };
  const result = await scanTopLevel("/r", { ops, session, previous: new Map(), maxEntries: 100 });
  assert.deepEqual(result.entries.map((e) => e.name), ["alive"]);
  assert.equal(result.memory.has("gone1"), false);
});

test("switching the real worker to another root discards the first root's whole session, carry included", async t => {
  const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hm-switch-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const a = join(tmp, "A"), b = join(tmp, "B");
  mkdirSync(a); mkdirSync(b);
  for (let d = 0; d < 6; d++) { mkdirSync(join(a, "d" + d)); for (let f = 0; f < 2; f++) writeFileSync(join(a, "d" + d, "f" + f), "x"); }
  const first = await scanInWorker(a, { generation: 1, maxEntries: 6 });
  assert.ok(first.carriedUnmeasured > 0, `the first root leaves a carry (${first.carriedUnmeasured})`);
  const empty = await scanInWorker(b, { generation: 2, maxEntries: 6 });
  assert.equal(empty.topLevelTotal, 0, "the empty root sees none of A's names");
  assert.equal(empty.scanned, 0);
  assert.equal(empty.neverMeasured, 0);
  assert.equal(empty.carriedUnmeasured, 0);
  const again = await scanInWorker(a, { generation: 3, maxEntries: 6 });
  assert.ok(again.topLevelTotal === 6 && again.scanned > 0, "going back to A starts it afresh");
});

test("scanTopLevel with a session used for another root drops the carry", async () => {
  const session = { root: "/other", iter: null, pos: 3, pending: ["x", "y"] };
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }), *readdir(p) { if (p === "/r") yield "only"; } };
  const result = await scanTopLevel("/r", { ops, session, previous: new Map() });
  assert.deepEqual(result.entries.map((e) => e.name), ["only"]);
  assert.equal(result.topLevelTotal, 1);
});

test("a root listing that only repeats the carried names cannot consume the whole scan", async () => {
  const box = { t: 0 };
  const names = Array.from({ length: 100 }, (_, i) => "d" + String(i).padStart(3, "0"));
  const session = { root: "/r", iter: null, pos: 0, pending: [...names] };
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }),
    *readdir(p) { if (p === "/r") for (const n of names) { box.t += 1; yield n; } } };
  const result = await scanTopLevel("/r", { ops, session, previous: new Map(), now: () => box.t, maxMs: 8, maxEntries: 150, sliceMs: 1e12 });
  assert.ok(result.scanned > 0, `the carried names were measured (scanned ${result.scanned})`);
  assert.ok(result.durationMs < 20, `the repeating listing stopped at its time share (${result.durationMs} ms, not 100)`);
  assert.equal(result.listingCut, "time");
  assert.ok(session.pos >= 1 && session.pos < 100, "the cursor stays where it stopped, so the next scan resumes");
});

// Churn and latency must not expire a leader before its window returns (the reviewer's shift/latency scenarios).
async function leaderRun({ insert = 0, cost = 2.5, atCost = 2.5 }) {
  const clock = { t: 0 };
  let order = Array.from({ length: 100 }, (_, i) => "n" + String(i).padStart(3, "0")), perName = 2.5;
  const leader = "n020", session = {};
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: p.endsWith(leader) ? 1e6 : 8, size: 0, directory: p === "/r", link: false }),
    *readdir(p) { if (p !== "/r") return; const snap = order.slice(); for (const n of snap) { clock.t += perName; yield n; } } };
  let previous = new Map(), state = { cycleScans: 1, lastCycleScans: 0, cycleId: 1, listingCursor: 0 };
  const log = [];
  for (let g = 1; g <= 60; g++) {
    if (g === 15) { order = [...Array.from({ length: insert }, (_, i) => "a" + String(i).padStart(3, "0")), ...order]; perName = cost; }
    const r = await scanTopLevel("/r", { ops, now: () => clock.t, previous, generation: g, maxMs: 100, maxEntries: 1000, session, ...state });
    previous = r.memory;
    state = { cycleScans: r.cycleScans, lastCycleScans: r.lastCycleScans, cycleId: r.cycleId, listingCursor: r.listingCursor };
    if (g > 14 && !(r.entries[0]?.name === leader && previous.has(leader))) log.push(g);
  }
  return log;
}

for (const insert of [30, 60]) {
  test(`a measured leader is never absent when ${insert} names are inserted ahead of it mid-run`, async () => {
    assert.deepEqual(await leaderRun({ insert }), [], "absent scans after the insert");
  });
}
test("a measured leader is never absent when the listing becomes 3.2 times slower", async () => {
  assert.deepEqual(await leaderRun({ cost: 8 }), [], "absent scans after the slowdown");
});

// Cycle retention: an absent name survives the first absent pass and the second pass until it COMPLETES.
async function passRun(passes, scans) {
  const session = {}; let pass = 0;
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: p.endsWith("leader") ? 800 : 8, size: 0, directory: p === "/r", link: false }),
    readdir: (p) => (p === "/r" ? passes[Math.min(pass++, passes.length - 1)][Symbol.iterator]() : []) };
  let previous = new Map(), state = { cycleId: 1, listingCursor: 0, cycleScans: 1, lastCycleScans: 0 };
  const log = [];
  for (let g = 1; g <= scans; g++) {
    const r = await scanTopLevel("/r", { ops, previous, generation: g, maxEntries: 1, session, ...state });
    previous = r.memory;
    log.push({ g, has: previous.has("leader"), top: r.entries[0]?.name, cycleBefore: state.cycleId, cycleAfter: r.cycleId });
    state = { cycleId: r.cycleId, listingCursor: r.listingCursor, cycleScans: r.cycleScans, lastCycleScans: r.lastCycleScans };
  }
  return log;
}

test("a leader missing from one whole pass is never lost (reviewer: [a,b,leader],[a,b],[a,b,leader])", async () => {
  const log = await passRun([["a", "b", "leader"], ["a", "b"], ["a", "b", "leader"], ["a", "b", "leader"]], 24);
  const first = log.findIndex((e) => e.has);
  assert.ok(first >= 0);
  assert.deepEqual(log.slice(first).filter((e) => !e.has).map((e) => e.g), [], "present at every scan after it was first measured");
});

test("rediscovery late in the second absent pass keeps the entry; true deletion drops it exactly when that pass completes", async () => {
  const absent = ["a", "b"];
  const late = await passRun([["a", "b", "leader"], absent, ["a", "b", "leader"], ["a", "b", "leader"]], 24);
  assert.deepEqual(late.slice(late.findIndex((e) => e.has)).filter((e) => !e.has), [], "kept when it reappears as the last name of a later pass");
  const gone = await passRun([["a", "b", "leader"], absent, absent, absent, absent], 40);
  const lostAt = gone.find((e, i) => i > 0 && gone[i - 1].has && !e.has);
  assert.ok(lostAt, "a deleted name is eventually forgotten");
  const secondAbsentPassEnd = gone.filter((e) => e.cycleAfter > e.cycleBefore)[2]; // the third completed pass: first listing, then two absent
  assert.equal(lostAt.g, secondAbsentPassEnd.g, "dropped on the scan that completes the second absent pass, not earlier");
  assert.ok(gone.slice(0, lostAt.g - 1).filter((e) => e.g >= gone.findIndex((x) => x.has) + 1).every((e) => e.has), "present through every earlier scan, intermediate windows included");
});

// Capacity: at the memory limit the largest remembered entries stay, and the loss is reported.
const saturated = (limit, extra = {}) => {
  const previous = new Map();
  for (let i = 0; i < limit; i++) previous.set("m" + String(i).padStart(6, "0"), { bytes: 100 + (i % 50), scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 });
  previous.set("zleader", { bytes: 1e9, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 }); // last in Map order
  return previous;
};
const lateLeaderOps = (names) => ({ lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }), readdir: (p) => (p === "/r" ? names[Symbol.iterator]() : []) });

test("at the memory limit the late leader survives a window that reads only a new name, and the loss is reported", async () => {
  const LIMIT = 1000, previous = saturated(LIMIT);
  const session = { root: "/r", iter: ["new", "zleader"][Symbol.iterator](), pos: 0, pending: [] };
  const result = await scanTopLevel("/r", { ops: lateLeaderOps([]), session, previous, generation: 2, cycleId: 2, maxEntries: 1, memoryLimit: LIMIT });
  assert.equal(result.memory.has("zleader"), true, "the leader stays although it is last in map order");
  assert.ok(result.memory.size <= LIMIT, `memory stays within its limit (${result.memory.size})`);
  assert.equal(result.entries[0].name, "zleader");
  assert.ok(result.droppedForCapacity >= 1, `the smallest were dropped and counted (${result.droppedForCapacity})`);
});

test("at the production limit (200,000) the same leader survives", async () => {
  const previous = saturated(200_000);
  const session = { root: "/r", iter: ["new", "zleader"][Symbol.iterator](), pos: 0, pending: [] };
  const result = await scanTopLevel("/r", { ops: lateLeaderOps([]), session, previous, generation: 2, cycleId: 2, maxEntries: 1 });
  assert.equal(result.memory.has("zleader"), true);
  assert.ok(result.memory.size <= MAX_TOP_LEVEL);
});

test("a leader seen late and then genuinely deleted is still dropped at the second absent cycle's completion, at capacity too", async () => {
  const LIMIT = 1000, previous = saturated(LIMIT);
  const done = (cycleId) => scanTopLevel("/r", { ops: lateLeaderOps([]), session: { root: "/r", iter: ["only"][Symbol.iterator](), pos: 5, pending: [] }, previous, generation: 9, cycleId, memoryLimit: LIMIT });
  assert.equal((await done(2)).memory.has("zleader"), true, "kept when the first absent cycle completes");
  assert.equal((await done(3)).memory.has("zleader"), false, "dropped when the second completes");
});

test("at capacity the current window takes priority and the largest eligible out-of-window entries fill what is left (what the README and view say)", async () => {
  const entry = (bytes) => ({ bytes, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 });
  const previous = new Map([["out-big", entry(8192)], ["out-mid", entry(4096)], ["out-small", entry(1024)]]);
  const session = { root: "/r", iter: ["fresh"][Symbol.iterator](), pos: 0, pending: [] };
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 1, directory: p === "/r", link: false }), readdir: () => [] }; // "fresh" = 512 B
  const result = await scanTopLevel("/r", { ops, session, previous, generation: 2, cycleId: 2, maxEntries: 1, memoryLimit: 3 });
  assert.deepEqual([...result.memory.keys()].sort(), ["fresh", "out-big", "out-mid"], "the window's 512 B entry is kept ahead of the smallest out-of-window one");
  assert.equal(result.droppedForCapacity, 1);
  const tight = await scanTopLevel("/r", { ops, session: { root: "/r", iter: ["fresh"][Symbol.iterator](), pos: 0, pending: [] }, previous, generation: 2, cycleId: 2, maxEntries: 1, memoryLimit: 2 });
  assert.deepEqual([...tight.memory.keys()].sort(), ["fresh", "out-big"], "an eligible 8192 B entry can be displaced only by the window entry, and only the largest others stay");
  assert.equal(tight.droppedForCapacity, 2);
});

test("saturating the memory limit selects the largest by threshold: no comparator sort over a large array, correct survivors, ties and counts", async () => {
  const entry = (bytes) => ({ bytes, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 });
  const previous = new Map();
  for (let i = 0; i < 200_000; i++) previous.set("p" + String(i).padStart(6, "0"), entry(1 + ((i * 2654435761) % 100_000)));
  previous.set("p123456", entry(9e12)); // the leader, at a random position in map order
  const window = Array.from({ length: 100 }, (_, i) => "q" + i);
  const session = { root: "/r", iter: window[Symbol.iterator](), pos: 1, pending: [] };
  const ops = { lstat: (p) => ({ dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r", link: false }), readdir: () => [] };
  const original = Array.prototype.sort;
  let bigComparatorSorts = 0;
  Array.prototype.sort = function (compare) { if (typeof compare === "function" && this.length > 50_000) bigComparatorSorts++; return original.apply(this, arguments); };
  let result;
  try { result = await scanTopLevel("/r", { ops, session, previous, generation: 2, cycleId: 2, maxEntries: 100, memoryLimit: 50_000 }); }
  finally { Array.prototype.sort = original; }
  assert.equal(bigComparatorSorts, 0, "no comparator sort runs over the eligible entries after the scan budget");
  assert.equal(result.memory.size, 50_000, "memory is exactly at its limit");
  assert.equal(result.entries[0].name, "p123456", "the leader stays");
  const inWindow = [...result.memory.keys()].filter((name) => name.startsWith("q")).length;
  assert.ok(inWindow > 0 && inWindow <= 100, `the current window is kept (${inWindow} names)`);
  assert.equal(result.droppedForCapacity, previous.size - (50_000 - inWindow), "the drop count is exact");
  const kept = [...result.memory.values()].filter((value) => value.scan === 1).map((value) => value.bytes);
  const dropped = [...previous].filter(([name]) => !result.memory.has(name)).map(([, value]) => value.bytes);
  const lowest = kept.reduce((m, v) => Math.min(m, v), Infinity), highest = dropped.reduce((m, v) => Math.max(m, v), 0); // not Math.min(...): 50,000 arguments overflow the stack
  assert.ok(lowest >= highest, "everything kept out-of-window is at least as large as everything dropped");
});

test("on a big memory measuring stops at the reserve line (the arithmetic only: a fake clock does not charge the post-measure work)", async () => {
  const box = { t: 0 };
  const names = Array.from({ length: 6000 }, (_, i) => "n" + String(i).padStart(5, "0"));
  const previous = new Map(names.map((n) => [n, { bytes: 10, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 }]));
  const ops = { lstat: () => { box.t += 1; return { dev: 1, ino: 1, nlink: 1, blocks: 1, directory: false, link: false }; }, readdir: (p) => (p === "/r" ? names[Symbol.iterator]() : []) };
  const result = await scanTopLevel("/r", { ops, previous, generation: 2, now: () => box.t, maxMs: 100, maxEntries: 1_000_000, sliceMs: 1e12 });
  // 6000 remembered entries reserve min(25% of the budget, 60 ms) = 25 ms for the work after measuring.
  assert.ok(result.durationMs <= 76, `measuring stopped by 75 ms of the 100 ms budget (${result.durationMs} ms)`);
  assert.ok(result.scanned > 40, `and still measured (${result.scanned})`);
});

test("priority walks and the reserve are active together and the rotation still gets measuring time after them", async t => {
  const box = { t: 0 };
  const session = {};
  const smalls = Array.from({ length: 3000 }, (_, i) => "s" + String(i).padStart(4, "0"));
  const names = ["x0", "x1", ...smalls];
  const ops = { lstat: (p) => { box.t += 2; return { dev: 1, ino: p, nlink: 1, blocks: 8, directory: p === "/r" || /^\/r\/x[01]$/.test(p), link: false }; },
    *readdir(p) { if (p === "/r") for (const n of names) { box.t += 0.0079; yield n; } else if (/^\/r\/x[01]$/.test(p)) for (let i = 0; i < 100; i++) yield "c" + i; } };
  // x0 and x1 were big last time (priority); there is a memory of every name, so the reserve is active too.
  let previous = new Map(names.map((n) => [n, { bytes: n.startsWith("x") ? 1e6 : 4096, scan: 1, attempted: 1, lowerBound: false, sampled: 1, cut: null, seen: 1 }]));
  let state = { cycleId: 2, cycleScans: 1, lastCycleScans: 0, listingCursor: 0 };
  const smallMeasured = new Set(), perScan = [], priorityAttempts = { x0: [], x1: [] };
  for (let generation = 2; generation <= 40; generation++) {
    const r = await scanTopLevel("/r", { ops, session, previous, generation, now: () => box.t, maxMs: 100, maxEntries: 100_000, sliceMs: 1e12, ...state });
    previous = r.memory;
    state = { cycleId: r.cycleId, cycleScans: r.cycleScans, lastCycleScans: r.lastCycleScans, listingCursor: r.listingCursor };
    let n = 0;
    for (const [name, value] of previous) {
      if (name.startsWith("s")) { if (value.scan === generation) { smallMeasured.add(name); n++; } }
      else if (value.attempted === generation) priorityAttempts[name].push(generation); // a cut-short walk keeps the older value, so count the attempt
    }
    perScan.push(n);
  }
  assert.ok(perScan.every((n) => n >= 5), `every scan rotates through small entries after the priority walks (per scan: ${perScan.join(",")})`);
  assert.ok(smallMeasured.size >= 5 * 39, `distinct small entries keep being reached (${smallMeasured.size})`);
  assert.ok(priorityAttempts.x0.length >= 10 && priorityAttempts.x1.length >= 10, `the priority directories are still refreshed too (x0 ${priorityAttempts.x0.length}, x1 ${priorityAttempts.x1.length}, att ${previous.get("x0").attempted}/${previous.get("x1").attempted})`);
  assert.ok(previous.get("x0").attempted > 30 && previous.get("x1").attempted > 20, "their attempted generation keeps advancing, not stuck at 1");
});
