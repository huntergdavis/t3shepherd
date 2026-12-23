import assert from "node:assert/strict";
import test from "node:test";
import {
  createBootstrapTiming,
  recordBootstrapTiming,
  scheduleBootstrapTimingCheckpoint,
} from "../lib/bootstrap-timing.mjs";

const sample = (overrides = {}) => ({
  descriptorBeforeMs: 12.3,
  readBoundSnapshotTotalMs: 45.6,
  firstShellChunkMs: 30.1,
  localProcessingMs: 8.9,
  serializedBytes: 2048,
  responseFinishMs: 70.2,
  ...overrides,
});

test("bootstrap timing snapshot exposes aggregate timing fields only", () => {
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line), logEvery: 100 });
  const before = timing.snapshot();
  assert.equal(before.count, 0);
  assert.equal(before.contentEncoding, "none");
  for (const name of [
    "descriptorBeforeMs",
    "readBoundSnapshotTotalMs",
    "firstShellChunkMs",
    "localProcessingMs",
    "serializedBytes",
    "responseFinishMs",
  ]) {
    assert.deepEqual(before.fields[name], { samples: 0, p50: null, p95: null, max: null });
  }
  assert.deepEqual(timing.fields, [
    "descriptorBeforeMs",
    "readBoundSnapshotTotalMs",
    "firstShellChunkMs",
    "localProcessingMs",
    "serializedBytes",
    "responseFinishMs",
  ]);
  assert.equal(logs.length, 0);
});

test("record failures, including logger failures, drop only the diagnostic sample", () => {
  const timing = createBootstrapTiming({ log: () => { throw new Error("synthetic log failure"); } });
  assert.doesNotThrow(() => {
    timing.record(sample());
    timing.record(sample());
    timing.record(sample());
  });
  assert.equal(timing.snapshot().count, 3);

  assert.doesNotThrow(() => recordBootstrapTiming({ record() { throw new Error("synthetic record failure"); } }, sample()));
});

test("checkpoint invocation and logger failures stay isolated", () => {
  assert.doesNotThrow(() => scheduleBootstrapTimingCheckpoint({ scheduleCheckpoint() { throw new Error("synthetic checkpoint failure"); } }));

  let callback;
  const timing = createBootstrapTiming({
    log: () => { throw new Error("synthetic checkpoint logger failure"); },
    setTimeout: (fn) => {
      callback = fn;
      return { unref() {} };
    },
  });
  timing.scheduleCheckpoint();
  assert.doesNotThrow(() => callback());
});

test("bootstrap timing emits at samples 3,4,5 then every 20 thereafter; no identifiers", () => {
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line), windowSize: 128 });
  const secret = "thread-abc123";
  const url = "https://example.test/desk/api/bootstrap?session=secret";
  const marker = { requestId: "req-9", path: "/desk/api/bootstrap", token: "Bearer xyz" };

  for (let i = 1; i <= 45; i++) {
    timing.record({ ...sample({ descriptorBeforeMs: i, serializedBytes: 1000 + i }), ...marker, identifier: secret, url });
    const emitted = [3, 4, 5, 25, 45].filter((n) => n <= i).length;
    assert.equal(logs.length, emitted, `unexpected emit count after sample ${i}`);
  }

  assert.deepEqual(
    logs.map((line) => Number(line.match(/count=(\d+)/)[1])),
    [3, 4, 5, 25, 45],
  );
  for (const line of logs) {
    assert.match(line, /^\[bootstrap-timing\] count=\d+ contentEncoding=none /);
    for (const name of [
      "descriptorBeforeMs",
      "readBoundSnapshotTotalMs",
      "firstShellChunkMs",
      "localProcessingMs",
      "serializedBytes",
      "responseFinishMs",
    ]) {
      assert.match(line, new RegExp(`${name}\\{n=\\d+ p50=[^ ]+ p95=[^ ]+ max=[^ ]+\\}`));
    }
    for (const forbidden of [secret, url, "secret", "req-9", "/desk/api/bootstrap", "thread", "https://", "Bearer", "xyz", "token"]) {
      assert.equal(line.includes(forbidden), false, `log line leaked ${forbidden}`);
    }
  }

  const after = timing.snapshot();
  assert.equal(after.count, 45);
  assert.equal(after.contentEncoding, "none");
  assert.equal(after.fields.descriptorBeforeMs.samples, 45);
  assert.equal(after.fields.serializedBytes.max, 1045);
});

const THIRTY_MINUTES = 30 * 60 * 1000;
const checkpointLine = (bucket) => `[bootstrap-timing-checkpoint] bucket=${bucket}`;

test("checkpoint: nothing before scheduling or before the 30 minute deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line) });
  t.mock.timers.tick(THIRTY_MINUTES * 2);
  assert.equal(logs.filter((l) => l.startsWith("[bootstrap-timing-checkpoint]")).length, 0);

  const logs2 = [];
  const timing2 = createBootstrapTiming({ log: (line) => logs2.push(line) });
  timing2.scheduleCheckpoint();
  t.mock.timers.tick(THIRTY_MINUTES - 1);
  assert.equal(logs2.filter((l) => l.startsWith("[bootstrap-timing-checkpoint]")).length, 0);
});

test("checkpoint: timer is unref'd", () => {
  let unrefCalled = false;
  const timer = { unref() { unrefCalled = true; } };
  const timing = createBootstrapTiming({ log: () => {}, setTimeout: () => timer });
  timing.scheduleCheckpoint();
  assert.equal(unrefCalled, true);
});

test("checkpoint: repeated scheduling emits only once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line) });
  timing.scheduleCheckpoint();
  timing.scheduleCheckpoint();
  timing.scheduleCheckpoint();
  t.mock.timers.tick(THIRTY_MINUTES);
  const checkpointLogs = logs.filter((l) => l.startsWith("[bootstrap-timing-checkpoint]"));
  assert.equal(checkpointLogs.length, 1);
  t.mock.timers.tick(THIRTY_MINUTES);
  assert.equal(logs.filter((l) => l.startsWith("[bootstrap-timing-checkpoint]")).length, 1);
});

test("checkpoint: bucket boundaries for 0, 1, 2, 3 and many completed GETs", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sample = (overrides = {}) => ({
    descriptorBeforeMs: 1,
    readBoundSnapshotTotalMs: 2,
    firstShellChunkMs: 3,
    localProcessingMs: 4,
    serializedBytes: 5,
    responseFinishMs: 6,
    ...overrides,
  });
  const cases = [
    [0, "0"],
    [1, "1-2"],
    [2, "1-2"],
    [3, "3+"],
    [10, "3+"],
  ];
  for (const [n, bucket] of cases) {
    const logs = [];
    const timing = createBootstrapTiming({ log: (line) => logs.push(line) });
    for (let i = 0; i < n; i++) timing.record(sample());
    timing.scheduleCheckpoint();
    t.mock.timers.tick(THIRTY_MINUTES);
    const checkpointLogs = logs.filter((l) => l.startsWith("[bootstrap-timing-checkpoint]"));
    assert.equal(checkpointLogs.length, 1, `expected one checkpoint for n=${n}`);
    assert.equal(checkpointLogs[0], checkpointLine(bucket), `wrong bucket for n=${n}`);
  }
});

test("checkpoint: line contains only fixed prefix and bucket", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line) });
  timing.scheduleCheckpoint();
  t.mock.timers.tick(THIRTY_MINUTES);
  const line = logs.find((l) => l.startsWith("[bootstrap-timing-checkpoint]"));
  assert.ok(line);
  assert.match(line, /^\[bootstrap-timing-checkpoint\] bucket=(0|1-2|3\+)$/);
});

test("checkpoint: absent scheduling leaves no line (unknown, not zero)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line) });
  // record some successes but never schedule
  timing.record({ descriptorBeforeMs: 1, readBoundSnapshotTotalMs: 2, firstShellChunkMs: 3, localProcessingMs: 4, serializedBytes: 5, responseFinishMs: 6 });
  t.mock.timers.tick(THIRTY_MINUTES * 3);
  assert.equal(logs.filter((l) => l.startsWith("[bootstrap-timing-checkpoint]")).length, 0);
});
