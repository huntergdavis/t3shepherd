import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runProviderAlarm, sendThreadMessage } from "../lib/provider-alarm.mjs";
import { cachedProviderPacing } from "../lib/provider-pacing.mjs";

const MINUTE = 60_000;
const service = (state, used = 10, observedAt = "2026-12-23T08:00:00.000Z") => state === "reported" ? {
  service: "antigravity-gemini", label: "Antigravity Gemini", state, action: used >= 85 ? "reserve-only" : "under pace",
  observedAt, ageMs: 0, windows: [{ name: "weekly", window: "weekly", u: used / 100, stale: false }],
} : { service: "antigravity-gemini", label: "Antigravity Gemini", state: "unavailable", action: "unavailable" };
const report = row => ({ checkedAt: "2026-12-23T08:00:00.000Z", services: [row], recommendations: {} });

async function alarmFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "provider-alarm-558-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-23T08:00:00Z"), row = service("reported"), messages = [], delivery = true;
  const env = { PROVIDER_PACING_ALARM_STATE: join(dir, "state.json"), PROVIDER_PACING_ALARM_THREAD: "vp-fixture",
    PROVIDER_PACING_T3_CLI: "/fixture/t3" };
  const run = () => runProviderAlarm({ env, now: () => clock, readPacing: async () => report(row),
    readJournal: async () => ({ ok: true, text: "" }), send: async ({ message }) => { messages.push(message); return delivery; } });
  await run();
  messages = [];
  return { run, set: value => { row = value; }, advance: ms => { clock += ms; }, deliver: value => { delivery = value; },
    messages: () => messages, state: () => readFile(env.PROVIDER_PACING_ALARM_STATE, "utf8").then(JSON.parse) };
}

test("#558 Antigravity flapping every 11 minutes for three hours sends no message and keeps the last delivered state", async t => {
  const f = await alarmFixture(t);
  for (let elapsed = 0; elapsed < 3 * 60; elapsed += 11) {
    f.set(service("unavailable"));
    await f.run();
    f.advance(5 * MINUTE);
    f.set(service("reported"));
    await f.run();
    f.advance(6 * MINUTE);
  }
  assert.deepEqual(f.messages(), []);
  assert.deepEqual((await f.state()).conditions["antigravity-gemini"] ?? [], []);
});

test("#558 a full hour outage sends unavailable once, then one recovery; a shorter outage sends neither", async t => {
  const f = await alarmFixture(t);
  f.set(service("unavailable"));
  await f.run();
  f.advance(59 * MINUTE);
  await f.run();
  f.set(service("reported"));
  await f.run();
  assert.equal(f.messages().length, 0, "unavailable to ok is silent when unavailable was never sent");

  f.set(service("unavailable"));
  await f.run();
  f.advance(61 * MINUTE);
  await f.run();
  assert.match(f.messages()[0], /ok -> unavailable/);
  f.set(service("reported"));
  await f.run();
  assert.match(f.messages()[1], /unavailable -> ok/);
  assert.equal(f.messages().length, 2);
});

test("#558 quota conditions remain immediate and independent of availability debounce", async t => {
  const f = await alarmFixture(t);
  f.set(service("reported", 85));
  await f.run();
  f.set(service("reported", 95));
  await f.run();
  assert.equal(f.messages().length, 1, "the already-alarmed same window stays silent at 95%");

  f.set({ ...service("unavailable"), quotaRefusal: { resetsAt: "2026-12-24T08:00:00.000Z" } });
  await f.run();
  assert.equal(f.messages().length, 2, "a new quota refusal is immediate during an unreadable sample");
  assert.match(f.messages()[1], /high:weekly -> capped, quota-refusal/);
});

test("#558 availability age is counted from the last good reading", async t => {
  const f = await alarmFixture(t);
  f.advance(30 * MINUTE);
  f.set(service("reported"));
  await f.run();
  f.advance(61 * MINUTE);
  f.set(service("unavailable"));
  await f.run();
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0], /ok -> unavailable/);
});

test("#558 failed recovery delivery followed by a bad reading does not announce a false recovery", async t => {
  const f = await alarmFixture(t);
  f.set(service("unavailable"));
  f.advance(61 * MINUTE);
  await f.run();
  f.deliver(false);
  f.set(service("reported"));
  await f.run();
  assert.match(f.messages()[1], /unavailable -> ok/);
  f.set(service("unavailable"));
  await f.run();
  assert.equal(f.messages().length, 2, "the next failed sample preserves the delivered unavailable state");
  assert.deepEqual((await f.state()).conditions["antigravity-gemini"], ["unavailable"]);
});

test("#558 cached pacing stays nonblocking and preserves the last good Antigravity reading with its true age", async () => {
  let clock = Date.parse("2026-12-23T08:00:00Z"), reads = 0, release;
  const good = { service: "antigravity-gemini", label: "Antigravity Gemini", tiers: ["FRONTIER"], provenance: "fixture",
    state: "reported", observedAt: new Date(clock).toISOString(), windows: [
      { window: "weekly", kind: "long", usedPercent: 10, resetsAt: "2026-12-30T08:00:00Z" },
    ] };
  const cache = cachedProviderPacing(() => new Promise(resolve => { reads++; release = resolve; }), () => clock, MINUTE);
  const first = cache();
  await new Promise(resolve => setImmediate(resolve));
  release([good]);
  const initial = (await first)();
  assert.equal(initial.services[0].ageMs, 0);

  clock += MINUTE;
  const refreshing = (await cache())();
  assert.equal(refreshing.refreshing, true);
  assert.equal(refreshing.services[0].ageMs, MINUTE);
  assert.equal(reads, 2);
  release([{ ...good, state: "unavailable", reason: "synthetic timeout", windows: undefined }]);
  await new Promise(resolve => setImmediate(resolve));
  clock += 10 * MINUTE;
  const retained = (await cache())();
  assert.equal(retained.services[0].state, "reported");
  assert.equal(retained.services[0].ageMs, 11 * MINUTE);
});

test("#550 sendThreadMessage uses 180 seconds and logs timeout separately from exit code", async t => {
  const calls = [], logs = [];
  const invoke = error => sendThreadMessage({ cli: "/fixture/t3", thread: "vp", message: "synthetic", log: line => logs.push(line),
    run: (_cli, _args, options, callback) => {
      calls.push(options);
      queueMicrotask(() => callback(error));
      return { stdin: { on() {}, end() {} } };
    } });
  assert.equal(await invoke({ killed: true, signal: "SIGKILL", code: null }), false);
  assert.equal(await invoke({ killed: false, signal: null, code: 7 }), false);
  assert.deepEqual(calls.map(call => call.timeout), [180_000, 180_000]);
  assert.deepEqual(logs, ["sendThreadMessage: timed out after 180 seconds.", "sendThreadMessage: exited with code 7."]);
});
