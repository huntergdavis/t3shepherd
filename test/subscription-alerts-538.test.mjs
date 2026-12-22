import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApprovalShellWatcher } from "../lib/approval-shell-watcher.mjs";
import { sendThreadMessage } from "../lib/provider-alarm.mjs";
import { createSubscriptionAlerts, maximumTimerDelayMs } from "../lib/subscription-alerts.mjs";
import { followCompletionShell } from "../completion-shell-wake.mjs";

const settle = () => new Promise(resolve => setImmediate(resolve));

function token(exp, marker = "fixture-secret") {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  return encode({ alg: "none" }) + "." + encode({ exp, marker }) + ".fixture-signature";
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

function fixture(t, name) {
  const directory = mkdtempSync(join(tmpdir(), "t3-alert-" + name + "-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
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

async function slowDeliveryLifecycle(t, name, outageMs, queuedMs) {
  const f = fixture(t, name), time = clock(700_000_000), messages = [];
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let sends = 0;
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity",
    bearerToken: token(Math.floor(time.now() / 1000) + 4 * 86400),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy, log() {},
    send: async input => {
      messages.push(input.message);
      if (++sends === 1) {
        started.resolve();
        await release.promise;
      }
      return true;
    },
  });
  await monitor.startup();
  await monitor.verifiedSnapshot();
  const delivery = time.advance(0, monitor);
  await started.promise;
  const disconnected = monitor.disconnected();
  time.shiftWall(outageMs);
  const recovered = monitor.verifiedSnapshot();
  time.shiftWall(queuedMs);
  release.resolve();
  await delivery;
  await Promise.all([disconnected, recovered]);
  await time.advance(0, monitor);
  monitor.stop();
  return messages;
}

test("#538 outage alert crosses five minutes once, retains failed delivery, and resets after a snapshot", async t => {
  const f = fixture(t, "outage"), time = clock(1_000_000), messages = [];
  const outcomes = [false, true, true];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(Math.floor(time.now() / 1000) + 10 * 86400),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return outcomes.shift(); }, log() {},
  });
  await monitor.startup();
  await time.advance(300_000, monitor);
  assert.equal(messages.length, 0, "the threshold is strictly greater than five minutes");
  await time.advance(1, monitor);
  assert.equal(messages.length, 1);
  await time.advance(59_999, monitor);
  assert.equal(messages.length, 1);
  await time.advance(1, monitor);
  assert.equal(messages.length, 2, "a failed send remains pending");
  assert.equal(messages[0], messages[1]);
  assert.doesNotMatch(messages[0], /fixture-secret|fixture-signature|vp-thread/);

  await monitor.verifiedSnapshot();
  await monitor.disconnected();
  await time.advance(300_001, monitor);
  assert.equal(messages.length, 3, "a later outage gets one new alert");
  await time.advance(300_001, monitor);
  assert.equal(messages.length, 3, "one continuing outage does not repeat");
  monitor.stop();
});

test("#538 a slow CLI send cannot hide an outage that recovered after five minutes", async t => {
  const messages = await slowDeliveryLifecycle(t, "slow-missed", 330_001, 120_000);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /credential alert/);
  assert.match(messages[1], /subscription alert/);
});

test("#538 a slow CLI send cannot create an outage when recovery arrived before five minutes", async t => {
  const messages = await slowDeliveryLifecycle(t, "slow-false", 270_000, 180_000);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /credential alert/);
});

test("#538 outage age and pending dedup survive a process restart in private bounded state", async t => {
  const f = fixture(t, "restart"), time = clock(2_000_000), messages = [];
  const options = {
    env: f.env, service: "completion-wake", bearerToken: token(Math.floor(time.now() / 1000) + 10 * 86400),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  };
  let monitor = await createSubscriptionAlerts(options);
  await monitor.startup();
  await time.advance(120_000, monitor);
  monitor.stop();

  monitor = await createSubscriptionAlerts(options);
  await monitor.startup();
  await time.advance(180_001, monitor);
  assert.equal(messages.length, 1, "restart preserves the original disconnected time");
  monitor.stop();
  const saved = JSON.parse(readFileSync(f.path, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), [
    "disconnectedAt", "outageQueued", "pendingExpiry", "pendingOutages", "service", "version", "warnedExpiry",
  ]);
  assert.ok(saved.pendingOutages >= 0 && saved.pendingOutages <= 1_000_000);
});

test("#538 bearer expiry warns from exp only, once per renewal including startup", async t => {
  const f = fixture(t, "expiry"), time = clock(3_000_000), messages = [];
  const exp = Math.floor(time.now() / 1000) + 4 * 86400;
  const make = bearerToken => createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken,
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });

  let monitor = await make(token(exp, "first-private-claim"));
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 1);
  monitor.stop();

  monitor = await make(token(exp, "changed-non-exp-claim"));
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 1, "non-exp claims do not create a renewal warning");
  monitor.stop();

  monitor = await make(token(exp + 60, "second-private-claim"));
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 2, "a new exp is a new renewal");
  monitor.stop();

  const serialized = readFileSync(f.path, "utf8");
  assert.doesNotMatch(serialized, /first-private-claim|changed-non-exp-claim|second-private-claim|fixture-signature/);
  assert.doesNotMatch(messages.join("\n"), /first-private-claim|changed-non-exp-claim|second-private-claim|fixture-signature/);
});

test("#538 a real 30-day bearer uses Node-safe timer chunks and warns once at the strict threshold", async t => {
  const f = fixture(t, "long-expiry"), time = clock(5_000_000), messages = [];
  const exp = Math.floor(time.now() / 1000) + 30 * 86400;
  const warningAt = exp * 1000 - policy.expiryWarningMs;
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(exp),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });
  await monitor.startup();
  await monitor.verifiedSnapshot();
  time.shiftWall(-2 * 60 * 60_000);
  await time.advance(maximumTimerDelayMs, monitor);
  assert.equal(messages.length, 0);
  assert.ok(time.delays.every(delay => Number.isSafeInteger(delay) && delay >= 0 && delay <= maximumTimerDelayMs));

  const untilThreshold = warningAt - time.now();
  assert.ok(untilThreshold > 0);
  await time.advance(untilThreshold, monitor);
  assert.equal(messages.length, 0, "exactly five days remaining does not warn");
  await time.advance(1, monitor);
  assert.equal(messages.length, 1);
  await time.advance(10 * 86400_000, monitor);
  assert.equal(messages.length, 1, "one renewal produces one warning");
  monitor.stop();
});

test("#538 optional config and state failures are sanitized and never block core startup or alert delivery", async t => {
  const f = fixture(t, "state-failure"), time = clock(6_000_000), logs = [], messages = [];
  const invalid = await createSubscriptionAlerts({
    env: { T3_SUBSCRIPTION_ALERT_STATE: f.path }, service: "approval-activity", bearerToken: token(1),
    log: line => logs.push(line),
  });
  assert.equal(invalid, null);

  const unreadable = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(1),
    loadState: async () => { throw new Error("private-state-error"); },
    log: line => logs.push(line),
  });
  assert.equal(unreadable, null);

  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity",
    bearerToken: token(Math.floor(time.now() / 1000) + 4 * 86400, "private-claim"),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    saveState: async () => { throw new Error("private-write-error"); },
    send: async input => { messages.push(input.message); return true; },
    log: line => logs.push(line),
  });
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 1, "a failed state write does not discard an already-safe alert");
  await time.advance(60_000, monitor);
  assert.equal(messages.length, 1);
  assert.deepEqual(new Set(logs), new Set([
    "Subscription alerts disabled: invalid configuration.",
    "Subscription alerts disabled: state unavailable.",
    "Subscription alert state write unavailable.",
  ]));
  assert.doesNotMatch(logs.join("\n") + messages.join("\n"), /private-state-error|private-write-error|private-claim/);
  monitor.stop();
});

test("#538 independent CLI delivery keeps the message on stdin and carries cancellation", async () => {
  const controller = new AbortController();
  let observed, input;
  const delivered = sendThreadMessage({
    cli: "/fixture/t3", home: "/fixture/home", thread: "vp-thread", message: "fixed alert", signal: controller.signal,
    run(cli, args, options, callback) {
      observed = { cli, args, options };
      return { stdin: { on() {}, end(value) { input = value; callback(null); } } };
    },
  });
  assert.equal(await delivered, true);
  assert.equal(observed.cli, "/fixture/t3");
  assert.deepEqual(observed.args, ["thread", "send", "--base-dir", "/fixture/home", "vp-thread", "-"]);
  assert.equal(observed.options.signal, controller.signal);
  assert.equal(input, "fixed alert");
});

test("#538 stopping aborts an in-flight independent delivery and schedules no retry", async t => {
  const f = fixture(t, "cancel"), time = clock(4_000_000);
  let calls = 0, aborted = false;
  const started = Promise.withResolvers();
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(Math.floor(time.now() / 1000) + 4 * 86400),
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy, log() {},
    send: ({ signal }) => new Promise(resolve => {
      calls += 1;
      started.resolve();
      signal.addEventListener("abort", () => { aborted = true; resolve(false); }, { once: true });
    }),
  });
  await monitor.startup();
  const delivery = time.advance(0, monitor);
  await started.promise;
  assert.equal(calls, 1);
  monitor.stop();
  await delivery;
  await time.advance(600_000, monitor);
  assert.equal(aborted, true);
  assert.equal(calls, 1);
});

test("#538 approval and completion subscriptions expose startup, verified snapshot, and disconnect callbacks", async t => {
  const approvalEvents = [];
  const watcher = startApprovalShellWatcher({
    poller: { async check() { return { recorded: 0, unavailable: 0 }; }, stop() {} },
    log() {},
    onStartup: () => approvalEvents.push("startup"),
    onVerifiedSnapshot: () => approvalEvents.push("snapshot"),
    onDisconnect: () => approvalEvents.push("disconnect"),
    subscribe: async onItems => {
      onItems([{ kind: "snapshot", snapshot: { snapshotSequence: 1, projects: [], threads: [] } }]);
      throw new Error("synthetic disconnect");
    },
  });
  await settle();
  watcher.stop();
  assert.deepEqual(approvalEvents, ["startup", "snapshot", "disconnect"]);

  const completionEvents = [], stop = new AbortController();
  const wake = {
    checkReadbacks: async () => {}, reset() {}, ingest: async () => {}, sweep: async () => {},
    report() {}, recheck: async () => {}, stop() {}, idle: async () => {},
  };
  await followCompletionShell({
    wake, signal: stop.signal, log() {},
    onStartup: () => completionEvents.push("startup"),
    onVerifiedSnapshot: () => completionEvents.push("snapshot"),
    onDisconnect: () => { completionEvents.push("disconnect"); stop.abort(); },
    subscribe: async onItems => {
      onItems([{ kind: "snapshot", snapshot: { snapshotSequence: 1, projects: [], threads: [] } }]);
      throw new Error("synthetic disconnect");
    },
  });
  assert.deepEqual(completionEvents, ["startup", "snapshot", "disconnect"]);
});
