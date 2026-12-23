import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SEND_THREAD_TIMEOUT_MS, runProviderAlarm, sendThreadMessage } from "../lib/provider-alarm.mjs";

// Focused #550: shared send timeout is 180s. The fake CLI accepts stdin then
// hangs; the short test timeout proves sendThreadMessage bounds elapsed time
// instead of waiting forever. No real messages, credentials, or services.
test("sendThreadMessage defaults to 180s and bounds a hanging fake CLI (ambiguous timeout, no resend)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "alarm-550-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-t3.mjs");
  await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n");

  assert.equal(SEND_THREAD_TIMEOUT_MS, 180_000);

  const seen = [];
  const started = Date.now();
  const delivered = await sendThreadMessage({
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
  const elapsed = Date.now() - started;

  // Ambiguous timeout: CLI may have accepted before kill, so suppress resend.
  assert.equal(delivered, true);
  assert.equal(seen[0].timeout, 200);
  assert.equal(seen[0].killSignal, "SIGKILL");
  assert.deepEqual(seen[0].args.slice(0, 4), ["thread", "send", "--base-dir", "/tmp/fake-home"]);
  assert.ok(elapsed < 5000, `expected kill near timeout, got ${elapsed}ms`);

  // Default timeout is the shared 180s constant.
  let defaultTimeout;
  await sendThreadMessage({
    cli: process.execPath,
    thread: "thread-fixture",
    message: "hello",
    run: (_cli, _args, opts, cb) => {
      defaultTimeout = opts.timeout;
      return execFile(process.execPath, ["-e", "process.exit(0)"], opts, cb);
    },
  });
  assert.equal(defaultTimeout, 180_000);
});

test("sendThreadMessage reports success when the fake CLI exits 0", async () => {
  const delivered = await sendThreadMessage({
    cli: process.execPath,
    thread: "thread-fixture",
    message: "hello",
    timeout: 5000,
    run: (_cli, _args, opts, cb) => execFile(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end',()=>process.exit(0));"], opts, cb),
  });
  assert.equal(delivered, true);
});

test("sendThreadMessage reports definite failure for a nonzero exit (retry allowed)", async () => {
  const delivered = await sendThreadMessage({
    cli: process.execPath,
    thread: "thread-fixture",
    message: "hello",
    timeout: 5000,
    run: (_cli, _args, opts, cb) => execFile(process.execPath, ["-e", "process.exit(2)"], opts, cb),
  });
  assert.equal(delivered, false);
});

function alarmReport() {
  return {
    checkedAt: "2026-12-23T00:00:00Z",
    recommendations: { MID: { service: "opencode-go" }, FRONTIER: { service: "codex" } },
    services: [{
      service: "codex", label: "Codex", action: "pause", state: "reported", stale: false, capped: false,
      primary: { window: "weekly", u: 0.95 }, windows: [{ name: "weekly", u: 0.95 }],
      short: null, extraWindows: [], ageMs: 1000, sourceKind: "live",
    }],
  };
}

test("provider alarm: ambiguous timeout saves state so restart does not resend the same outage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "alarm-550-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-t3.mjs");
  await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n");
  const statePath = join(dir, "alarm-state.json");
  const env = {
    PROVIDER_PACING_ALARM_STATE: statePath,
    PROVIDER_PACING_ALARM_THREAD: "vp-thread",
    PROVIDER_PACING_T3_CLI: process.execPath,
    PROVIDER_PACING_T3_HOME: dir,
  };
  let sends = 0;
  const hangingSend = ({ cli, home, thread, message, signal, timeout }) => {
    sends++;
    return sendThreadMessage({
      cli, home, thread, message, signal, timeout: 200,
      run: (_cli, args, opts, cb) => execFile(process.execPath, [script, ...args], opts, cb),
    });
  };

  // First run: ambiguous timeout. Must not cause an immediate duplicate retry
  // and must persist state so a restart does not resend the same incident.
  const first = await runProviderAlarm({
    env, now: () => Date.parse("2026-12-23T00:00:00Z"),
    readPacing: async () => alarmReport(),
    readJournal: async () => ({ ok: true, text: "" }),
    send: hangingSend,
  });
  assert.equal(first.configured, true);
  assert.equal(first.changes.length, 1);
  assert.equal(first.delivered, true, "ambiguous timeout is treated as no-resend");
  assert.equal(sends, 1);
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  assert.deepEqual(saved.conditions.codex, ["high:weekly"]);

  // Restart/new run with the same incident: no resend.
  const second = await runProviderAlarm({
    env, now: () => Date.parse("2026-12-23T00:05:00Z"),
    readPacing: async () => alarmReport(),
    readJournal: async () => ({ ok: true, text: "" }),
    send: hangingSend,
  });
  assert.equal(second.changes.length, 0);
  assert.equal(second.delivered, false);
  assert.equal(sends, 1, "no resend after restart for the same ambiguous outage");
});

test("provider alarm: dry run writes nothing and does not send", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "alarm-550-dryrun-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "alarm-state.json");
  const env = {
    PROVIDER_PACING_ALARM_STATE: statePath,
    PROVIDER_PACING_ALARM_THREAD: "vp-thread",
    PROVIDER_PACING_T3_CLI: process.execPath,
    PROVIDER_PACING_T3_HOME: dir,
  };
  let sends = 0;
  const result = await runProviderAlarm({
    env, deliver: false, now: () => Date.parse("2026-12-23T00:00:00Z"),
    readPacing: async () => alarmReport(),
    readJournal: async () => ({ ok: true, text: "" }),
    send: async () => { sends++; return true; },
  });
  assert.equal(result.delivered, false);
  assert.equal(result.changes.length, 1);
  assert.equal(sends, 0);
  await assert.rejects(readFile(statePath, "utf8"));
});
