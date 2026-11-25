import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createTmpScanner } from "../lib/tmp-consumers-worker.mjs";
import { createTmpConsumers, TMP_SAMPLE_WATCHDOG_MS, TMP_SCAN_INTERVAL_MS, TMP_WORKER_STARTUP_MS } from "../lib/tmp-consumers.mjs";
import { describeHostMonitor } from "../public/host-monitor.js";

function tree(t) {
  const workspace = mkdtempSync(join(tmpdir(), "tmp-consumers-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const root = join(workspace, "root");
  mkdirSync(root);
  return { workspace, root };
}
const size = path => statSync(path).blocks * 512;

test("scan ranks five directories by allocated blocks without following symlinks or double-counting local hard links", t => {
  const { workspace, root } = tree(t);
  const outside = join(workspace, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "large"), Buffer.alloc(512 * 1024, 1));
  symlinkSync(outside, join(root, "outside-link"));
  const largest = join(root, "largest");
  mkdirSync(largest);
  writeFileSync(join(largest, "one"), Buffer.alloc(64 * 1024, 1));
  linkSync(join(largest, "one"), join(largest, "same-inode"));
  symlinkSync(outside, join(largest, "outside-link"));
  for (let i = 1; i <= 6; i++) {
    const path = join(root, "data-" + i);
    mkdirSync(path);
    writeFileSync(join(path, "data"), Buffer.alloc(i * 4096, 1));
  }
  const scan = createTmpScanner({ root, now: () => 0 });
  t.after(scan.close);
  const first = scan.sample();
  assert.equal(first.partial, false);
  assert.equal(first.scanned, 7);
  assert.equal(first.rows.length, 5);
  assert.deepEqual(first.rows[0], { name: "largest", bytes: size(largest) + size(join(largest, "one")) });
  assert.ok(first.rows.every(row => row.name !== "outside-link"));
});

test("rotating capped root windows cover later entries and flag each window as partial", t => {
  const { root } = tree(t);
  const expected = ["one", "two", "three", "four", "five"];
  for (const name of expected) mkdirSync(join(root, name));
  const scan = createTmpScanner({ root, rootLimit: 2, now: () => 0 });
  t.after(scan.close);
  const passes = Array.from({ length: 3 }, () => scan.sample());
  assert.deepEqual(passes.map(pass => pass.scanned), [2, 2, 1]);
  assert.ok(passes.every(pass => pass.partial));
  assert.deepEqual(passes.flatMap(pass => pass.rows.map(row => row.name)).sort(), expected.sort());
});

test("depth, entry and elapsed-time limits produce partial samples and escape control characters", t => {
  const { root } = tree(t);
  const top = join(root, "data\nline");
  mkdirSync(join(top, "nested"), { recursive: true });
  writeFileSync(join(top, "nested", "data"), Buffer.alloc(64 * 1024, 1));
  let elapsed = 0;
  for (const [options, expectedRows] of [
    [{ maxDepth: 0, now: () => 0 }, [{ name: "data\\u{a}line", bytes: size(top) }]],
    [{ entryLimit: 1, now: () => 0 }, [{ name: "data\\u{a}line", bytes: size(top) }]],
    [{ now: () => elapsed++ ? 251 : 0 }, []],
  ]) {
    const scan = createTmpScanner({ root, ...options });
    try {
      const sample = scan.sample();
      assert.equal(sample.partial, true);
      assert.deepEqual(sample.rows, expectedRows);
    } finally { scan.close(); }
  }
});

test("a symlink substituted for the root is refused", t => {
  const { workspace, root } = tree(t);
  const link = join(workspace, "root-link");
  symlinkSync(root, link);
  const scan = createTmpScanner({ root: link });
  assert.throws(() => scan.sample());
  scan.close();
});

test("the real worker publishes a sample from a disposable root", async t => {
  const { root } = tree(t);
  const directory = join(root, "fixture");
  mkdirSync(directory);
  writeFileSync(join(directory, "file"), Buffer.alloc(4096, 1));
  const worker = new Worker(new URL("../lib/tmp-consumers-worker.mjs", import.meta.url), { workerData: { root, budgetMs: 30_000 } });
  try {
    const [ready] = await once(worker, "message");
    assert.deepEqual(ready, { ready: true }, "the worker reports that its start-up is over before it samples");
    worker.postMessage("sample");
    const [sample] = await once(worker, "message");
    assert.deepEqual(sample, { state: "ok", rows: [{ name: "fixture", bytes: size(directory) + size(join(directory, "file")) }],
      scanned: 1, partial: false });
  } finally { await worker.terminate(); }
});

class FixtureWorker extends EventEmitter {
  reads = 0;
  stops = 0;
  postMessage() { this.reads++; }
  terminate() { this.stops++; return Promise.resolve(); }
  unref() {}
  ready() { this.emit("message", { ready: true }); }
}

test("requests only read cached samples and cannot trigger additional worker scans", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const worker = new FixtureWorker();
  let now = 100;
  const monitor = createTmpConsumers({ spawn: () => worker, now: () => now, monotonic: () => 0 });
  t.after(monitor.stop);
  assert.equal(monitor.snapshot().state, "unavailable");
  monitor.start();
  monitor.start();
  assert.equal(worker.reads, 0, "no sample is requested of a worker that has not said it is ready");
  worker.ready();
  assert.equal(worker.reads, 1);
  monitor.start();
  assert.equal(worker.reads, 1, "a second start does not request another sample while one is in flight");
  worker.emit("message", { state: "ok", partial: true, rows: [{ name: "one", bytes: 1024 }] });
  for (let i = 0; i < 100; i++) assert.equal(monitor.snapshot().sampledAt, 100);
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS - 1);
  assert.equal(worker.reads, 1);
  now += TMP_SCAN_INTERVAL_MS;
  t.mock.timers.tick(1);
  assert.equal(worker.reads, 2);
  assert.equal(monitor.snapshot().sampledAt, 100);
});

test("an overdue worker is fenced and no replacement starts until it exits", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const workers = [];
  const monitor = createTmpConsumers({ spawn() {
    const worker = new FixtureWorker();
    workers.push(worker);
    return worker;
  } });
  t.after(monitor.stop);
  monitor.start();
  workers[0].ready();
  t.mock.timers.tick(TMP_SAMPLE_WATCHDOG_MS - 1);
  assert.equal(workers[0].stops, 0);
  t.mock.timers.tick(1);
  assert.equal(workers[0].stops, 1);
  workers[0].emit("message", { state: "ok", rows: [] });
  assert.match(monitor.snapshot().reason, /timed out/);
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  assert.equal(workers.length, 1);
  workers[0].emit("exit");
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  assert.equal(workers.length, 2);
  assert.equal(workers[1].reads, 0, "the replacement is still starting");
  workers[1].ready();
  assert.equal(workers[1].reads, 1);
});

// --- #140: worker start-up has its own bound, separate from the per-sample watchdog ---
const harness = (t, options = {}) => {
  t.mock.timers.reset(); // a test may build several monitors one after another, each on a fresh fake clock
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const workers = [];
  const monitor = createTmpConsumers({ spawn() {
    if (options.spawn) return options.spawn();
    const worker = new FixtureWorker();
    workers.push(worker);
    return worker;
  } });
  t.after(monitor.stop);
  return { workers, monitor };
};

test("a start-up slower than the sampling watchdog but inside the start-up bound still yields a sample", t => {
  const { workers, monitor } = harness(t);
  monitor.start();
  t.mock.timers.tick(TMP_WORKER_STARTUP_MS - 1_000); // 14 s of start-up: far past the 2 s sampling watchdog
  assert.equal(workers[0].stops, 0, "start-up delay did not fire the sampling watchdog");
  assert.equal(workers[0].reads, 0);
  assert.match(monitor.snapshot().reason, /not been sampled yet/);
  workers[0].ready();
  assert.equal(workers[0].reads, 1, "the sample is requested when the worker is ready");
  t.mock.timers.tick(TMP_SAMPLE_WATCHDOG_MS - 1); // the sampling watchdog runs from the request, in full
  assert.equal(workers[0].stops, 0);
  workers[0].emit("message", { state: "ok", partial: false, rows: [{ name: "one", bytes: 2048 }] });
  assert.equal(monitor.snapshot().state, "ok");
  assert.equal(workers[0].stops, 0);
  // The two bounds are separate and ordered: start-up may take longer than a sample may.
  assert.ok(TMP_WORKER_STARTUP_MS > TMP_SAMPLE_WATCHDOG_MS);
});

test("start-up time does not shorten the sampling watchdog: a ready worker still gets the full window, and it still expires", t => {
  const { workers, monitor } = harness(t);
  monitor.start();
  t.mock.timers.tick(TMP_WORKER_STARTUP_MS - 1); // ready only just inside the start-up bound
  workers[0].ready();
  t.mock.timers.tick(TMP_SAMPLE_WATCHDOG_MS - 1);
  assert.equal(monitor.snapshot().state, "unavailable");
  assert.match(monitor.snapshot().reason, /not been sampled yet/, "still inside the sampling window: nothing published");
  t.mock.timers.tick(1);
  assert.match(monitor.snapshot().reason, /scan timed out/, "an explicit unavailable outcome when the sample itself is overdue");
  assert.equal(workers[0].stops, 1);
});

test("a worker that never becomes ready is an explicit unavailable outcome at the start-up bound, is terminated and is replaced after it exits", t => {
  const { workers, monitor } = harness(t);
  monitor.start();
  t.mock.timers.tick(TMP_WORKER_STARTUP_MS - 1);
  assert.equal(workers[0].stops, 0);
  t.mock.timers.tick(1);
  assert.equal(workers[0].stops, 1);
  assert.equal(monitor.snapshot().state, "unavailable");
  assert.match(monitor.snapshot().reason, /did not start in time/);
  assert.equal(workers[0].reads, 0, "no sample was ever requested of it");
  workers[0].ready(); // a late ready from the fenced worker is ignored
  assert.equal(workers[0].reads, 0);
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  assert.equal(workers.length, 1, "no replacement while the old thread has not exited");
  workers[0].emit("exit");
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  assert.equal(workers.length, 2);
});

test("a worker error is an explicit unavailable outcome, during start-up and during a sample, and is ignored when idle", t => {
  const startingUp = harness(t);
  startingUp.monitor.start();
  startingUp.workers[0].emit("error", new Error("boom"));
  assert.match(startingUp.monitor.snapshot().reason, /failed to start/);
  assert.equal(startingUp.workers[0].stops, 1);
  const sampling = harness(t);
  sampling.monitor.start();
  sampling.workers[0].ready();
  sampling.workers[0].emit("error", new Error("boom"));
  assert.match(sampling.monitor.snapshot().reason, /scan failed/);
  assert.equal(sampling.workers[0].stops, 1);
  const idle = harness(t);
  idle.monitor.start();
  idle.workers[0].ready();
  idle.workers[0].emit("message", { state: "ok", partial: false, rows: [] });
  idle.workers[0].emit("error", new Error("late"));
  assert.equal(idle.monitor.snapshot().state, "ok", "an error with nothing in flight changes nothing");
  assert.equal(idle.workers[0].stops, 0);
});

test("a worker that exits before it is ready, or during a sample, is reported unavailable", t => {
  const early = harness(t);
  early.monitor.start();
  early.workers[0].emit("exit");
  assert.match(early.monitor.snapshot().reason, /exited before it was ready/);
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  assert.equal(early.workers.length, 2, "the next interval starts a fresh worker");
  const during = harness(t);
  during.monitor.start();
  during.workers[0].ready();
  during.workers[0].emit("exit");
  assert.match(during.monitor.snapshot().reason, /scan stopped/);
});

test("a spawn failure is an explicit unavailable outcome and the next interval tries again", t => {
  let attempts = 0;
  const { monitor } = harness(t, { spawn() { attempts++; throw new Error("cannot spawn"); } });
  monitor.start();
  assert.equal(attempts, 1);
  assert.equal(monitor.snapshot().state, "unavailable");
  assert.match(monitor.snapshot().reason, /could not start/);
  t.mock.timers.tick(TMP_SCAN_INTERVAL_MS);
  assert.equal(attempts, 2, "no stuck state: the failure left no timer or worker behind");
  t.mock.timers.tick(TMP_WORKER_STARTUP_MS * 3);
  assert.equal(attempts, 2, "and no stray timer fires later");
});

test("server shutdown during start-up or during a sample terminates the worker once, publishes nothing more and starts nothing", t => {
  for (const phase of ["starting", "sampling"]) {
    const { workers, monitor } = harness(t);
    monitor.start();
    if (phase === "sampling") workers[0].ready();
    const before = monitor.snapshot();
    monitor.stop();
    monitor.stop(); // idempotent
    assert.equal(workers[0].stops, 1, phase + ": terminated once");
    t.mock.timers.tick(TMP_WORKER_STARTUP_MS + TMP_SCAN_INTERVAL_MS * 2);
    assert.deepEqual(monitor.snapshot().reason, before.reason, phase + ": no late timeout or interval changes the reading");
    assert.equal(workers.length, 1, phase + ": no replacement is started");
    workers[0].emit("exit");
    assert.equal(monitor.snapshot().reason, before.reason, phase + ": the exit publishes nothing");
  }
});

test("real workers: a slow start (longer than the sampling watchdog) and the sample are timed separately, and the sample still succeeds", async t => {
  const { root } = tree(t);
  const directory = join(root, "fixture");
  mkdirSync(directory);
  writeFileSync(join(directory, "file"), Buffer.alloc(4096, 1));
  const startupDelayMs = TMP_SAMPLE_WATCHDOG_MS + 700; // slower to start than a sample may take
  const marks = {};
  const spawned = performance.now();
  const monitor = createTmpConsumers({ spawn() {
    const worker = new Worker(new URL("./fixtures/slow-start-tmp-worker.mjs", import.meta.url), { workerData: { root, budgetMs: 30_000, startupDelayMs } });
    worker.on("message", (value) => {
      if (value?.ready) marks.ready = performance.now();
      else marks.sampled = performance.now();
    });
    return worker;
  } });
  t.after(monitor.stop);
  monitor.start();
  for (let i = 0; i < 600 && monitor.snapshot().state !== "ok"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  const snapshot = monitor.snapshot();
  const timing = { startupMs: Math.round(marks.ready - spawned), sampleMs: Math.round(marks.sampled - marks.ready), sampleWatchdogMs: TMP_SAMPLE_WATCHDOG_MS, startupBoundMs: TMP_WORKER_STARTUP_MS };
  console.log("# timing " + JSON.stringify(timing));
  assert.equal(snapshot.state, "ok", "a start-up longer than the sampling watchdog did not make the sample unavailable");
  assert.deepEqual(snapshot.rows.map((row) => row.name), ["fixture"]);
  assert.ok(timing.startupMs >= startupDelayMs && timing.startupMs < TMP_WORKER_STARTUP_MS, "start-up ran past the sampling watchdog yet inside its own bound: " + timing.startupMs);
  assert.ok(timing.startupMs > TMP_SAMPLE_WATCHDOG_MS, "the old shared 2 s watchdog would have expired during start-up");
  assert.ok(timing.sampleMs < TMP_SAMPLE_WATCHDOG_MS, "the sample itself took " + timing.sampleMs + " ms, measured from ready");
});

test("Host details identifies sampled rankings and marks old samples stale", () => {
  const monitor = { tmpConsumers: { state: "ok", sampledAt: 100, staleAfterMs: 600_000,
    source: "/tmp allocated blocks", partial: true, rows: [{ name: "one", bytes: 1024 }] } };
  const detail = describeHostMonitor(monitor, { receivedAt: 0, now: 600_001 }).at(-1);
  assert.equal(detail.title, "Sampled /tmp directories");
  assert.equal(detail.status, "stale");
  assert.match(detail.lines[0], /Partial scan/);
  assert.equal(detail.lines[1], "one: 1.0 KiB");
});
