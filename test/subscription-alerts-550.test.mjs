import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESEND_DELAY_MS, SEND_UNKNOWN, sendThreadMessage } from "../lib/provider-alarm.mjs";
import { createSubscriptionAlerts } from "../lib/subscription-alerts.mjs";

// Focused #550: a subscription alert send that times out or is killed is
// UNKNOWN. It is persisted, not retried at once, and resent exactly once about
// 15 minutes later (across a restart), labelled as possibly repeating an
// earlier alert and recovered when the outage has ended. A clear failure
// retries normally; a success is final. Fake clock, synthetic CLI, no sends.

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

async function hangingCli(t) {
  const dir = await mkdtemp(join(tmpdir(), "t3-alert-550-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-t3.mjs");
  await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n");
  return script;
}

function hangingSend(script, messages) {
  return input => {
    messages.push(input.message);
    return sendThreadMessage({
      cli: process.execPath, thread: input.thread, message: input.message, timeout: 200,
      run: (_cli, args, opts, cb) => execFile(process.execPath, [script, ...args], opts, cb),
    });
  };
}

test("#550 subscription alert: timeout is UNKNOWN, no immediate retry, one resend across restart", async t => {
  const f = await fixture(t, "restart"), time = clock(1_800_000_000_000), sends = [];
  const script = await hangingCli(t);
  const options = {
    env: f.env, service: "approval-activity", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: hangingSend(script, sends), log() {},
  };

  let monitor = await createSubscriptionAlerts(options);
  await monitor.startup();
  await monitor.verifiedSnapshot();
  await monitor.disconnected();
  await time.advance(300_001, monitor);
  assert.equal(sends.length, 1, "one UNKNOWN send attempt");
  // No immediate retry: the retry interval passes with nothing sent.
  await time.advance(60_000, monitor);
  assert.equal(sends.length, 1, "UNKNOWN is not retried after retryAfterMs");
  monitor.stop();
  let saved = JSON.parse(await readFile(f.path, "utf8"));
  assert.equal(saved.pendingResend.kind, "outage");
  assert.equal(saved.pendingResend.dueAt, time.now() + RESEND_DELAY_MS - 60_000);

  // Restart in a new process: the single resend is still due once, then final.
  const time2 = clock(time.now());
  monitor = await createSubscriptionAlerts({ ...options, now: time2.now, schedule: time2.schedule, cancel: time2.cancel });
  await monitor.startup();
  await time2.advance(RESEND_DELAY_MS - 61_000, monitor);
  assert.equal(sends.length, 1, "no resend before it is due");
  await time2.advance(1_000, monitor);
  assert.equal(sends.length, 2, "exactly one resend");
  assert.match(sends[1], /may repeat an earlier alert/i);
  await time2.advance(RESEND_DELAY_MS, monitor);
  assert.equal(sends.length, 2, "after the resend attempt there is no further retry");
  monitor.stop();
  saved = JSON.parse(await readFile(f.path, "utf8"));
  assert.equal(saved.pendingResend, undefined);
  assert.equal(saved.pendingOutages, 0);
});

test("#550 subscription alert: the one resend is normal (unlabelled) after a clear failure retry", async t => {
  const f = await fixture(t, "definite"), time = clock(1_800_000_000_000), messages = [];
  const outcomes = [false, true];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy, log() {},
    send: async input => { messages.push(input.message); return outcomes.shift(); },
  });
  await monitor.startup();
  await monitor.verifiedSnapshot();
  await monitor.disconnected();
  await time.advance(300_001, monitor);
  assert.equal(messages.length, 1, "first attempt fails definitely");
  await time.advance(60_000, monitor);
  assert.equal(messages.length, 2, "a clear failure retries normally");
  assert.doesNotMatch(messages[1], /May repeat an earlier alert/);
  const saved = JSON.parse(await readFile(f.path, "utf8"));
  assert.equal(saved.pendingResend, undefined);
  await time.advance(3_600_000, monitor);
  assert.equal(messages.length, 2, "a success is final");
  monitor.stop();
});

test("#550 subscription alert: a successful send is final and schedules nothing", async t => {
  const f = await fixture(t, "success"), time = clock(1_800_000_000_000), messages = [];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy, log() {},
    send: async input => { messages.push(input.message); return true; },
  });
  await monitor.startup();
  await monitor.verifiedSnapshot();
  await monitor.disconnected();
  await time.advance(300_001, monitor);
  assert.equal(messages.length, 1);
  await time.advance(3_600_000, monitor);
  assert.equal(messages.length, 1, "one continuing outage does not repeat");
  monitor.stop();
});

test("#550 subscription alert: 1min blip then 1h healthy then new disconnect alerts (no stale blip)", async t => {
  const f = await fixture(t, "blip"), time = clock(1_800_000_000_000), messages = [];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });
  await monitor.startup();
  await monitor.disconnected();
  await time.advance(60_000, monitor);
  await monitor.verifiedSnapshot();
  assert.equal(messages.length, 0, "blip under threshold must not alert");
  await time.advance(3_600_000, monitor);
  assert.equal(messages.length, 0, "no stale blip message during healthy period");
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
  await time.advance(300_001, monitor);
  assert.equal(attempt, 1);
  assert.equal(messages.length, 0);

  // Recovery happens before retry delivery; report must attribute recovery.
  await monitor.verifiedSnapshot();
  await time.advance(60_000, monitor);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /subscription alert/);
  assert.match(messages[0], /recovered/);
  assert.match(messages[0], /started 20\d\d-.*Z/);
  assert.match(messages[0], /recovered at 20\d\d-.*Z/);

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
  await time.advance(180_001, monitor);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /subscription alert/);
  monitor.stop();
});

test("#550 subscription alert: malformed pending resend state is rejected, never sent", async t => {
  const f = await fixture(t, "bad-resend"), time = clock(1_800_000_000_000), logs = [], messages = [];
  await writeFile(f.path, JSON.stringify({
    version: 1, service: "approval-activity", disconnectedAt: time.now(), outageQueued: false,
    pendingOutages: 1, warnedExpiry: null, pendingExpiry: null,
    pendingResend: { dueAt: -1, kind: "outage" },
  }) + "\n");
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(time.now() + 10 * 86400_000),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; },
    log: line => logs.push(line),
  });
  assert.equal(monitor, null);
  assert.deepEqual(logs, ["Subscription alerts disabled: state unavailable."]);
  assert.equal(messages.length, 0);
  assert.doesNotMatch(logs.join("\n"), /-1|private/);
});

test("#550 subscription alert: an UNKNOWN expiry warning gets one labelled resend", async t => {
  const f = await fixture(t, "expiry"), time = clock(1_800_000_000_000), messages = [];
  const exp = time.now() + 4 * 86400_000;
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(exp),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy, log() {},
    send: async input => { messages.push(input.message); return messages.length === 1 ? SEND_UNKNOWN : true; },
  });
  await monitor.startup();
  await monitor.verifiedSnapshot();
  await time.advance(0, monitor);
  assert.equal(messages.length, 1);
  await time.advance(RESEND_DELAY_MS, monitor);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /may repeat an earlier alert/i);
  assert.match(messages[1], /credential alert/);
  await time.advance(RESEND_DELAY_MS, monitor);
  assert.equal(messages.length, 2);
  monitor.stop();
});
