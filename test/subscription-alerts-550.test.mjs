import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendThreadMessage } from "../lib/provider-alarm.mjs";
import { createSubscriptionAlerts } from "../lib/subscription-alerts.mjs";

function token(exp, kind = "session", signature = "fixture-signature") {
  return Buffer.from(JSON.stringify({ kind, exp })).toString("base64url") + "." + signature;
}

function clock(start) {
  let wall = start, monotonic = 0, next = 1;
  const timers = new Map(), delays = [];
  return {
    delays,
    now: () => wall,
    shiftWall(ms) { wall += ms; },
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

async function fixture(t, name) {
  const directory = await mkdtemp(join(tmpdir(), "t3-alert-550-" + name + "-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    path: join(directory, "state.json"),
    env: {
      T3_SUBSCRIPTION_ALERT_STATE: join(directory, "state.json"),
      T3_SUBSCRIPTION_ALERT_THREAD: "vp-thread",
      T3_SUBSCRIPTION_ALERT_CLI: "/fixture/t3",
      T3_SUBSCRIPTION_ALERT_HOME: "/fixture/home",
    },
  };
}

const policy = { outageAfterMs: 300_000, expiryWarningMs: 432_000_000, retryAfterMs: 60_000 };

test("#550 subscription alert: ambiguous timeout (hanging fake CLI) does not resend after restart", async t => {
  const f = await fixture(t, "restart"), time = clock(1_800_000_000_000);
  const messages = [];
  const dir = await mkdtemp(join(tmpdir(), "t3-alert-550-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-t3.mjs");
  await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n");

  let sends = 0;
  const hangingSend = async (input) => {
    sends++;
    messages.push(input.message);
    // Real sendThreadMessage path with a fake executable that accepts then hangs.
    return sendThreadMessage({
      cli: process.execPath,
      home: input.home,
      thread: input.thread,
      message: input.message,
      signal: input.signal,
      timeout: 200,
      run: (_cli, args, opts, cb) => execFile(process.execPath, [script, ...args], opts, cb),
    });
  };

  // First process: outage becomes due, delivery times out ambiguously.
  let monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: hangingSend, log() {},
  });
  await monitor.startup();
  await time.advance(300_001, monitor);
  assert.equal(sends, 1, "one ambiguous send attempt");
  assert.match(messages[0], /subscription alert/);
  monitor.stop();

  // Restart: same state file, same outage still unresolved in time window.
  const time2 = clock(time.now());
  const monitor2 = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(time2.now() + 10 * 86400_000),
    now: time2.now, schedule: time2.schedule, cancel: time2.cancel, policy,
    send: hangingSend, log() {},
  });
  await monitor2.startup();
  await time2.advance(120_000, monitor2);
  assert.equal(sends, 1, "no resend after restart for the same ambiguous outage");
  monitor2.stop();

  const saved = JSON.parse(await readFile(f.path, "utf8"));
  assert.equal(saved.pendingOutages, 0);
});

test("#550 subscription alert: 1min blip then 1h healthy then new disconnect alerts (no stale blip)", async t => {
  const f = await fixture(t, "blip"), time = clock(1_800_000_000_000), messages = [];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });
  await monitor.startup();
  // 1 minute blip: disconnect then recover before 5 minute threshold.
  await monitor.disconnected();
  await time.advance(60_000, monitor);
  await monitor.verifiedSnapshot();
  assert.equal(messages.length, 0, "blip under threshold must not alert");

  // 1 hour healthy.
  await time.advance(3_600_000, monitor);
  assert.equal(messages.length, 0, "no stale blip message during healthy period");

  // New disconnect (distinct incident) must alert.
  await monitor.disconnected();
  await time.advance(300_001, monitor);
  assert.equal(messages.length, 1, "distinct new incident must alert");
  assert.match(messages[0], /subscription alert/);
  assert.doesNotMatch(messages[0], /recovered/);
  monitor.stop();
});

test("#550 subscription alert: recovered wording only when reporting the same outage after recovery", async t => {
  const f = await fixture(t, "recovered"), time = clock(1_800_000_000_000);
  const messages = [];
  let attempt = 0;
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity",
    bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy, log() {},
    send: async input => {
      attempt++;
      if (attempt === 1) return false; // definite failure; retry keeps outage pending
      messages.push(input.message);
      return true;
    },
  });
  await monitor.startup();
  await monitor.verifiedSnapshot();
  await monitor.disconnected();
  await time.advance(300_001, monitor); // outage queued, first delivery fails
  assert.equal(attempt, 1);
  assert.equal(messages.length, 0);

  // Recovery happens before retry delivery; report must attribute recovery.
  await monitor.verifiedSnapshot();
  await time.advance(60_000, monitor); // retryAfterMs
  assert.equal(messages.length, 1);
  assert.match(messages[0], /subscription alert/);
  assert.match(messages[0], /recovered/);
  assert.match(messages[0], /started 20\d\d-.*Z/);
  assert.match(messages[0], /recovered at 20\d\d-.*Z/);

  // Distinct new incident after healthy period must alert normally.
  await time.advance(3_600_000, monitor);
  await monitor.disconnected();
  await time.advance(300_001, monitor);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /subscription alert/);
  assert.doesNotMatch(messages[1], /recovered/);
  monitor.stop();
});

test("#550 subscription alert: legacy state without recovery attribution still loads", async t => {
  const f = await fixture(t, "legacy"), time = clock(1_800_000_000_000), messages = [];
  // Legacy v1 state: no outageStartedAt/outageRecoveredAt keys.
  await writeFile(f.path, JSON.stringify({
    version: 1,
    service: "completion-wake",
    disconnectedAt: time.now() - 120_000,
    outageQueued: false,
    pendingOutages: 0,
    warnedExpiry: null,
    pendingExpiry: null,
  }) + "\n");

  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });
  await monitor.startup();
  await time.advance(180_001, monitor); // remaining time to cross 5 min
  assert.equal(messages.length, 1);
  assert.match(messages[0], /subscription alert/);
  monitor.stop();
});
