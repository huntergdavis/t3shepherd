import assert from "node:assert/strict";
import test from "node:test";
import { createBootstrapTiming } from "../lib/bootstrap-timing.mjs";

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

test("bootstrap timing log line is aggregate-only with counts/percentiles and no identifiers or URLs", () => {
  const logs = [];
  const timing = createBootstrapTiming({ log: (line) => logs.push(line), logEvery: 2, windowSize: 10 });
  const identifier = "thread-abc123";
  const url = "https://example.test/desk/api/bootstrap?session=secret";
  timing.record({ ...sample(), identifier, url, requestId: "req-1", path: "/desk/api/bootstrap" });
  assert.equal(logs.length, 0);
  timing.record(sample({ descriptorBeforeMs: 20.4, readBoundSnapshotTotalMs: 60.5, firstShellChunkMs: 40.2, localProcessingMs: 10.1, serializedBytes: 4096, responseFinishMs: 90.3 }));

  assert.equal(logs.length, 1);
  const line = logs[0];
  assert.match(line, /^\[bootstrap-timing\] count=2 contentEncoding=none /);
  for (const name of [
    "descriptorBeforeMs",
    "readBoundSnapshotTotalMs",
    "firstShellChunkMs",
    "localProcessingMs",
    "serializedBytes",
    "responseFinishMs",
  ]) {
    assert.match(line, new RegExp(`${name}\\{n=2 p50=[^ ]+ p95=[^ ]+ max=[^ ]+\\}`));
  }
  for (const forbidden of [identifier, url, "secret", "req-1", "/desk/api/bootstrap", "thread", "https://"]) {
    assert.equal(line.includes(forbidden), false, `log line leaked ${forbidden}`);
  }

  const after = timing.snapshot();
  assert.equal(after.count, 2);
  assert.equal(after.contentEncoding, "none");
  assert.equal(after.fields.descriptorBeforeMs.samples, 2);
  assert.equal(after.fields.serializedBytes.max, 4096);
});
