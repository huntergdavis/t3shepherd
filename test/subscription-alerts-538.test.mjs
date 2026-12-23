import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { startApprovalShellWatcher } from "../lib/approval-shell-watcher.mjs";
import { sendThreadMessage } from "../lib/provider-alarm.mjs";
import { createSubscriptionAlerts, maximumTimerDelayMs } from "../lib/subscription-alerts.mjs";
import { followCompletionShell } from "../completion-shell-wake.mjs";

const settle = () => new Promise(resolve => setImmediate(resolve));

function token(exp, kind = "session", signature = "fixture-signature") {
  return Buffer.from(JSON.stringify({ kind, exp })).toString("base64url") + "." + signature;
}

function issueDisposableSession(cli, root, base, env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("/usr/bin/unshare", ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child",
      cli, "auth", "session", "issue", "--base-dir", base, "--scope", "orchestration:read", "--ttl", "1m", "--token-only"],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", failed = false;
    const refuse = () => {
      if (failed) return;
      failed = true;
      child.kill("SIGKILL");
      rejectPromise(new Error("Disposable T3 session issue failed."));
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      output += chunk;
      if (output.length > 64 * 1024) refuse();
    });
    child.stderr.on("data", () => {});
    child.once("error", refuse);
    child.once("close", code => {
      if (failed) return;
      if (code !== 0) return refuse();
      const bearer = output.trim();
      output = "";
      if (!bearer || bearer.length > 64 * 1024) return refuse();
      resolvePromise(bearer);
    });
  });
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
  const f = fixture(t, name), time = clock(1_800_000_000_000), messages = [];
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let sends = 0;
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity",
    bearerToken: token(time.now() + 4 * 86400_000),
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
  const f = fixture(t, "outage"), time = clock(1_800_000_000_000), messages = [];
  const outcomes = [false, true, true];
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken: token(time.now() + 10 * 86400_000),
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
  const f = fixture(t, "restart"), time = clock(1_800_000_000_000), messages = [];
  const options = {
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 10 * 86400_000),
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

test("#538 bearer expiry warns from the session expiry only, once per renewal including startup", async t => {
  const f = fixture(t, "expiry"), time = clock(1_800_000_000_000), messages = [];
  const exp = time.now() + 4 * 86400_000;
  const make = bearerToken => createSubscriptionAlerts({
    env: f.env, service: "approval-activity", bearerToken,
    now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });

  let monitor = await make(token(exp));
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 1);
  monitor.stop();

  monitor = await make(token(exp));
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 1, "the same expiry does not create a renewal warning");
  monitor.stop();

  monitor = await make(token(exp + 60_000));
  await monitor.startup();
  await time.advance(0, monitor);
  assert.equal(messages.length, 2, "a new exp is a new renewal");
  monitor.stop();

  const serialized = readFileSync(f.path, "utf8");
  assert.doesNotMatch(serialized, /fixture-signature/);
  assert.doesNotMatch(messages.join("\n"), /fixture-signature/);
});

test("#538 malformed or non-session bearers log one sanitized unknown-expiry line while outage alerts continue", async t => {
  const time = clock(1_800_000_000_000);
  const malformed = [
    "", ".signature", "payload.", "one-segment", "one.two.three", "***.signature",
    Buffer.from("not-json").toString("base64url") + ".signature",
    "a".repeat(16 * 1024 + 1) + ".signature",
    token(time.now() + 4 * 86400_000, "access"),
    token(Math.floor((time.now() + 4 * 86400_000) / 1000)),
    token(time.now() + 0.5), token(Number.MAX_SAFE_INTEGER + 1),
    token(Date.UTC(2019, 11, 31, 23, 59, 59, 999)),
    token(Date.UTC(2101, 0, 1)),
  ];
  for (const [index, bearerToken] of malformed.entries()) {
    const f = fixture(t, "unknown-" + index), logs = [], messages = [];
    const monitor = await createSubscriptionAlerts({
      env: f.env, service: "approval-activity", bearerToken,
      now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
      send: async input => { messages.push(input.message); return true; },
      log: line => logs.push(line),
    });
    await monitor.startup();
    await time.advance(300_001, monitor);
    assert.equal(logs.filter(line => line.includes("expiry unknown, no expiry warning")).length, 1);
    assert.equal(messages.length, 1, "unknown expiry must not stop the outage alert");
    assert.match(messages[0], /subscription alert/);
    monitor.stop();
  }
});

test("#538 a real 30-day bearer uses Node-safe timer chunks and warns once at the strict threshold", async t => {
  const f = fixture(t, "long-expiry"), time = clock(1_800_000_000_000), messages = [];
  const exp = time.now() + 30 * 86400_000;
  const warningAt = exp - policy.expiryWarningMs;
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
  const f = fixture(t, "state-failure"), time = clock(1_800_000_000_000), logs = [], messages = [];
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
    bearerToken: token(time.now() + 4 * 86400_000),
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
  assert.doesNotMatch(logs.join("\n") + messages.join("\n"), /private-state-error|private-write-error|fixture-signature/);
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
  assert.equal(observed.options.timeout, 180_000);
  assert.equal(input, "fixed alert");

  const logs = [];
  const failed = error => sendThreadMessage({ cli: "/fixture/t3", thread: "vp", message: "fixed", log: line => logs.push(line),
    run: (_cli, _args, _options, callback) => { queueMicrotask(() => callback(error)); return { stdin: { on() {}, end() {} } }; } });
  assert.equal(await failed({ killed: true, signal: "SIGKILL", code: null }), false);
  assert.equal(await failed({ killed: false, signal: null, code: 7 }), false);
  assert.deepEqual(logs, ["sendThreadMessage: timed out after 180 seconds.", "sendThreadMessage: exited with code 7."]);
});

test("#538 stopping aborts an in-flight independent delivery and schedules no retry", async t => {
  const f = fixture(t, "cancel"), time = clock(1_800_000_000_000);
  let calls = 0, aborted = false;
  const started = Promise.withResolvers();
  const monitor = await createSubscriptionAlerts({
    env: f.env, service: "completion-wake", bearerToken: token(time.now() + 4 * 86400_000),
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

const nativeCli = process.env.T3_SUBSCRIPTION_ALERT_TEST_CLI;
const nativeRoot = process.env.T3_SUBSCRIPTION_ALERT_TEST_ROOT;
const nativeRequested = nativeCli !== undefined || nativeRoot !== undefined;

test("#538 pinned T3 issues a short-lived session that triggers the expiry alert through a stub sender",
  { skip: nativeRequested ? false : "Set T3_SUBSCRIPTION_ALERT_TEST_CLI and T3_SUBSCRIPTION_ALERT_TEST_ROOT." }, async t => {
    assert.ok(nativeCli && isAbsolute(nativeCli), "The opt-in T3 CLI must be an absolute path.");
    assert.ok(nativeRoot && isAbsolute(nativeRoot), "The opt-in scratch root must be an absolute path.");
    const scratchRoot = resolve(nativeRoot), directory = mkdtempSync(join(scratchRoot, "subscription-alert-cli-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const paths = Object.fromEntries(["home", "tmp", "config", "data", "state", "cache", "runtime", "base"]
      .map(name => [name, join(directory, name)]));
    for (const path of Object.values(paths)) mkdirSync(path, { mode: 0o700 });
    const isolatedEnv = {
      HOME: paths.home, TMPDIR: paths.tmp, XDG_CONFIG_HOME: paths.config, XDG_DATA_HOME: paths.data,
      XDG_STATE_HOME: paths.state, XDG_CACHE_HOME: paths.cache, XDG_RUNTIME_DIR: paths.runtime,
      PATH: "/usr/bin:/bin",
    };
    const bearerToken = await issueDisposableSession(nativeCli, directory, paths.base, isolatedEnv);
    const time = clock(Date.now()), logs = [], messages = [];
    const monitor = await createSubscriptionAlerts({
      env: {
        T3_SUBSCRIPTION_ALERT_STATE: join(directory, "alert-state.json"),
        T3_SUBSCRIPTION_ALERT_THREAD: "fixture-recipient",
        T3_SUBSCRIPTION_ALERT_CLI: nativeCli,
        T3_SUBSCRIPTION_ALERT_HOME: paths.base,
      },
      service: "approval-activity", bearerToken,
      now: time.now, schedule: time.schedule, cancel: time.cancel, policy,
      send: async input => { messages.push(input.message); return true; },
      log: line => logs.push(line),
    });
    await monitor.startup();
    await time.advance(0, monitor);
    assert.equal(messages.length, 1, "the issued short-lived session must schedule an expiry alert");
    assert.match(messages[0], /credential alert/);
    assert.equal(logs.some(line => line.includes("expiry unknown")), false);
    monitor.stop();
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
