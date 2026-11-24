import assert from "node:assert/strict";
import test from "node:test";
import { describeHostMonitor } from "../public/host-monitor.js";

const base = (over = {}) => ({
  now: 1_700_000_100_000, intervalMs: 30_000,
  pressure: { state: "ok", source: "/proc/pressure", sampledAt: 1_700_000_090_000, ageMs: 10_000, stale: false, staleAfterMs: 90_000,
    cpu: { some: { avg10: 1.5, avg60: 0.8 } }, memory: { some: { avg10: 0.2, avg60: 0.1 }, full: { avg10: 0.05, avg60: 0.02 } }, io: { some: { avg10: 12, avg60: 7.25 }, full: { avg10: 10, avg60: 6 } } },
  load: { state: "ok", source: "/proc/loadavg", sampledAt: 1_700_000_090_000, ageMs: 10_000, stale: false, staleAfterMs: 90_000, load1: 0.52, load5: 0.58, load15: 0.59, cpus: 8 },
  space: { state: "ok", source: "statfs", sampledAt: 1_700_000_090_000, ageMs: 10_000, stale: false, staleAfterMs: 90_000, problems: [],
    roots: [{ path: "/", total: 4096000, free: 1024000, available: 1024000, ramBacked: false, fsType: null }, { path: "/tmp", total: 8388608, free: 4194304, available: 4194304, ramBacked: true, fsType: "tmpfs" }] },
  ...over,
});
const find = (items, title) => items.find((item) => item.title === title);

test("an ok monitor shows pressure, load, free space (RAM-backed /tmp named) with source and time", () => {
  const items = describeHostMonitor(base(), { receivedAt: 1000, now: 1000 });
  assert.deepEqual(items.map((i) => i.status), ["ok", "ok", "ok"]);
  const pressure = find(items, "Pressure (PSI)");
  assert.deepEqual(pressure.lines, [
    "CPU: some avg10 1.5% · avg60 0.8%",
    "Memory: some avg10 0.2% · avg60 0.1% · full avg10 0.1% · avg60 0.0%",
    "I/O: some avg10 12.0% · avg60 7.3% · full avg10 10.0% · avg60 6.0%",
  ]);
  assert.equal(pressure.caption, "Source: /proc/pressure · sampled 22:14:50 UTC");
  assert.deepEqual(find(items, "Load average").lines, ["0.52 · 0.58 · 0.59 (1 / 5 / 15 min) on 8 CPUs"]);
  assert.deepEqual(find(items, "Free space").lines, [
    "/: 1000.0 KiB available of 3.9 MiB · 75% occupied", "/tmp (RAM-backed tmpfs): 4.0 MiB available of 8.0 MiB · 50% occupied"]);
  assert.equal(items.length, 3, "pressure, load and free space only; no /tmp consumers section");
  assert.ok(!items.some((item) => /Largest/.test(item.title)));
});

test("unavailable readings show their reason, source and no values", () => {
  const items = describeHostMonitor(base({
    pressure: { state: "unavailable", source: "/proc/pressure", sampledAt: 1_700_000_090_000, reason: "Pressure stall information is not available on this host." },
  }), { receivedAt: 1, now: 1 });
  const pressure = find(items, "Pressure (PSI)");
  assert.equal(pressure.status, "unavailable");
  assert.deepEqual(pressure.lines, ["Pressure stall information is not available on this host."]);
  assert.match(pressure.caption, /Source: \/proc\/pressure .* · unavailable$/);
});

test("a reading is stale when the server says so, and when this page received it too long ago", () => {
  const stale = describeHostMonitor(base({ load: { ...base().load, stale: true, ageMs: 120_000 } }), { receivedAt: 0, now: 0 });
  assert.equal(find(stale, "Load average").status, "stale");
  assert.match(find(stale, "Load average").caption, /· stale$/);
  assert.equal(find(stale, "Free space").status, "ok");
  // Fresh when served (10 s old, stale after 90 s) but the desk has not refreshed for 80 s: 90 s exactly is not stale, 91 s is.
  assert.equal(find(describeHostMonitor(base(), { receivedAt: 0, now: 80_000 }), "Pressure (PSI)").status, "ok");
  assert.equal(find(describeHostMonitor(base(), { receivedAt: 0, now: 80_001 }), "Pressure (PSI)").status, "stale");
});

test("a desk that reports no monitor is shown as unavailable, never as healthy", () => {
  for (const missing of [undefined, null, "x"]) {
    const [only, ...rest] = describeHostMonitor(missing);
    assert.equal(rest.length, 0);
    assert.equal(only.status, "unavailable");
    assert.deepEqual(only.lines, ["This desk did not report host pressure."]);
  }
});

test("free space labels available apart from occupied: reserved blocks are not counted as used", () => {
  const monitor = base();
  monitor.space = { ...monitor.space, roots: [{ path: "/", total: 100 * 4096, free: 20 * 4096, available: 15 * 4096, ramBacked: false, fsType: null }] };
  const lines = find(describeHostMonitor(monitor, { receivedAt: 1000, now: 1000 }), "Free space").lines;
  assert.deepEqual(lines, ["/: 60.0 KiB available of 400.0 KiB · 80% occupied"]);
  assert.ok(!lines.some((line) => /85%|free of/.test(line)));
});

test("a negative server age cannot make a reading look fresher, and the boundary is exactly the stale bound", () => {
  const monitor = base();
  monitor.pressure = { ...monitor.pressure, ageMs: -300_000 };
  // receivedAt/now are one monotonic clock: 90 s of staleAfter, age clamped to 0, so 90 s since receipt is the last ok moment.
  assert.equal(find(describeHostMonitor(monitor, { receivedAt: 1000, now: 91_000 }), "Pressure (PSI)").status, "ok");
  assert.equal(find(describeHostMonitor(monitor, { receivedAt: 1000, now: 91_001 }), "Pressure (PSI)").status, "stale");
});

test("an unbounded RAM-backed root says it has no size limit and never claims 0 B", () => {
  const monitor = base();
  monitor.space = { ...monitor.space, roots: [monitor.space.roots[0], { path: "/tmp", unbounded: true, total: null, free: null, available: null, ramBacked: true, fsType: "ramfs" }] };
  const lines = find(describeHostMonitor(monitor, { receivedAt: 1000, now: 1000 }), "Free space").lines;
  assert.equal(lines[1], "/tmp (RAM-backed ramfs): no size limit, bounded only by RAM (no figure reported)");
  assert.ok(!lines.some((line) => /0 B|NaN/.test(line)));
});

test("without a known free figure the line shows what is available and no occupancy percentage", () => {
  const monitor = base();
  monitor.space = { ...monitor.space, roots: [{ path: "/", total: 100 * 4096, free: null, available: 15 * 4096, ramBacked: false, fsType: null }] };
  assert.deepEqual(find(describeHostMonitor(monitor, { receivedAt: 1000, now: 1000 }), "Free space").lines, ["/: 60.0 KiB available of 400.0 KiB"]);
});

test("the wall clock is used as well as the monotonic one: a sleep, which only the wall clock sees, makes a reading stale", () => {
  const monitor = base();
  const fresh = { receivedAt: 1000, now: 1000, receivedWall: 5_000_000, nowWall: 5_000_000 };
  assert.equal(find(describeHostMonitor(monitor, fresh), "Pressure (PSI)").status, "ok");
  assert.equal(find(describeHostMonitor(monitor, { ...fresh, nowWall: 5_000_000 + 6 * 3_600_000 }), "Pressure (PSI)").status, "stale", "six hours asleep: monotonic 0, wall six hours");
  assert.equal(find(describeHostMonitor(monitor, { ...fresh, now: 1000 + 91_000, nowWall: 5_000_000 - 300_000 }), "Pressure (PSI)").status, "stale", "a backward wall step does not freeze the monotonic age");
  assert.equal(find(describeHostMonitor(monitor, { ...fresh, nowWall: 5_000_000 + 80_000 }), "Pressure (PSI)").status, "ok", "boundary: 80 s of the 90 s bound after a 10 s old sample");
  assert.equal(find(describeHostMonitor(monitor, { ...fresh, nowWall: 5_000_000 + 80_001 }), "Pressure (PSI)").status, "stale");
});
