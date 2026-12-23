import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RESEND_DELAY_MS, SEND_THREAD_TIMEOUT_MS, SEND_UNKNOWN, runProviderAlarm, sendThreadMessage } from "../lib/provider-alarm.mjs";

// Focused #550: the shared send timeout is 180s, and a send that times out or
// is killed is UNKNOWN, not success: it is persisted, never retried at once,
// and resent exactly once about 15 minutes later, across restarts. Fake
// executable and synthetic report only; no real messages, credentials or
// services.

const START = Date.parse("2026-12-23T00:00:00Z");

async function hangingCli(t) {
  const dir = await mkdtemp(join(tmpdir(), "alarm-550-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-t3.mjs");
  await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n");
  return script;
}

test("sendThreadMessage defaults to 180s, reports UNKNOWN on timeout, failure on nonzero exit", async t => {
  const script = await hangingCli(t);
  assert.equal(SEND_THREAD_TIMEOUT_MS, 180_000);

  const seen = [];
  const started = Date.now();
  const outcome = await sendThreadMessage({
    cli: process.execPath,
    home: "/tmp/fake-home",
    thread: "thread-fixture",
    message: "hello",
    timeout: 200,
    run: (_cli, args, opts, cb) => {
      seen.push({ args, timeout: opts.timeout, killSignal: opts.killSignal });
      return execFile(process.execPath, [script, ...args], opts, cb);
    },
  });
  assert.equal(outcome, SEND_UNKNOWN, "a killed send is ambiguous, not success");
  assert.equal(seen[0].timeout, 200);
  assert.equal(seen[0].killSignal, "SIGKILL");
  assert.deepEqual(seen[0].args.slice(0, 4), ["thread", "send", "--base-dir", "/tmp/fake-home"]);
  assert.ok(Date.now() - started < 5000);

  let defaultTimeout;
  assert.equal(await sendThreadMessage({
    cli: process.execPath,
    thread: "thread-fixture",
    message: "hello",
    run: (_cli, _args, opts, cb) => {
      defaultTimeout = opts.timeout;
      return execFile(process.execPath, ["-e", "process.exit(0)"], opts, cb);
    },
  }), true);
  assert.equal(defaultTimeout, 180_000, "the shared timeout is 180s");

  assert.equal(await sendThreadMessage({
    cli: process.execPath, thread: "thread-fixture", message: "hello", timeout: 5000,
    run: (_cli, _args, opts, cb) => execFile(process.execPath, ["-e", "process.exit(2)"], opts, cb),
  }), false, "a nonzero exit is a definite failure");

  assert.equal(await sendThreadMessage({
    cli: "/nonexistent/fake-t3", thread: "thread-fixture", message: "hello", timeout: 5000,
  }), false, "a missing CLI is a definite failure");
});

function alarmReport(conditions = ["high:weekly"]) {
  return {
    checkedAt: "2026-12-23T00:00:00Z",
    recommendations: { MID: { service: "opencode-go" }, FRONTIER: { service: "codex" } },
    services: [{
      service: "codex", label: "Codex", action: "pause", state: "reported", stale: false,
      capped: conditions.includes("capped"),
      primary: conditions.includes("high:weekly") ? { window: "weekly", u: 0.95 } : { window: "weekly", u: 0.5 },
      windows: [{ name: "weekly", u: conditions.includes("high:weekly") ? 0.95 : 0.5 }],
      short: null, extraWindows: [], ageMs: 1000, sourceKind: "live",
    }],
  };
}

async function alarmEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), "alarm-550-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    statePath: join(dir, "alarm-state.json"),
    env: {
      PROVIDER_PACING_ALARM_STATE: join(dir, "alarm-state.json"),
      PROVIDER_PACING_ALARM_THREAD: "vp-thread",
      PROVIDER_PACING_T3_CLI: process.execPath,
      PROVIDER_PACING_T3_HOME: dir,
    },
  };
}

test("provider alarm: UNKNOWN is persisted, no immediate retry, exactly one resend across restart", async t => {
  const { statePath, env } = await alarmEnv(t);
  const script = await hangingCli(t);
  const sends = [];
  // Each call is a fresh process reading the same state file (restart-safe).
  const unknownSend = ({ thread, message }) => {
    sends.push(message);
    return sendThreadMessage({
      cli: process.execPath, thread, message, timeout: 200,
      run: (_cli, args, opts, cb) => execFile(process.execPath, [script, ...args], opts, cb),
    });
  };
  const run = at => runProviderAlarm({
    env, now: () => at,
    readPacing: async () => alarmReport(),
    readJournal: async () => ({ ok: true, text: "" }),
    send: unknownSend,
  });

  const first = await run(START);
  assert.equal(first.changes.length, 1);
  assert.equal(first.outcome, SEND_UNKNOWN);
  assert.equal(first.delivered, false);
  assert.equal(first.resendPending, true);
  assert.equal(first.resendAt, START + RESEND_DELAY_MS);
  assert.equal(sends.length, 1);
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  assert.deepEqual(saved.conditions.codex, ["high:weekly"]);
  assert.equal(saved.pendingResend.dueAt, START + RESEND_DELAY_MS);

  // No immediate retry, and none 5 minutes later; the alarm is not repeated.
  const early = await run(START + 5 * 60_000);
  assert.equal(early.resendPending, true);
  assert.equal(sends.length, 1);

  // At the due time exactly one resend runs, labelled as possibly repeating.
  const resend = await run(START + RESEND_DELAY_MS);
  assert.equal(resend.resend, true);
  assert.equal(sends.length, 2);
  assert.match(resend.message, /may repeat an earlier alert/i);
  assert.match(sends[1], /Provider usage alarm/);

  // The resend was UNKNOWN too: after that attempt there is no further retry.
  const after = await run(START + RESEND_DELAY_MS + 60 * 60_000);
  assert.equal(after.resendPending, false);
  assert.equal(sends.length, 2);
  const settled = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(settled.pendingResend, undefined);
});

test("provider alarm: a resend after recovery says recovered", async t => {
  const { env } = await alarmEnv(t);
  const sends = [];
  const run = (at, report) => runProviderAlarm({
    env, now: () => at,
    readPacing: async () => report,
    readJournal: async () => ({ ok: true, text: "" }),
    send: async ({ message }) => {
      sends.push(message);
      return sends.length === 1 ? SEND_UNKNOWN : true;
    },
  });

  assert.equal((await run(START, alarmReport(["capped"]))).outcome, SEND_UNKNOWN);
  const resend = await run(START + RESEND_DELAY_MS, alarmReport([]));
  assert.equal(resend.resend, true);
  assert.deepEqual(resend.recovered, ["codex"]);
  assert.match(resend.message, /may repeat an earlier alert/i);
  assert.match(resend.message, /Recovered by 2026-12-23T00:15:00\.000Z: codex back to ok/);
});

test("provider alarm: a clear failure retries on the next run and a success is final", async t => {
  const { statePath, env } = await alarmEnv(t);
  const outcomes = [false, true];
  const sends = [];
  const run = at => runProviderAlarm({
    env, now: () => at,
    readPacing: async () => alarmReport(),
    readJournal: async () => ({ ok: true, text: "" }),
    send: async ({ message }) => { sends.push(message); return outcomes.shift(); },
  });

  const failed = await run(START);
  assert.equal(failed.delivered, false);
  assert.equal(failed.resendPending, false);
  await assert.rejects(readFile(statePath, "utf8"), "a definite failure saves no state, so it retries");

  const delivered = await run(START + 10 * 60_000);
  assert.equal(delivered.delivered, true);
  assert.equal(sends.length, 2);
  assert.equal((await run(START + 20 * 60_000)).changes.length, 0);
  assert.equal(sends.length, 2, "a delivered alarm is final");
});

test("provider alarm: dry run writes nothing and does not send", async t => {
  const { statePath, env } = await alarmEnv(t);
  let sends = 0;
  const result = await runProviderAlarm({
    env, deliver: false, now: () => START,
    readPacing: async () => alarmReport(),
    readJournal: async () => ({ ok: true, text: "" }),
    send: async () => { sends++; return true; },
  });
  assert.equal(result.delivered, false);
  assert.equal(result.changes.length, 1);
  assert.equal(sends, 0);
  await assert.rejects(readFile(statePath, "utf8"));
});
