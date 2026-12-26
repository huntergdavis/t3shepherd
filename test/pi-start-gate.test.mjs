// #599: scripts/pi-start-gate.sh and extensions/t3-start-ready.js, offline.
// A fake Pi (a small node script) stands in for the real launcher; short
// gate timings stand in for the production defaults.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import t3StartReady from "../extensions/t3-start-ready.js";

const gate = resolve("scripts/pi-start-gate.sh");
// Timing assertions are relative to the configured limits: the gate does not
// act before a limit (millisecond timers; EARLY_MS allows for clock and
// process-start jitter between this process and the gate), and on a loaded
// runner it may act up to SLACK_MS late. The default-timing measurements (75 s
// deadline, 74/76 s boundary, 81.7 s SIGKILL) are separate manual runs
// recorded in docs/pi-start-gate.md.
const EARLY_MS = 1_000, SLACK_MS = 5_000;
const within = (ms, limitMs, label) => assert.ok(ms >= limitMs - EARLY_MS && ms <= limitMs + SLACK_MS,
  `${label}: ${ms} ms, expected ${limitMs - EARLY_MS}..${limitMs + SLACK_MS} ms`);

// The fake Pi records its start, then after FAKE_READY_MS creates the ready
// file as the extension would (never when -1), echoes stdin lines to stdout
// like an RPC peer, and exits when stdin closes. FAKE_IGNORE_TERM makes it
// ignore SIGTERM, like a Pi stuck in synchronous extension loading.
const FAKE = `
const { appendFileSync, closeSync, openSync } = require("node:fs");
const log = process.env.FAKE_LOG;
appendFileSync(log, JSON.stringify({ pid: process.pid, at: Date.now(), args: process.argv.slice(2),
  readyFile: Boolean(process.env.PI_START_GATE_READY_FILE) }) + "\\n");
if (process.env.FAKE_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
const readyMs = Number(process.env.FAKE_READY_MS ?? "0");
if (readyMs >= 0 && process.env.PI_START_GATE_READY_FILE)
  setTimeout(() => {
    appendFileSync(log, JSON.stringify({ pid: process.pid, readyAt: Date.now() }) + "\\n");
    closeSync(openSync(process.env.PI_START_GATE_READY_FILE, "a"));
  }, readyMs);
process.stdout.write(JSON.stringify({ type: "started" }) + "\\n");
process.stdin.on("data", (chunk) => process.stdout.write(chunk));
process.stdin.on("end", () => process.exit(Number(process.env.FAKE_EXIT ?? "0")));
setInterval(() => {}, 1000);
`;

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "pi-start-gate-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fake = join(home, "pi");
  await writeFile(fake, `#!${process.execPath}\n${FAKE}`);
  await chmod(fake, 0o700);
  const extension = join(home, "t3-start-ready.js");
  await writeFile(extension, "// present\n");
  const log = join(home, "fake.log");
  const env = {
    PATH: process.env.PATH, HOME: home, PI_START_GATE_REAL: fake, PI_START_GATE_DIR: join(home, "gate"),
    PI_START_GATE_EXTENSION: extension, PI_START_GATE_SLOTS: "2", PI_START_GATE_WAIT_S: "5",
    PI_START_GATE_READY_S: "8", PI_START_GATE_KILL_GRACE_S: "1", FAKE_LOG: log,
    PI_START_GATE_STATE: join(home, "state"),
  };
  const events = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const starts = async () => (await events()).filter((event) => event.at !== undefined);
  const readies = async () => (await events()).filter((event) => event.readyAt !== undefined);
  const gateLog = () => readFile(join(home, "state", "gate.log"), "utf8").catch(() => "");
  return { home, env, starts, readies, gateLog, extension };
}

// Starts the gate like T3 starts Pi: piped stdio, resolves with exit info.
const T3_ARGS = ["--mode", "rpc", "--extension", "/x/caches/pi-t3-mcp-extension.ts"];
function start(env, args = T3_ARGS, extra = {}) {
  const child = spawn("sh", [gate, ...args], { env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
  const begun = Date.now();
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  // T3 notices a dead Pi when its stdout closes: that is the time measured.
  const closed = once(child.stdout, "close").then(() => Date.now() - begun);
  const exited = once(child, "exit").then(([code, signal]) => ({ code, signal, ms: Date.now() - begun, stdout, stderr }));
  return { child, closed, exited };
}

test("#599: a non-RPC invocation execs Pi directly with its arguments and exit code", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, ["--version"], { FAKE_EXIT: "3" });
  run.child.stdin.end();
  const result = await run.exited;
  assert.equal(result.code, 3);
  const [only] = await f.starts();
  assert.deepEqual(only.args, ["--version"]);
  assert.equal(only.pid, run.child.pid, "exec keeps the PID T3 started");
  assert.equal(only.readyFile, false);
  assert.equal(existsSync(join(f.home, "gate")), false, "no gate state for a non-RPC run");
});

test("#599: an RPC start keeps T3's PID and stdio, and a ready Pi keeps running past the deadline", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, undefined, { FAKE_READY_MS: "200", PI_START_GATE_READY_S: "5" });
  run.child.stdin.write('{"type":"get_state","id":"t3-1"}\n');
  await new Promise((done) => setTimeout(done, 6_500));
  assert.equal(run.child.exitCode, null, "a Pi that reported ready is never stopped");
  run.child.stdin.end();
  const result = await run.exited;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /"started"[\s\S]*"get_state"/, "stdin and stdout reach Pi directly");
  const [only] = await f.starts();
  assert.equal(only.pid, run.child.pid);
  assert.deepEqual(only.args, ["--extension", f.extension, ...T3_ARGS],
    "the readiness extension is added explicitly, first (never after a bare --)");
  assert.equal(only.readyFile, true);
  assert.match(await f.gateLog(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z ready pid=\d+ age=\d+s$/m, "readiness time is logged");
});

test("#599: a start that never reports ready is stopped and T3 sees its stdout close", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, undefined, { FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "3" });
  const closedMs = await run.closed;
  const result = await run.exited;
  assert.equal(result.signal, "SIGTERM");
  within(closedMs, 3_000, "stdout closed after start (deadline 3 s)");
  assert.match(await f.gateLog(), /Z kill: not ready, SIGTERM pid=\d+ age=[34]s$/m);
});

test("#599: a stuck start that ignores SIGTERM is killed after the grace period", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, undefined, { FAKE_READY_MS: "-1", FAKE_IGNORE_TERM: "1", PI_START_GATE_READY_S: "5" });
  const result = await run.exited;
  assert.equal(result.signal, "SIGKILL");
  within(result.ms, 6_000, "killed after start (deadline 5 s + 1 s grace)");
  assert.match(await f.gateLog(), /kill: still running, SIGKILL pid=\d+ age=\d+s/);
});

test("#599: three simultaneous starts with two slots: the third waits until a slot is released", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const runs = [0, 1, 2].map(() => start(f.env, undefined, { FAKE_READY_MS: "4000" }));
  for (let i = 0; (await f.starts()).length < 3; i++) {
    assert.ok(i < 600, "all three start eventually");
    await new Promise((done) => setTimeout(done, 100));
  }
  const starts = (await f.starts()).sort((a, b) => a.at - b.at);
  const firstReady = Math.min(...(await f.readies()).filter((r) => r.pid !== starts[2].pid).map((r) => r.readyAt));
  assert.ok(starts[2].at >= firstReady, "the third Pi starts only after one of the first two reported ready: " +
    (starts[2].at - firstReady) + " ms");
  assert.ok(starts[1].at < firstReady, "the first two start together, without waiting");
  for (const run of runs) run.child.stdin.end();
  for (const run of runs) assert.equal((await run.exited).code, 0);
});

test("#599: with no slot free within the wait, the start fails fast (exit 75) instead of hanging", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const extra = { PI_START_GATE_SLOTS: "1", PI_START_GATE_WAIT_S: "1", FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "6" };
  const holder = start(f.env, undefined, extra);
  await new Promise((done) => setTimeout(done, 300));
  const blocked = start(f.env, undefined, extra);
  const result = await blocked.exited;
  assert.equal(result.code, 75);
  within(result.ms, 1_000, "no-slot exit after the 1 s wait");
  assert.match(result.stderr, /^start gate: no slot after [12]s \(exit 75\)$/m, "after " + result.ms + " ms: " + result.stderr + (await f.gateLog()));
  assert.match(await f.gateLog(), /no-slot exit=75 pid=\d+ age=[12]s/);
  holder.child.stdin.end();
  await holder.exited;
  assert.equal((await f.starts()).length, 1, "the refused start never launched Pi");
});

test("#599: the ready timeout comes from the conf file without a code change; 0 means never stop", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const { PI_START_GATE_READY_S, ...env } = f.env;
  await writeFile(join(f.home, "ready-seconds"), "2\n");
  const conf = start(env, undefined, { PI_START_GATE_CONF: join(f.home, "ready-seconds"), FAKE_READY_MS: "-1" });
  const result = await conf.exited;
  assert.equal(result.signal, "SIGTERM");
  within(result.ms, 2_000, "stopped at the conf file's 2 s");
  await writeFile(join(f.home, "ready-seconds"), "0\n");
  const never = start(env, undefined, { PI_START_GATE_CONF: join(f.home, "ready-seconds"), FAKE_READY_MS: "-1" });
  await new Promise((done) => setTimeout(done, 3_000));
  assert.equal(never.child.exitCode, null, "0 disables stopping");
  never.child.stdin.end();
  assert.equal((await never.exited).code, 0);
});

test("#599: only T3 session starts are gated; a terminal pi or any other invocation runs untouched", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const ungated = [[], ["--mode", "rpc"], ["--mode", "rpc", "--no-session", "--no-extensions"],
    ["--mode", "rpc", "--extension", "/tmp/t3-pi-suggestion-x/suggestion-guard.ts"],
    ["--mode", "rpc", "--extension", "/x/evil-pi-t3-mcp-extension.ts"], ["--mode", "rpc", "--extension", "/x/pi-t3-mcp-extension.ts.bak"],
    ["--extension", "/x/pi-t3-mcp-extension.ts"], ["-p", "hello", "--extension", "/x/pi-t3-mcp-extension.ts"]];
  for (const args of ungated) {
    const run = start(f.env, args, { FAKE_READY_MS: "-1" });
    run.child.stdin.end();
    assert.equal((await run.exited).code, 0, args.join(" "));
    const last = (await f.starts()).at(-1);
    assert.deepEqual(last.args, args, "arguments untouched: " + args.join(" "));
    assert.equal(last.readyFile, false, "ungated: " + args.join(" "));
  }
  assert.equal(existsSync(join(f.home, "gate")), false, "no gate state for ungated runs");
  for (const args of [["--mode", "rpc", "-e", "/x/pi-t3-mcp-extension.ts"], ["--mode=rpc", "--extension=/x/pi-t3-mcp-extension.ts"]]) {
    const run = start(f.env, args, { FAKE_READY_MS: "100" });
    run.child.stdin.end();
    await run.exited;
    const last = (await f.starts()).at(-1);
    assert.equal(last.readyFile, true, "gated: " + args.join(" "));
    assert.deepEqual(last.args, ["--extension", f.extension, ...args]);
  }
});

test("#599: the deadline ends at ready: a Pi ready before it is never stopped, one not ready is", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  // Scaled boundary (deadline 10 s): ready at ~3 s survives well past 10 s, and its watchdog has exited
  // (the only slot is free again); not ready by 10 s is stopped at 10 s.
  const extra = { PI_START_GATE_READY_S: "10", PI_START_GATE_SLOTS: "1" };
  const early = start(f.env, undefined, { ...extra, FAKE_READY_MS: "2000" });
  for (let i = 0; !(await f.gateLog()).includes(" ready "); i++) {
    assert.ok(i < 600, "ready logged");
    await new Promise((done) => setTimeout(done, 100));
  }
  const next = start(f.env, undefined, { ...extra, FAKE_READY_MS: "100" });
  for (let i = 0; (await f.starts()).length < 2; i++) {
    assert.ok(i < 600, "the slot was released at ready");
    await new Promise((done) => setTimeout(done, 100));
  }
  next.child.stdin.end();
  await next.exited;
  await new Promise((done) => setTimeout(done, 9_000));
  assert.equal(early.child.exitCode, null, "still running past the deadline after ready");
  assert.doesNotMatch(await f.gateLog(), /kill/);
  early.child.stdin.end();
  assert.equal((await early.exited).code, 0);
  const late = start(f.env, undefined, { ...extra, FAKE_READY_MS: "14000" });
  const result = await late.exited;
  assert.equal(result.signal, "SIGTERM", "not ready at the deadline: stopped");
  within(result.ms, 10_000, "not ready at the 10 s deadline");
});

test("#599: a start that opens an existing session (--session) is never stopped, only slot-capped", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, [...T3_ARGS, "--session", "/x/old-session.jsonl"], { FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "3" });
  await new Promise((done) => setTimeout(done, 6_000));
  assert.equal(run.child.exitCode, null, "a long resume is not stopped at the deadline");
  assert.match(await f.gateLog(), /slot released at timeout without readiness \(not stopped\)/);
  assert.doesNotMatch(await f.gateLog(), /kill/);
  run.child.stdin.end();
  assert.equal((await run.exited).code, 0);
});

test("#599: a gate killed while waiting for a slot never holds one; the watchdog leaves no defunct child", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const extra = { PI_START_GATE_SLOTS: "1", PI_START_GATE_WAIT_S: "30", PI_START_GATE_READY_S: "30" };
  const holder = start(f.env, undefined, { ...extra, FAKE_READY_MS: "-1" });
  for (let i = 0; (await f.starts()).length < 1; i++) {
    assert.ok(i < 600, "holder started");
    await new Promise((done) => setTimeout(done, 100));
  }
  // The holder's Pi has no defunct child: the watchdog was re-parented away from it.
  const children = (await readFile(`/proc/${holder.child.pid}/task/${holder.child.pid}/children`, "utf8")).trim().split(/\s+/).filter(Boolean);
  for (const child of children) {
    const stat = await readFile(`/proc/${child}/stat`, "utf8").catch(() => "");
    assert.doesNotMatch(stat, /\) Z /, "no zombie child of Pi");
    assert.doesNotMatch(stat, /\(sh\)/, "the watchdog is not Pi's child");
  }
  const waiting = start(f.env, undefined, { ...extra, FAKE_READY_MS: "100" });
  await new Promise((done) => setTimeout(done, 1_000));
  waiting.child.kill("SIGKILL");
  await waiting.exited;
  holder.child.stdin.end();
  await holder.exited;
  // The slot is free for the next start at once: the killed gate's watchdog never took it.
  const next = start(f.env, undefined, { ...extra, FAKE_READY_MS: "100" });
  const begun = Date.now();
  for (let i = 0; (await f.starts()).length < 2; i++) {
    assert.ok(i < 600, "the next start got the slot");
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(Date.now() - begun < 8_000, "next start launched " + (Date.now() - begun) + " ms after the holder ended");
  next.child.stdin.end();
  assert.equal((await next.exited).code, 0);
  assert.equal((await f.starts()).length, 2, "the killed gate never launched Pi");
});

test("#599: fail-open: no usable state directory or no readiness extension never blocks or stops Pi", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const file = join(f.home, "not-a-dir");
  await writeFile(file, "");
  const noDir = start(f.env, undefined, { PI_START_GATE_DIR: join(file, "gate"), FAKE_READY_MS: "-1" });
  noDir.child.stdin.end();
  assert.equal((await noDir.exited).code, 0);
  assert.equal((await f.starts())[0].readyFile, false, "Pi ran ungated");
  // Without the readiness extension file Pi cannot report ready; the gate keeps the slot to the deadline but never stops Pi.
  const noExtension = start(f.env, undefined, { PI_START_GATE_EXTENSION: join(f.home, "absent.js"), FAKE_READY_MS: "-1" });
  await new Promise((done) => setTimeout(done, 4_500));
  assert.equal(noExtension.child.exitCode, null);
  noExtension.child.stdin.end();
  assert.equal((await noExtension.exited).code, 0);
  // PI_START_GATE=off bypasses the gate entirely.
  const off = start(f.env, undefined, { PI_START_GATE: "off" });
  off.child.stdin.end();
  assert.equal((await off.exited).code, 0);
  assert.equal((await f.starts()).at(-1).readyFile, false);
});

test("#599: the t3-start-ready extension signals the first session_start and hides the variable from children", { timeout: 90_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "t3-start-ready-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "ready");
  const handlers = [];
  const pi = { on: (name, handler) => handlers.push([name, handler]) };
  process.env.PI_START_GATE_READY_FILE = file;
  t3StartReady(pi);
  assert.equal(process.env.PI_START_GATE_READY_FILE, undefined, "removed at load");
  assert.deepEqual(handlers.map(([name]) => name), ["session_start"]);
  assert.equal(existsSync(file), false, "nothing before session_start");
  handlers[0][1]({ reason: "startup" });
  assert.equal(existsSync(file), true);
  await rm(file);
  handlers[0][1]({ reason: "new" });
  assert.equal(existsSync(file), false, "only the first session_start signals");
  // Without the variable, or with a relative path, it registers nothing.
  const none = [];
  t3StartReady({ on: (name) => none.push(name) });
  process.env.PI_START_GATE_READY_FILE = "relative/ready";
  t3StartReady({ on: (name) => none.push(name) });
  assert.deepEqual(none, []);
  assert.equal(process.env.PI_START_GATE_READY_FILE, undefined);
});

test("#599: pi-start-gate-check reports OK only while ~/.local/bin/pi points at the gate", { timeout: 30_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "pi-start-gate-check-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const gateFile = join(home, "gate"), launcher = join(home, "launcher"), link = join(home, "bin", "pi"), extension = join(home, "ready.js");
  await mkdir(join(home, "bin"));
  for (const file of [gateFile, launcher, extension]) await writeFile(file, "");
  const check = () => new Promise((done) => {
    const child = spawn("sh", [resolve("scripts/pi-start-gate-check.sh")], { env: { PATH: process.env.PATH, HOME: home,
      PI_START_GATE_LINK: link, PI_START_GATE_TARGET: gateFile, PI_START_GATE_EXTENSION: extension } });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("exit", (code) => done({ code, out }));
  });
  await symlink(gateFile, link);
  assert.deepEqual(await check(), { code: 0, out: `pi-start-gate: OK ${link} -> ${gateFile}\n` });
  await rm(link);
  await symlink(launcher, link);
  const moved = await check();
  assert.equal(moved.code, 1);
  assert.match(moved.out, /^pi-start-gate: ALERT .* -> .*launcher \(expected .*gate; readiness extension present\)$/m);
  await rm(link);
  await symlink(gateFile, link);
  await rm(extension);
  assert.equal((await check()).code, 1, "a missing readiness extension is an alert too");
});
