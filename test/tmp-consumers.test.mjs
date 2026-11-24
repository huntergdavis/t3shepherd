import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createTmpScanner } from "../lib/tmp-consumers-worker.mjs";
import { createTmpConsumers, TMP_SCAN_INTERVAL_MS } from "../lib/tmp-consumers.mjs";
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
  assert.equal(worker.reads, 1);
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
  t.mock.timers.tick(1999);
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
  assert.equal(workers[1].reads, 1);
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
