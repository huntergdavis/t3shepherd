import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHostMonitor, MONITOR_INTERVAL_MS, parseLoadavg, parsePressure, STALE_AFTER_MS } from "../lib/host-monitor.mjs";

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
  const monitor = createHostMonitor({ proc, now: () => clock, monotonic: () => clock, cpuCount: () => 8,
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1000, bsize: 4096, bfree: 250, bavail: 250 }, "/tmp": { type: TMPFS, blocks: 2048, bsize: 4096, bfree: 1024, bavail: 1024 } }) });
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
    { path: "/", total: 4096000, free: 1024000, available: 1024000, ramBacked: false, fsType: null },
    { path: "/tmp", total: 8388608, free: 4194304, available: 4194304, ramBacked: true, fsType: "tmpfs" },
  ]);
  assert.equal(snap.tmpTop, undefined, "no /tmp consumers scan is part of this monitor");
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

test("readings become stale after three intervals, exactly", t => {
  let clock = 0;
  const monitor = createHostMonitor({ proc: procFixture(t), now: () => clock, monotonic: () => clock, statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 } }) });
  monitor.sample();
  clock = STALE_AFTER_MS;
  assert.equal(monitor.snapshot().pressure.stale, false, "exactly three intervals is not yet stale");
  clock = STALE_AFTER_MS + 1;
  const snap = monitor.snapshot();
  assert.equal(snap.pressure.stale, true);
  assert.equal(snap.load.stale, true);
  assert.equal(snap.space.stale, true);
  assert.equal(STALE_AFTER_MS, 3 * MONITOR_INTERVAL_MS);
});

test("a timer samples at the stated cadence and snapshots read nothing", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const reads = [];
  const monitor = createHostMonitor({ readText: (path) => { reads.push(path); return path.endsWith("loadavg") ? "1 1 1 1/1 1" : psi(["0", "0"]); },
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bavail: 1 } }) });
  monitor.start();
  t.after(() => monitor.stop());
  assert.equal(reads.length, 4, "pressure x3 and loadavg at start");
  for (let i = 0; i < 100; i++) monitor.snapshot();
  assert.equal(reads.length, 4, "a request never reads /proc");
  t.mock.timers.tick(MONITOR_INTERVAL_MS - 1);
  assert.equal(reads.length, 4);
  t.mock.timers.tick(1);
  assert.equal(reads.length, 8);
  t.mock.timers.tick(MONITOR_INTERVAL_MS);
  assert.equal(reads.length, 12, "and every interval after");
});

test("the monitor never shells out", () => {
  const source = readFileSync(new URL("../lib/host-monitor.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /child_process|execFile|spawn|exec\(/);
});

test("reserved blocks: 100 blocks, 20 free, 15 available is 80% occupied with 15 available, never 85%", t => {
  const monitor = createHostMonitor({ proc: procFixture(t), now: () => 1,
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 100, bsize: 4096, bfree: 20, bavail: 15 }, "/tmp": { type: EXT4, blocks: 100, bsize: 4096, bfree: 20, bavail: 15 } }) });
  monitor.sample();
  const root = monitor.snapshot().space.roots[0];
  assert.deepEqual(root, { path: "/", total: 409600, free: 81920, available: 61440, ramBacked: false, fsType: null });
  assert.equal(Math.round(100 * (root.total - root.free) / root.total), 80, "occupied comes from every free block");
});

test("aging: a backward wall step cannot freeze or negate an age; a suspend (wall advances, monotonic pauses) makes the reading stale", t => {
  let wall = 1_700_000_000_000, mono = 5_000;
  const monitor = createHostMonitor({ proc: procFixture(t), now: () => wall, monotonic: () => mono,
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bfree: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bfree: 1, bavail: 1 } }) });
  monitor.sample();
  wall -= 300_000; mono += 10_000; // the wall clock jumps back five minutes; ten real seconds pass
  let snap = monitor.snapshot();
  assert.equal(snap.pressure.ageMs, 10_000, "age is the monotonic elapsed time; the backward step is ignored");
  assert.equal(snap.pressure.stale, false);
  assert.equal(snap.pressure.sampledAt, 1_700_000_000_000, "the wall time of the sample is kept for display");
  mono += STALE_AFTER_MS - 10_000; // exactly three intervals of monotonic time
  assert.equal(monitor.snapshot().pressure.stale, false, "exactly three intervals is not yet stale");
  mono += 1;
  assert.equal(monitor.snapshot().pressure.stale, true, "stale one millisecond past the bound, whatever the wall clock says");
  assert.equal(monitor.snapshot().pressure.sampledMono, undefined, "the monotonic stamp is not sent to the page");
  // Suspend: performance.now pauses, the wall clock keeps going.
  const resumed = createHostMonitor({ proc: procFixture(t), now: () => wall, monotonic: () => mono,
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 1, bsize: 1, bfree: 1, bavail: 1 }, "/tmp": { type: EXT4, blocks: 1, bsize: 1, bfree: 1, bavail: 1 } }) });
  resumed.sample();
  wall += 6 * 3_600_000; // six hours asleep, zero monotonic time
  snap = resumed.snapshot();
  assert.equal(snap.pressure.ageMs, 6 * 3_600_000, "the wall clock sees the sleep");
  assert.equal(snap.pressure.stale, true, "a reading that slept for hours is stale on wake, not fresh");
});

test("an unavailable reading also ages monotonically and never reports a negative age", t => {
  let wall = 10_000_000, mono = 100;
  const monitor = createHostMonitor({ proc: "/nonexistent-proc", now: () => wall, monotonic: () => mono, statfs: fakeStatfs({ "/": new Error("x"), "/tmp": new Error("x") }) });
  monitor.sample();
  wall = 1; mono += 500;
  const snap = monitor.snapshot();
  assert.equal(snap.pressure.state, "unavailable");
  assert.equal(snap.pressure.ageMs, 500);
});

test("zero-sized RAM-backed filesystems are shown as unbounded, never as 0 B; zero or malformed sizes elsewhere are not readings", t => {
  const RAMFS = 0x858458f6;
  const sample = (table) => { const m = createHostMonitor({ proc: procFixture(t), now: () => 1, monotonic: () => 1, statfs: fakeStatfs(table) }); m.sample(); return m.snapshot().space; };
  const good = { type: EXT4, blocks: 100, bsize: 4096, bfree: 20, bavail: 15 };
  for (const [name, type] of [["ramfs", RAMFS], ["tmpfs size=0", TMPFS]]) {
    const space = sample({ "/": good, "/tmp": { type, blocks: 0, bsize: 4096, bfree: 0, bavail: 0 } });
    assert.equal(space.state, "ok", name);
    assert.deepEqual(space.roots[1], { path: "/tmp", unbounded: true, total: null, free: null, available: null, ramBacked: true, fsType: type === TMPFS ? "tmpfs" : "ramfs" }, name);
  }
  const zeroExt4 = sample({ "/": { type: EXT4, blocks: 0, bsize: 4096, bfree: 0, bavail: 0 }, "/tmp": good });
  assert.deepEqual(zeroExt4.roots.map((r) => r.path), ["/tmp"], "a zero-size disk filesystem is dropped, not shown as 0 B");
  assert.match(zeroExt4.problems.join(" "), /Free space for \/ reported no size\./);
  for (const bad of [
    { type: EXT4, blocks: NaN, bsize: 4096, bfree: 1, bavail: 1 }, { type: EXT4, blocks: Infinity, bsize: 4096, bfree: 1, bavail: 1 },
    { type: EXT4, blocks: -5, bsize: 4096, bfree: 1, bavail: 1 }, { type: EXT4, blocks: 100, bsize: 0, bfree: 1, bavail: 1 },
    { type: EXT4, blocks: 100, bsize: 4096, bfree: 200, bavail: 1 }, { type: EXT4, blocks: 100, bsize: 4096, bfree: 10, bavail: 50 },
    { type: EXT4, blocks: "100", bsize: 4096, bfree: "x", bavail: 1 },
  ]) {
    const space = sample({ "/": bad, "/tmp": good });
    assert.deepEqual(space.roots.map((r) => r.path), ["/tmp"], JSON.stringify(bad));
    assert.match(space.problems.join(" "), /unexpected form/, JSON.stringify(bad));
  }
  assert.equal(sample({ "/": { type: EXT4, blocks: NaN, bsize: 1, bfree: 0, bavail: 0 }, "/tmp": { type: EXT4, blocks: 0, bsize: 1, bfree: 0, bavail: 0 } }).state, "unavailable", "no usable root: unavailable");
});

test("a missing bfree is reported as unknown occupancy, never guessed from bavail", t => {
  const m = createHostMonitor({ proc: procFixture(t), now: () => 1, monotonic: () => 1,
    statfs: fakeStatfs({ "/": { type: EXT4, blocks: 100, bsize: 4096, bavail: 15 }, "/tmp": { type: EXT4, blocks: 100, bsize: 4096, bfree: 20, bavail: 15 } }) });
  m.sample();
  const [root, tmp] = m.snapshot().space.roots;
  assert.equal(root.free, null, "free is unknown");
  assert.equal(root.available, 61440, "available is still reported");
  assert.equal(tmp.free, 81920);
  const bad = createHostMonitor({ proc: procFixture(t), now: () => 1, monotonic: () => 1, statfs: fakeStatfs({ "/": { type: EXT4, blocks: 100, bsize: 4096, bavail: 150 }, "/tmp": { type: EXT4, blocks: 100, bsize: 4096, bfree: "x", bavail: 1 } }) });
  bad.sample();
  assert.equal(bad.snapshot().space.state, "unavailable", "bavail above the block count, or a non-number bfree, is not a reading");
});
