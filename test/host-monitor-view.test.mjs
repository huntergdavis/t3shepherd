import assert from "node:assert/strict";
import test from "node:test";
import { describeHostMonitor } from "../public/host-monitor.js";

const base = (over = {}) => ({
  now: 1_700_000_100_000, intervalMs: 30_000, tmpScanIntervalMs: 300_000,
  pressure: { state: "ok", source: "/proc/pressure", sampledAt: 1_700_000_090_000, ageMs: 10_000, stale: false, staleAfterMs: 90_000,
    cpu: { some: { avg10: 1.5, avg60: 0.8 } }, memory: { some: { avg10: 0.2, avg60: 0.1 }, full: { avg10: 0.05, avg60: 0.02 } }, io: { some: { avg10: 12, avg60: 7.25 }, full: { avg10: 10, avg60: 6 } } },
  load: { state: "ok", source: "/proc/loadavg", sampledAt: 1_700_000_090_000, ageMs: 10_000, stale: false, staleAfterMs: 90_000, load1: 0.52, load5: 0.58, load15: 0.59, cpus: 8 },
  space: { state: "ok", source: "statfs", sampledAt: 1_700_000_090_000, ageMs: 10_000, stale: false, staleAfterMs: 90_000, problems: [],
    roots: [{ path: "/", total: 4096000, free: 1024000, ramBacked: false, fsType: null }, { path: "/tmp", total: 8388608, free: 4194304, ramBacked: true, fsType: "tmpfs" }] },
  tmpTop: { state: "ok", source: "scan of /tmp (first-level entries, no shell)", sampledAt: 1_700_000_040_000, ageMs: 60_000, stale: false, staleAfterMs: 900_000,
    entries: [{ name: "claude-1000", bytes: 3 * 1024 ** 3 }, { name: "x", bytes: 2048 }], scanned: 1500, unreadable: 2, partial: false, unscannedTopLevel: 0, durationMs: 40 },
  ...over,
});
const find = (items, title) => items.find((item) => item.title === title);

test("an ok monitor shows pressure, load, free space (RAM-backed /tmp named) and top /tmp directories with source and time", () => {
  const items = describeHostMonitor(base(), { receivedAt: 1000, now: 1000 });
  assert.deepEqual(items.map((i) => i.status), ["ok", "ok", "ok", "ok"]);
  const pressure = find(items, "Pressure (PSI)");
  assert.deepEqual(pressure.lines, [
    "CPU: some avg10 1.5% · avg60 0.8%",
    "Memory: some avg10 0.2% · avg60 0.1% · full avg10 0.1% · avg60 0.0%",
    "I/O: some avg10 12.0% · avg60 7.3% · full avg10 10.0% · avg60 6.0%",
  ]);
  assert.equal(pressure.caption, "Source: /proc/pressure · sampled 22:14:50 UTC");
  assert.deepEqual(find(items, "Load average").lines, ["0.52 · 0.58 · 0.59 (1 / 5 / 15 min) on 8 CPUs"]);
  assert.deepEqual(find(items, "Free space").lines, [
    "/: 1000.0 KiB free of 3.9 MiB · 75% used", "/tmp (RAM-backed tmpfs): 4.0 MiB free of 8.0 MiB · 50% used"]);
  const top = find(items, "Largest /tmp entries");
  assert.deepEqual(top.lines, ["claude-1000: 3.0 GiB", "x: 2.0 KiB", "Scanned 1500 entries in 40 ms · 2 unreadable"]);
  assert.match(top.caption, /Source: scan of \/tmp .*no shell\) · sampled/);
});

test("unavailable readings show their reason, source and no values", () => {
  const items = describeHostMonitor(base({
    pressure: { state: "unavailable", source: "/proc/pressure", sampledAt: 1_700_000_090_000, reason: "Pressure stall information is not available on this host." },
    tmpTop: { state: "unavailable", reason: "Not sampled yet.", name: "tmpTop" },
  }), { receivedAt: 1, now: 1 });
  const pressure = find(items, "Pressure (PSI)");
  assert.equal(pressure.status, "unavailable");
  assert.deepEqual(pressure.lines, ["Pressure stall information is not available on this host."]);
  assert.match(pressure.caption, /Source: \/proc\/pressure .* · unavailable$/);
  const top = find(items, "Largest /tmp entries");
  assert.equal(top.status, "unavailable");
  assert.equal(top.caption, "Source unknown · unavailable");
  assert.deepEqual(top.lines, ["Not sampled yet."]);
});

test("a reading is stale when the server says so, and when this page received it too long ago", () => {
  const stale = describeHostMonitor(base({ load: { ...base().load, stale: true, ageMs: 120_000 } }), { receivedAt: 0, now: 0 });
  assert.equal(find(stale, "Load average").status, "stale");
  assert.match(find(stale, "Load average").caption, /· stale$/);
  assert.equal(find(stale, "Free space").status, "ok");
  // Fresh when served (10 s old, stale after 90 s) but the desk has not refreshed for 80 s: 90 s exactly is not stale, 91 s is.
  assert.equal(find(describeHostMonitor(base(), { receivedAt: 0, now: 80_000 }), "Pressure (PSI)").status, "ok");
  assert.equal(find(describeHostMonitor(base(), { receivedAt: 0, now: 80_001 }), "Pressure (PSI)").status, "stale");
  // The /tmp scan has its own, longer bound.
  assert.equal(find(describeHostMonitor(base(), { receivedAt: 0, now: 800_000 }), "Largest /tmp entries").status, "ok");
  assert.equal(find(describeHostMonitor(base(), { receivedAt: 0, now: 840_001 }), "Largest /tmp entries").status, "stale");
});

test("a partial scan says its sizes are lower bounds and how much was not reached; ages, lower bounds and hard-link counting are stated", () => {
  const partial = describeHostMonitor(base({ tmpTop: { ...base().tmpTop, partial: true, unscannedTopLevel: 7, topLevelTotal: 120, neverMeasured: 3, unreadable: 0,
    approximate: true, entries: [{ name: "big", bytes: 3 * 1024 ** 3, scansAgo: 0, lowerBound: true }, { name: "old", bytes: 2048, scansAgo: 1 }, { name: "older", bytes: 1024, scansAgo: 4 }] } }), { receivedAt: 1, now: 1 });
  assert.deepEqual(find(partial, "Largest /tmp entries").lines, [
    "big: at least 3.0 GiB", "old: 2.0 KiB (last measured 1 scan ago)", "older: 1.0 KiB (last measured 4 scans ago)",
    "Scanned 1500 entries in 40 ms",
    "Partial scan: sizes are lower bounds; 7 of 120 top-level entries were not reached this time, 3 never measured.",
    "Very many hard links: some files may be counted more than once.",
  ]);
  const empty = describeHostMonitor(base({ tmpTop: { ...base().tmpTop, entries: [] } }), { receivedAt: 1, now: 1 });
  assert.equal(find(empty, "Largest /tmp entries").lines[0], "No entries.");
});

test("when every entry was reached but some were cut short, the note says which sizes are lower bounds instead of claiming entries were missed", () => {
  const items = describeHostMonitor(base({ tmpTop: { ...base().tmpTop, partial: true, unscannedTopLevel: 0, neverMeasured: 0, topLevelTotal: 4,
    entries: [{ name: "huge", bytes: 5 * 1024 ** 3, scansAgo: 0, lowerBound: true }, { name: "fits", bytes: 78 * 1024 ** 2, scansAgo: 0, lowerBound: false }] } }), { receivedAt: 1, now: 1 });
  assert.deepEqual(find(items, "Largest /tmp entries").lines.slice(0, 2), ["huge: at least 5.0 GiB", "fits: 78.0 MiB"]);
  const note = find(items, "Largest /tmp entries").lines.at(-1);
  assert.match(note, /^Partial scan: directories marked "at least" are larger than one scan reads, so those sizes are lower bounds\.$/);
  assert.doesNotMatch(note, /not reached/);
});

test("a listing past the scan's cap is reported", () => {
  const items = describeHostMonitor(base({ tmpTop: { ...base().tmpTop, partial: true, listingTruncated: true, unscannedTopLevel: 1, topLevelTotal: 200000 } }), { receivedAt: 1, now: 1 });
  assert.ok(find(items, "Largest /tmp entries").lines.includes("This directory has more entries than the scan lists; the rest are not examined."));
});

test("a desk that reports no monitor is shown as unavailable, never as healthy", () => {
  for (const missing of [undefined, null, "x"]) {
    const [only, ...rest] = describeHostMonitor(missing);
    assert.equal(rest.length, 0);
    assert.equal(only.status, "unavailable");
    assert.deepEqual(only.lines, ["This desk did not report host pressure."]);
  }
});

test("an entry with unreadable contents renders as a lower bound with the unreadable count and a note", () => {
  const monitor = base();
  monitor.tmpTop = { ...monitor.tmpTop, unreadable: 1, partial: true, unscannedTopLevel: 0, neverMeasured: 0,
    entries: [{ name: "locked", bytes: 4096, scansAgo: 0, lowerBound: true, unreadable: 1 }] };
  const lines = find(describeHostMonitor(monitor, { receivedAt: 0, now: 0 }), "Largest /tmp entries").lines;
  assert.equal(lines[0], "locked: at least 4.0 KiB (1 unreadable)");
  assert.ok(lines.some((line) => line.includes("could not be read")));
});

test("a windowed listing says it is read in parts, not that the rest is never examined", () => {
  const monitor = base();
  monitor.tmpTop = { ...monitor.tmpTop, partial: true, listingTruncated: true, listingCut: "time", unscannedTopLevel: 0, neverMeasured: 0 };
  const lines = find(describeHostMonitor(monitor, { receivedAt: 0, now: 0 }), "Largest /tmp entries").lines;
  assert.ok(lines.some((line) => line.includes("read in parts across scans")));
  assert.ok(!lines.some((line) => line.includes("never") && line.includes("examined")));
});

test("the /tmp section is named for entries, a cap-cut listing says it is read in parts, and dropped memory is reported", () => {
  const monitor = base();
  monitor.tmpTop = { ...monitor.tmpTop, partial: true, listingTruncated: true, listingCut: "cap", droppedForCapacity: 7, unscannedTopLevel: 0, neverMeasured: 0 };
  const lines = find(describeHostMonitor(monitor, { receivedAt: 0, now: 0 }), "Largest /tmp entries").lines;
  const parts = lines.find((line) => line.includes("read in parts across scans"));
  assert.ok(parts, "says the directory is read in parts");
  assert.match(parts, /for up to two whole passes, if memory allows/, "retention is qualified, not unconditional");
  assert.match(parts, /entries in the current window take priority and the largest remaining ones fill what is left/);
  const dropped = lines.find((line) => line.includes("7 remembered entries were dropped"));
  assert.ok(dropped, "reports the count");
  assert.match(dropped, /entries in the current window are kept first, then the largest of the rest/);
  assert.match(dropped, /an older, larger entry can be dropped for a fresh smaller one/);
  assert.doesNotMatch(dropped, /smaller remembered|the largest are kept\)/, "does not claim only smaller entries are dropped");
  assert.equal(find(describeHostMonitor(monitor, { receivedAt: 0, now: 0 }), "Largest /tmp directories"), undefined);
});
