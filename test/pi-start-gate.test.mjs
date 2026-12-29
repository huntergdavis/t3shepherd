// #599: scripts/pi-start-gate.sh, its check script and extensions/t3-start-ready.js,
// offline. A fake Pi (an explicit CommonJS file behind a sh shim, so the repo's
// "type": "module" never applies) stands in for the real launcher; every
// fixture lives in a fresh os.tmpdir() directory; short gate timings stand in
// for the production defaults.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import t3StartReady from "../extensions/t3-start-ready.js";

const gate = resolve("scripts/pi-start-gate.sh");
const T3_EXTENSION = "/x/caches/pi-t3-mcp-extension.ts";
const T3_ARGS = ["--mode", "rpc", "--extension", T3_EXTENSION];
// Timing assertions are relative to the configured limits: the gate does not
// act before a limit (monotonic millisecond timers; EARLY_MS allows for
// process-start skew between this test and the gate), and on a loaded runner
// it may act up to SLACK_MS late. Default-timing measurements are manual runs
// recorded in docs/pi-start-gate.md.
const EARLY_MS = 1_000, SLACK_MS = 5_000;
const within = (ms, limitMs, label) => assert.ok(ms >= limitMs - EARLY_MS && ms <= limitMs + SLACK_MS,
  `${label}: ${ms} ms, expected ${limitMs - EARLY_MS}..${limitMs + SLACK_MS} ms`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, label, ms = 60_000) {
  for (const end = Date.now() + ms; !(await check());) {
    assert.ok(Date.now() < end, label);
    await sleep(100);
  }
}

// The fake Pi logs its start and arguments, claims readiness (as the hook
// would) FAKE_READY_MS after its own exec (never when -1), echoes stdin to
// stdout like an RPC peer, and exits when stdin closes. FAKE_IGNORE_TERM
// ignores SIGTERM, like a Pi stuck in synchronous extension loading.
const FAKE = `
const { appendFileSync, mkdirSync, readFileSync } = require("node:fs");
const log = process.env.FAKE_LOG;
appendFileSync(log, JSON.stringify({ pid: process.pid, at: Date.now(), args: process.argv.slice(2),
  claim: Boolean(process.env.PI_START_GATE_READY_CLAIM), t3env: Boolean(process.env.T3_PI_MCP_EXTENSION_PATH) }) + "\\n");
if (process.env.FAKE_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
const btime = Number(/^btime (\\d+)/m.exec(readFileSync("/proc/stat", "utf8"))[1]);
const ticks = Number(readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ")[19]);
const readyMs = Number(process.env.FAKE_READY_MS ?? "0");
if (readyMs >= 0 && process.env.PI_START_GATE_READY_CLAIM)
  setTimeout(() => {
    let won = true;
    try { mkdirSync(process.env.PI_START_GATE_READY_CLAIM); } catch { won = false; }
    appendFileSync(log, JSON.stringify({ pid: process.pid, readyAt: Date.now(), won }) + "\\n");
  }, Math.max(0, btime * 1000 + ticks * 10 + readyMs - Date.now()));
process.stdout.write(JSON.stringify({ type: "started" }) + "\\n");
process.stderr.write("fake-pi-stderr\\n");
process.stdin.on("data", (chunk) => process.stdout.write(chunk));
process.stdin.on("end", () => process.exit(Number(process.env.FAKE_EXIT ?? "0")));
setInterval(() => {}, 1000);
`;

async function setup(t, { verified = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), "pi-start-gate-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "fake.cjs"), FAKE);
  const fake = join(home, "pi");
  await writeFile(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(home, "fake.cjs")}" "$@"\n`);
  await chmod(fake, 0o700);
  const state = join(home, "state"), piRoot = join(home, "pi-install");
  await mkdir(state, { mode: 0o700 });
  await chmod(state, 0o700);
  await mkdir(piRoot);
  await writeFile(join(piRoot, "current-version"), "1.11.0\n");
  await writeFile(join(state, "t3-start-ready.js"), "// hook\n");
  if (verified) await writeFile(join(state, "hook-verified"), "1.11.0\n");
  const log = join(home, "fake.log");
  const env = {
    PATH: process.env.PATH, HOME: home, PI_START_GATE_REAL: fake, PI_START_GATE_DIR: join(home, "run"), PI_START_GATE_STATE: state,
    PI_START_GATE_PI_ROOT: piRoot, PI_START_GATE_READY_S: "8", PI_START_GATE_KILL_GRACE_S: "1", FAKE_LOG: log,
    T3_PI_MCP_EXTENSION_PATH: T3_EXTENSION,
  };
  const events = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const starts = async () => (await events()).filter((event) => event.at !== undefined);
  const readies = async () => (await events()).filter((event) => event.readyAt !== undefined);
  const gateLog = () => readFile(join(state, "gate.log"), "utf8").catch(() => "");
  const hook = join(state, "t3-start-ready.js");
  return { home, env, state, starts, readies, gateLog, hook };
}

// Starts the gate like T3 starts Pi: piped stdio, resolves with exit info.
function start(env, args = T3_ARGS, extra = {}) {
  const child = spawn("sh", [gate, ...args], { env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
  const begun = Date.now();
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  // T3 notices a dead Pi when its stdout closes: that is the time measured.
  const closed = once(child.stdout, "close").then(() => Date.now() - begun);
  const exited = once(child, "close").then(([code, signal]) => ({ code, signal, ms: Date.now() - begun, stdout, stderr }));
  return { child, closed, exited };
}

test("#599: only T3 session starts are gated; a terminal pi or any other invocation runs untouched", { timeout: 120_000 }, async t => {
  const f = await setup(t);
  const { T3_PI_MCP_EXTENSION_PATH, ...human } = f.env;
  const cases = [
    [human, []], [human, ["--version"]], [human, ["--mode", "rpc"]],
    // A human `pi --mode rpc` naming the same extension, but without T3's environment: ungated.
    [human, T3_ARGS],
    // T3's environment and argument must agree.
    [{ ...f.env, T3_PI_MCP_EXTENSION_PATH: "/other/pi-t3-mcp-extension.ts" }, T3_ARGS],
    // T3's extension-less launches (prompt suggestions) carry no marker.
    [f.env, ["--mode", "rpc", "--no-session", "--no-extensions"]],
    [f.env, ["--mode", "rpc", "--extension", "/tmp/t3-pi-suggestion-x/suggestion-guard.ts"]],
    [{ ...f.env, T3_PI_MCP_EXTENSION_PATH: "/x/evil-pi-t3-mcp-extension.ts" }, ["--mode", "rpc", "--extension", "/x/evil-pi-t3-mcp-extension.ts"]],
    [f.env, ["-p", "hello", "--extension", T3_EXTENSION]],
  ];
  for (const [env, args] of cases) {
    const run = start(env, args, { FAKE_READY_MS: "-1", FAKE_EXIT: "3" });
    run.child.stdin.end();
    assert.equal((await run.exited).code, 3, args.join(" "));
    const last = (await f.starts()).at(-1);
    assert.deepEqual(last.args, args, "arguments untouched: " + args.join(" "));
    assert.equal(last.claim, false, "ungated: " + args.join(" "));
    assert.equal(last.pid, run.child.pid, "exec keeps the PID");
  }
  assert.equal(existsSync(join(f.home, "run")), false, "no gate state for ungated runs");
  assert.equal(await f.gateLog(), "", "ungated runs log nothing");
  for (const args of [["--mode", "rpc", "-e", T3_EXTENSION], ["--mode=rpc", `--extension=${T3_EXTENSION}`]]) {
    const run = start(f.env, args, { FAKE_READY_MS: "100" });
    run.child.stdin.end();
    await run.exited;
    const last = (await f.starts()).at(-1);
    assert.equal(last.claim, true, "gated: " + args.join(" "));
    assert.deepEqual(last.args, ["--extension", f.hook, ...args], "the hook goes first, never after a bare --");
  }
});

test("#599: a T3 start keeps its PID and stdio, logs readiness, and a ready Pi is never stopped", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, undefined, { FAKE_READY_MS: "200", PI_START_GATE_READY_S: "4" });
  run.child.stdin.write('{"type":"get_state","id":"t3-1"}\n');
  await until(async () => (await f.gateLog()).includes(" ready "), "ready logged");
  await sleep(6_000);
  assert.equal(run.child.exitCode, null, "still running past the deadline after ready");
  run.child.stdin.end();
  const result = await run.exited;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /"started"[\s\S]*"get_state"/, "stdin and stdout reach Pi directly");
  assert.match(result.stderr, /fake-pi-stderr/, "Pi's stderr reaches T3 too");
  const [only] = await f.starts();
  assert.equal(only.pid, run.child.pid);
  assert.deepEqual(only.args, ["--extension", f.hook, ...T3_ARGS]);
  assert.match(await f.gateLog(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z ready pid=\d+ age=\d+s$/m);
  assert.doesNotMatch(await f.gateLog(), /kill/);
});

test("#599: no hook, or a hook not verified for the running Pi version, bypasses the gate entirely", { timeout: 90_000 }, async t => {
  for (const variant of ["unverified", "upgraded", "missing"]) {
    const f = await setup(t, { verified: variant !== "unverified" });
    if (variant === "upgraded") await writeFile(join(f.env.PI_START_GATE_PI_ROOT, "current-version"), "1.12.0\n");
    if (variant === "missing") await rm(f.hook);
    const runs = [0, 1, 2].map(() => start(f.env, undefined, { FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "2", PI_START_GATE_SLOTS: "1" }));
    await until(async () => (await f.starts()).length === 3, variant + ": all three start at once, uncapped");
    await sleep(4_000);
    for (const run of runs) assert.equal(run.child.exitCode, null, variant + ": never stopped");
    for (const event of await f.starts()) {
      assert.deepEqual(event.args, T3_ARGS, variant + ": arguments untouched");
      assert.equal(event.claim, false);
    }
    assert.match(await f.gateLog(), /bypass: readiness hook not verified/);
    for (const run of runs) run.child.stdin.end();
    for (const run of runs) assert.equal((await run.exited).code, 0);
  }
});

test("#599: a fresh start that never reports ready is stopped at the deadline; a SIGTERM-deaf one gets SIGKILL", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const run = start(f.env, undefined, { FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "3" });
  within(await run.closed, 3_000, "stdout closed (deadline 3 s)");
  assert.equal((await run.exited).signal, "SIGTERM");
  assert.match(await f.gateLog(), /Z kill: not ready, SIGTERM pid=\d+ age=\d+s$/m);
  const deaf = start(f.env, undefined, { FAKE_READY_MS: "-1", FAKE_IGNORE_TERM: "1", PI_START_GATE_READY_S: "5" });
  const result = await deaf.exited;
  assert.equal(result.signal, "SIGKILL");
  within(result.ms, 6_000, "killed (deadline 5 s + 1 s grace)");
  assert.match(await f.gateLog(), /kill: still running, SIGKILL pid=\d+ age=\d+s/);
});

test("#599: the deadline ends at ready (scaled 74/76 s boundary at 10 s), and ready vs timeout is decided once", { timeout: 120_000 }, async t => {
  const f = await setup(t);
  const extra = { PI_START_GATE_READY_S: "10" };
  const early = start(f.env, undefined, { ...extra, FAKE_READY_MS: "9000" });
  const late = start(f.env, undefined, { ...extra, FAKE_READY_MS: "11000" });
  const lateResult = await late.exited;
  assert.equal(lateResult.signal, "SIGTERM", "ready after the deadline: stopped");
  within(lateResult.ms, 10_000, "stopped at the 10 s deadline");
  await sleep(3_000);
  assert.equal(early.child.exitCode, null, "ready 1 s before the deadline: never stopped");
  early.child.stdin.end();
  assert.equal((await early.exited).code, 0);
  // The late Pi's own claim lost to the timeout's: exactly one side won.
  const lateReady = (await f.readies()).find((event) => event.pid === late.child.pid);
  if (lateReady) assert.equal(lateReady.won, false);
  // Readiness right at the deadline, several times: never both "ready" and a kill for one Pi.
  const runs = [0, 1, 2, 3].map(() => start(f.env, undefined, { PI_START_GATE_READY_S: "3", FAKE_READY_MS: "3000" }));
  await sleep(6_000);
  for (const run of runs) {
    const pid = run.child.pid;
    const lines = (await f.gateLog()).split("\n").filter((line) => line.includes(` pid=${pid} `));
    const ready = lines.some((line) => / ready /.test(line)), killed = lines.some((line) => /kill/.test(line));
    assert.ok(ready !== killed, `pid ${pid}: exactly one of ready and kill: ${lines.join(" | ")}`);
    const claimed = (await f.readies()).find((event) => event.pid === pid);
    if (killed && claimed) assert.equal(claimed.won, false, "a killed Pi never won the readiness claim");
    run.child.stdin.end();
    await run.exited;
  }
});

test("#599: a start that opens an existing session is never stopped, only capped", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  for (const flag of [["--session", "/x/old-session.jsonl"], ["--continue"], ["--fork", "/x/s.jsonl"]]) {
    const run = start(f.env, [...T3_ARGS, ...flag], { FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "2" });
    await sleep(4_000);
    assert.equal(run.child.exitCode, null, flag.join(" ") + ": not stopped at the deadline");
    run.child.stdin.end();
    assert.equal((await run.exited).code, 0);
  }
  assert.match(await f.gateLog(), /not ready at the deadline \(not stopped\)/);
  assert.doesNotMatch(await f.gateLog(), /kill/);
});

test("#599: the ready timeout comes from the conf file; 0 never stops; non-numeric settings fall back to defaults", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const { PI_START_GATE_READY_S, ...env } = f.env;
  const conf = join(f.home, "ready-seconds");
  await writeFile(conf, "2\n");
  const short = start(env, undefined, { PI_START_GATE_CONF: conf, FAKE_READY_MS: "-1" });
  const result = await short.exited;
  assert.equal(result.signal, "SIGTERM");
  within(result.ms, 2_000, "stopped at the conf file's 2 s");
  await writeFile(conf, "0\n");
  const never = start(env, undefined, { PI_START_GATE_CONF: conf, FAKE_READY_MS: "-1" });
  await sleep(3_000);
  assert.equal(never.child.exitCode, null, "0 disables stopping");
  never.child.stdin.end();
  await never.exited;
  // Garbage values: default slots (no cap), default 75 s timeout (not stopped within 3 s), default grace.
  const odd = [0, 1, 2].map(() => start(env, undefined, { PI_START_GATE_CONF: join(f.home, "absent"), PI_START_GATE_READY_S: "soon",
    PI_START_GATE_SLOTS: "-1", PI_START_GATE_KILL_GRACE_S: "x", FAKE_READY_MS: "-1" }));
  await until(async () => (await f.starts()).length === 5, "garbage slot count does not cap");
  await sleep(3_000);
  for (const run of odd) assert.equal(run.child.exitCode, null);
  for (const run of odd) run.child.stdin.end();
  for (const run of odd) await run.exited;
});

test("#599: the optional cap: three starts with two slots, the third waits for a ready slot; no slot ends in exit 75", { timeout: 120_000 }, async t => {
  const f = await setup(t);
  const runs = [0, 1, 2].map(() => start(f.env, undefined, { PI_START_GATE_SLOTS: "2", FAKE_READY_MS: "4000" }));
  await until(async () => (await f.starts()).length === 3, "all three start eventually");
  const starts = (await f.starts()).sort((a, b) => a.at - b.at);
  const firstReady = Math.min(...(await f.readies()).filter((r) => r.pid !== starts[2].pid).map((r) => r.readyAt));
  assert.ok(starts[2].at >= firstReady, "the third Pi starts only after a slot is released at ready");
  for (const run of runs) run.child.stdin.end();
  for (const run of runs) assert.equal((await run.exited).code, 0);
  const extra = { PI_START_GATE_SLOTS: "1", PI_START_GATE_WAIT_S: "2", FAKE_READY_MS: "-1", PI_START_GATE_READY_S: "8" };
  const holder = start(f.env, undefined, extra);
  await until(async () => (await f.starts()).length === 4, "holder started");
  const blocked = start(f.env, undefined, extra);
  const result = await blocked.exited;
  assert.equal(result.code, 75);
  within(result.ms, 2_000, "no-slot exit after the 2 s wait");
  assert.match(result.stderr, /^start gate: no slot after \d+s \(exit 75\)$/m);
  assert.match(await f.gateLog(), /no-slot exit=75 pid=\d+ age=\d+s/);
  holder.child.stdin.end();
  await holder.exited;
  assert.equal((await f.starts()).length, 4, "the refused start never launched Pi");
});

test("#599: fail-open: a flock error, a non-private state directory or a symlinked run directory exec Pi ungated", { timeout: 90_000 }, async t => {
  const f = await setup(t);
  const bin = join(f.home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "flock"), "#!/bin/sh\nexit 2\n");
  await chmod(join(bin, "flock"), 0o700);
  const broken = start(f.env, undefined, { PATH: `${bin}:${process.env.PATH}`, PI_START_GATE_SLOTS: "2", FAKE_READY_MS: "-1" });
  await until(async () => (await f.starts()).length === 1, "Pi runs despite the flock error");
  broken.child.stdin.end();
  assert.equal((await broken.exited).code, 0);
  assert.match(await f.gateLog(), /bypass: flock failed \(2\)/);
  const open = join(f.home, "open-state");
  await mkdir(open);
  await chmod(open, 0o755);
  const loose = start(f.env, undefined, { PI_START_GATE_STATE: open, FAKE_READY_MS: "-1" });
  loose.child.stdin.end();
  await loose.exited;
  assert.equal((await f.starts()).at(-1).claim, false, "0755 state directory: ungated");
  const target = join(f.home, "elsewhere");
  await mkdir(target, { mode: 0o700 });
  await symlink(target, join(f.home, "linked-run"));
  const linked = start(f.env, undefined, { PI_START_GATE_DIR: join(f.home, "linked-run"), FAKE_READY_MS: "-1" });
  linked.child.stdin.end();
  await linked.exited;
  assert.equal((await f.starts()).at(-1).claim, false, "symlinked run directory: ungated");
  const off = start(f.env, undefined, { PI_START_GATE: "off" });
  off.child.stdin.end();
  await off.exited;
  assert.equal((await f.starts()).at(-1).claim, false, "PI_START_GATE=off: ungated");
});

test("#599: a gate killed while waiting, or crashing before exec, leaves no slot, helper or defunct child", { timeout: 120_000 }, async t => {
  const f = await setup(t);
  const extra = { PI_START_GATE_SLOTS: "1", PI_START_GATE_WAIT_S: "30", PI_START_GATE_READY_S: "30" };
  const holder = start(f.env, undefined, { ...extra, FAKE_READY_MS: "-1" });
  await until(async () => (await f.starts()).length === 1, "holder started");
  const children = (await readFile(`/proc/${holder.child.pid}/task/${holder.child.pid}/children`, "utf8")).trim().split(/\s+/).filter(Boolean);
  for (const child of children) assert.doesNotMatch(await readFile(`/proc/${child}/stat`, "utf8").catch(() => ""), /\((sh|dash|bash)\)|\) Z /,
    "the watchdog is not Pi's child, and Pi has no defunct child");
  const waiting = start(f.env, undefined, { ...extra, FAKE_READY_MS: "100" });
  await sleep(1_000);
  waiting.child.kill("SIGKILL");
  await waiting.exited;
  holder.child.stdin.end();
  await holder.exited;
  // A start whose exec fails after taking the slot (missing launcher): its watchdog must not keep the slot.
  const crash = start(f.env, undefined, { ...extra, PI_START_GATE_REAL: join(f.home, "missing-pi") });
  assert.notEqual((await crash.exited).code, 0);
  const next = start(f.env, undefined, { ...extra, FAKE_READY_MS: "100" });
  const begun = Date.now();
  await until(async () => (await f.starts()).length === 2, "the next start gets the slot");
  assert.ok(Date.now() - begun < 10_000, "slot free " + (Date.now() - begun) + " ms after");
  next.child.stdin.end();
  assert.equal((await next.exited).code, 0);
  assert.equal((await f.starts()).length, 2, "the killed and crashed gates never launched Pi");
  await sleep(1_500);
  assert.deepEqual((await readdir(join(f.home, "run"))).filter((name) => name.startsWith("ready.")), [], "no stale claim");
});

test("#599: the t3-start-ready hook claims readiness once, atomically, and hides its variable", async t => {
  const home = await mkdtemp(join(tmpdir(), "t3-start-ready-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const claim = join(home, "ready");
  const handlers = [];
  process.env.PI_START_GATE_READY_CLAIM = claim;
  t3StartReady({ on: (name, handler) => handlers.push([name, handler]) });
  assert.equal(process.env.PI_START_GATE_READY_CLAIM, undefined, "removed at load");
  assert.deepEqual(handlers.map(([name]) => name), ["session_start"]);
  assert.equal(existsSync(claim), false, "nothing before session_start");
  handlers[0][1]({ reason: "startup" });
  assert.equal(existsSync(claim), true);
  await rm(claim, { recursive: true });
  handlers[0][1]({ reason: "new" });
  assert.equal(existsSync(claim), false, "only the first session_start claims");
  // A claim already taken (the watchdog's timeout won) is left alone, without throwing.
  const taken = join(home, "taken");
  await mkdir(taken);
  const later = [];
  process.env.PI_START_GATE_READY_CLAIM = taken;
  t3StartReady({ on: (name, handler) => later.push(handler) });
  later[0]({ reason: "startup" });
  const none = [];
  t3StartReady({ on: (name) => none.push(name) });
  process.env.PI_START_GATE_READY_CLAIM = "relative/ready";
  t3StartReady({ on: (name) => none.push(name) });
  assert.deepEqual(none, []);
});

test("#599: pi-start-gate-check reports OK only while the link points at the gate and the hook is verified", { timeout: 30_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "pi-start-gate-check-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const gateFile = join(home, "gate"), launcher = join(home, "launcher"), link = join(home, "bin", "pi"), state = join(home, "state");
  const piRoot = join(home, "pi-install");
  for (const dir of [join(home, "bin"), state, piRoot]) await mkdir(dir);
  for (const file of [gateFile, launcher, join(state, "t3-start-ready.js")]) await writeFile(file, "");
  await writeFile(join(piRoot, "current-version"), "1.11.0\n");
  await writeFile(join(state, "hook-verified"), "1.11.0\n");
  const check = () => new Promise((done) => {
    const child = spawn("sh", [resolve("scripts/pi-start-gate-check.sh")], { env: { PATH: process.env.PATH, HOME: home,
      PI_START_GATE_LINK: link, PI_START_GATE_TARGET: gateFile, PI_START_GATE_STATE: state, PI_START_GATE_PI_ROOT: piRoot } });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("exit", (code) => done({ code, out }));
  });
  await symlink(gateFile, link);
  assert.deepEqual(await check(), { code: 0, out: `pi-start-gate: OK ${link} -> ${gateFile}, hook verified for Pi 1.11.0\n` });
  await writeFile(join(piRoot, "current-version"), "1.12.0\n");
  const upgraded = await check();
  assert.equal(upgraded.code, 1);
  assert.match(upgraded.out, /ALERT hook verified for Pi '1.11.0', running Pi '1.12.0'/);
  await writeFile(join(piRoot, "current-version"), "1.11.0\n");
  await rm(link);
  await symlink(launcher, link);
  const moved = await check();
  assert.equal(moved.code, 1);
  assert.match(moved.out, /ALERT .* -> .*launcher, expected .*gate/);
});
