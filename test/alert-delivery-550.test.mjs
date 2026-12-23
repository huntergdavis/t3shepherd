import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { sendThreadMessage, normalizeSendResult, runProviderAlarm } from "../lib/provider-alarm.mjs";
import { createSubscriptionAlerts } from "../lib/subscription-alerts.mjs";

function token(exp) {
  return Buffer.from(JSON.stringify({ kind: "session", exp })).toString("base64url") + ".sig";
}

function clock(start) {
  let wall = start, monotonic = 0, next = 1;
  const timers = new Map(), delays = [];
  return {
    delays,
    now: () => wall,
    schedule(fn, delay) {
      delays.push(delay);
      const id = next++;
      timers.set(id, { at: monotonic + Math.max(0, delay), fn });
      return id;
    },
    cancel(id) { timers.delete(id); },
    async advance(ms, monitor) {
      const target = monotonic + ms;
      while (true) {
        await monitor.idle();
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        wall += due[1].at - monotonic;
        monotonic = due[1].at;
        due[1].fn();
      }
      wall += target - monotonic;
      monotonic = target;
      await monitor.idle();
    },
  };
}

test("#550 sendThreadMessage timeout is distinct and private", async () => {
  const result = sendThreadMessage({
    cli: "/fixture/t3", home: "/fixture/home", thread: "vp-thread", message: "secret content",
    run(cli, args, options, callback) {
      const err = new Error("Command timed out");
      err.code = "ETIMEDOUT";
      err.killed = true;
      callback(err);
      return { stdin: { on() {}, end() {} } };
    },
  });
  const normalized = await result;
  assert.equal(normalized.outcome, "unknown");
  assert.equal(normalized.reason, "timeout");
  assert.equal(normalized.delivered, false);
  assert.deepEqual(normalizeSendResult(normalized), normalized);
});

test("#550 subscription: accepted then killed suppresses retry/restart duplicate", async t => {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "sub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { env: { T3_SUBSCRIPTION_ALERT_STATE: join(dir, "state.json"), T3_SUBSCRIPTION_ALERT_THREAD: "vp-thread", T3_SUBSCRIPTION_ALERT_CLI: "/fixture/t3", T3_SUBSCRIPTION_ALERT_HOME: "/fixture/home" }, path: join(dir, "state.json") };
  const time = clock(1_800_000_000_000);
  const messages = [];
  let calls = 0;
  const make = () => createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel,
    send: async input => { calls += 1; messages.push(input.message); if (calls === 1) return { delivered: false, outcome: "unknown", reason: "timeout" }; return true; },
    log() {},
  });
  let monitor = await make();
  await monitor.startup();
  await time.advance(300_001, monitor); // queues outage
  await time.advance(0, monitor);
  await time.advance(60_000, monitor); // retry scheduled; suppressed
  monitor.stop();
  // restart
  monitor = await make();
  await monitor.startup();
  await time.advance(0, monitor);
  monitor.stop();
  assert.equal(messages.length, 1, "only one delivery across retry and restart");
});

test("#550 subscription: definite failure retries", async t => {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "sub2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { env: { T3_SUBSCRIPTION_ALERT_STATE: join(dir, "state.json"), T3_SUBSCRIPTION_ALERT_THREAD: "vp-thread", T3_SUBSCRIPTION_ALERT_CLI: "/fixture/t3", T3_SUBSCRIPTION_ALERT_HOME: "/fixture/home" }, path: join(dir, "state.json") };
  const time = clock(1_800_000_000_000);
  const messages = [];
  let calls = 0;
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel,
    send: async input => { calls += 1; messages.push(input.message); return calls === 1 ? false : true; },
    log() {},
  });
  await monitor.startup();
  await time.advance(300_001, monitor);
  await time.advance(0, monitor);
  await time.advance(60_000, monitor);
  await time.advance(0, monitor);
  monitor.stop();
  assert.ok(messages.length >= 2, "definite failure retries");
});

test("#550 subscription: recovered outage message", async t => {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "sub3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { env: { T3_SUBSCRIPTION_ALERT_STATE: join(dir, "state.json"), T3_SUBSCRIPTION_ALERT_THREAD: "vp-thread", T3_SUBSCRIPTION_ALERT_CLI: "/fixture/t3", T3_SUBSCRIPTION_ALERT_HOME: "/fixture/home" }, path: join(dir, "state.json") };
  const time = clock(1_800_000_000_000);
  const messages = [];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel,
    send: async input => { messages.push(input.message); return true; },
    log() {},
  });
  const start = time.now();
  const { writeFileSync } = await import("node:fs");
  await monitor.startup();
  monitor.stop();
  // Pre-seed a recovered-but-undelivered outage.
  writeFileSync(f.path, JSON.stringify({ version: 1, service: "completion-wake", disconnectedAt: start, recoveredAt: start + 1000, outageQueued: true, pendingOutages: 1, outageDeliveryToken: 1, warnedExpiry: null, pendingExpiry: null, deliveryUnknown: false, deliveryUnknownKind: null, deliveryUnknownToken: null }) + "\n");
  const monitor2 = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel,
    send: async input => { messages.push(input.message); return true; },
    log() {},
  });
  await monitor2.startup();
  await time.advance(0, monitor2);
  monitor2.stop();
  assert.ok(messages.some(m => /recovered/i.test(m)), "ended outage says recovered");
});

test("#550 provider alarm: accepted then killed suppresses duplicate", async t => {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "alarm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PROVIDER_PACING_ALARM_STATE: join(dir, "state.json"), PROVIDER_PACING_ALARM_THREAD: "vp-thread", PROVIDER_PACING_T3_CLI: "/fixture/t3", PROVIDER_PACING_T3_HOME: "/fixture/home" };
  const report = { services: [{ service: "codex", label: "Codex", state: "reported", capped: true, windows: [] }] };
  const journal = "";
  const sent = [];
  let calls = 0;
  const send = async delivery => { calls += 1; sent.push(delivery); return calls === 1 ? { delivered: false, outcome: "unknown", reason: "timeout" } : true; };
  const now = Date.now;
  const first = await runProviderAlarm({ env, now, readPacing: async () => report, readJournal: async () => ({ ok: true, text: journal }), send });
  assert.equal(sent.length, 1);
  const second = await runProviderAlarm({ env, now, readPacing: async () => report, readJournal: async () => ({ ok: true, text: journal }), send });
  assert.equal(sent.length, 1, "unknown delivery suppresses immediate duplicate");
});

test("#550 provider alarm: definite failure retries", async t => {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "alarm2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PROVIDER_PACING_ALARM_STATE: join(dir, "state.json"), PROVIDER_PACING_ALARM_THREAD: "vp-thread", PROVIDER_PACING_T3_CLI: "/fixture/t3", PROVIDER_PACING_T3_HOME: "/fixture/home" };
  const report = { services: [{ service: "codex", label: "Codex", state: "reported", capped: true, windows: [] }] };
  const sent = [];
  let calls = 0;
  const send = async delivery => { calls += 1; sent.push(delivery); return calls === 1 ? false : true; };
  const now = Date.now;
  await runProviderAlarm({ env, now, readPacing: async () => report, readJournal: async () => ({ ok: true, text: "" }), send });
  await runProviderAlarm({ env, now, readPacing: async () => report, readJournal: async () => ({ ok: true, text: "" }), send });
  assert.equal(sent.length, 2, "definite failure retries");
});
