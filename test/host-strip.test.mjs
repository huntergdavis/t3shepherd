import assert from "node:assert/strict";
import test from "node:test";
import { compactHostMetrics, createHostRefresh, HOST_REFRESH_MS } from "../public/host-strip.js";

test("compact Host metrics report latest CPU, memory and disk use and omit unavailable temperature", () => {
  assert.deepEqual(compactHostMetrics({ history: [{ cpu: 55.7, memory: 48.8 }, {}],
    disk: { total: 300, free: 100 }, temperature: { celsius: 39.6 } }),
  { cpu: "56%", ram: "49%", disk: "67%", temperature: "40°C" });
  assert.deepEqual(compactHostMetrics({ total: 100, free: 80 }), {
    cpu: "—", ram: "20%", disk: "—", temperature: null,
  });
});

test("compact Host starts at 60 seconds, cancels hidden refreshes, and fences stale results", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let visible = true;
  const reads = [], published = [];
  const polling = createHostRefresh({
    visible: () => visible,
    read: signal => new Promise(resolve => reads.push({ signal, resolve })),
    publish: item => published.push(item),
    failed: assert.fail,
  });
  polling.start();
  assert.equal(HOST_REFRESH_MS, 60_000);
  t.mock.timers.tick(59_999);
  assert.equal(reads.length, 0);
  t.mock.timers.tick(1);
  assert.equal(reads.length, 1);
  t.mock.timers.tick(120_000);
  assert.equal(reads.length, 1);
  visible = false;
  polling.visibilityChanged();
  assert.equal(reads[0].signal.aborted, true);
  visible = true;
  polling.visibilityChanged();
  reads[0].resolve("stale");
  await Promise.resolve();
  t.mock.timers.tick(0);
  assert.equal(reads.length, 2);
  reads[1].resolve("current");
  await Promise.resolve();
  assert.deepEqual(published, ["current"]);
  polling.stop();
  t.mock.timers.tick(120_000);
  assert.equal(reads.length, 2);
});

test("a superseded observation requests one prompt replacement without overlapping reads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [], published = [];
  let polling;
  polling = createHostRefresh({
    visible: () => true,
    read: signal => new Promise(resolve => reads.push({ signal, resolve })),
    publish: item => {
      if (item === "superseded") {
        polling.request();
        polling.request();
      } else published.push(item);
    },
    failed: assert.fail,
  });
  polling.visibilityChanged();
  t.mock.timers.tick(0);
  assert.equal(reads.length, 1);
  reads[0].resolve("superseded");
  await Promise.resolve();
  t.mock.timers.tick(0);
  assert.equal(reads.length, 2);
  reads[1].resolve("current");
  await Promise.resolve();
  assert.deepEqual(published, ["current"]);
  polling.stop();
});
