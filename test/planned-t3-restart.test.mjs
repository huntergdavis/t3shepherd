import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildRestartMessage, exitCodes, plannedRestartPolicy, runPlannedRestart } from "../lib/planned-t3-restart.mjs";
import { checkHelperStateFiles, helperSpecs, readDescriptorVersion, readHelperStates, readRunningTurns, resolveVpThread, runSwitchCheck, saveRunRecord } from "../lib/planned-t3-restart-host.mjs";
import { main, plannedRestartConfig } from "../scripts/planned-t3-restart.mjs";
import { acquireRestartLock, restartLockPath } from "../lib/t3-restart-interlock.mjs";

const minute = 60_000;
const busy = [{ threadId: "t-1", title: "Writer lane", projectId: "p-1" }, { threadId: "t-2", title: "Reviewer", projectId: "p-2" }];

// A fake world with a manual clock. Every effect is recorded so each branch can be asserted.
function world(overrides = {}) {
  const log = [];
  let clock = Date.parse("2026-12-25T17:00:00Z");
  const state = { runningReads: [[]], switchReads: ["detached"], versions: ["0.1.17"], helperRounds: [[]], ...overrides.state };
  const nth = (list, index) => list[Math.min(index, list.length - 1)];
  const counters = { running: 0, sw: 0, version: 0, helper: 0 };
  const deps = {
    now: () => clock,
    sleep: async ms => { log.push(["sleep", ms]); clock += ms; },
    readRunning: async () => { const value = nth(state.runningReads, counters.running++); if (value instanceof Error) throw value; return value; },
    readSwitch: async () => nth(state.switchReads, counters.sw++),
    readVersion: async () => { const value = nth(state.versions, counters.version++); if (value instanceof Error) throw value; return value; },
    restart: async () => { log.push(["restart", clock]); if (state.restartFails) throw new Error("boom"); },
    unitFailed: async () => state.unitFailed === true,
    helperStates: async since => { log.push(["helpers", since]); return nth(state.helperRounds, counters.helper++); },
    resolveVp: async () => { if (state.vpFails) throw new Error("none"); return "vp-thread"; },
    send: async (thread, message) => { log.push(["send", thread, message]); return state.sendOk !== false; },
    saveRecord: async record => { log.push(["record", record.code]); },
    ...overrides.deps,
  };
  return { deps, log, state, counters, clock: () => clock };
}
const okHelpers = helperSpecs.map(({ name }) => ({ name, ok: true }));
const sends = log => log.filter(entry => entry[0] === "send");
const restarts = log => log.filter(entry => entry[0] === "restart");

test("idle: restarts at once, health passes, one message, nothing cut off", async () => {
  const w = world({ state: { helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.ok);
  assert.equal(restarts(w.log).length, 1);
  assert.deepEqual(w.log.filter(([kind]) => kind === "sleep"), Array(11).fill(["sleep", 5000]), "12 health tries, 5 s apart");
  assert.equal(out.result.forced, false);
  assert.equal(out.result.waitedMs, 0);
  assert.deepEqual(out.result.health, { answered: 12, tries: 12, version: "0.1.17" });
  assert.equal(sends(w.log).length, 1);
  assert.equal(sends(w.log)[0][1], "vp-thread");
  assert.match(out.message, /Turns cut off: none\./);
  assert.match(out.message, /Health: 12 of 12/);
  assert.match(out.message, /Desk warm bootstrap reconnected; approval watcher reconnected; completion wake reconnected/);
  assert.deepEqual(w.log.at(-1), ["record", 0]);
});

test("busy then idle: waits, retries every minute, does not force, restarts once idle", async () => {
  const w = world({ state: { runningReads: [busy, busy, []], switchReads: ["detached", "attached", "detached", "detached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
  assert.equal(out.result.forced, false);
  // read 1 busy, read 2 busy (switch attached), read 3 idle: two waits of one minute.
  assert.deepEqual(w.log.filter(([kind]) => kind === "sleep").slice(0, 2), [["sleep", minute], ["sleep", minute]]);
  assert.equal(out.result.waitedMs, 2 * minute);
  assert.equal(restarts(w.log).length, 1);
  assert.deepEqual(out.result.cutOff, { known: true, threads: [] });
  assert.match(out.message, /Restarted after 2 min of waiting; nothing was running\./);
});

test("busy for 30 minutes with the Switch detached: restarts anyway and records the threads still running", async () => {
  const w = world({ state: { runningReads: [busy], switchReads: ["attached", "detached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0, "forcing is not a failure");
  assert.equal(out.result.forced, true);
  assert.equal(out.result.waitedMs, plannedRestartPolicy.maxWaitMs);
  assert.equal(restarts(w.log).length, 1);
  assert.equal(restarts(w.log)[0][1] - Date.parse("2026-12-25T17:00:00Z"), 30 * minute, "restart happens at the 30 minute mark, not before");
  assert.deepEqual(out.result.cutOff.threads, busy);
  assert.equal(out.result.switchState, "detached");
  assert.equal(sends(w.log).length, 1);
  assert.match(out.message, /restarted anyway/);
  assert.match(out.message, /Running turns cut off \(2\): t-1 \(Writer lane\) \[project p-1\]; t-2 \(Reviewer\) \[project p-2\]/);
  assert.match(out.message, /Switch at restart: detached\./);
});

test("an unreadable turn state counts as busy until the 30 minute mark, then is reported as unknown", async () => {
  const w = world({ state: { runningReads: [new Error("db locked")], switchReads: ["detached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.result.forced, true);
  assert.equal(out.result.waitedMs, plannedRestartPolicy.maxWaitMs);
  assert.equal(out.result.cutOff.known, false);
  assert.match(out.message, /Turns cut off: unknown/);
  assert.equal(out.code, 0);
});

test("Switch attached past 30 minutes: running turns no longer block, the Switch does; it lets go at 45 min", async () => {
  const attachedFor = 45;
  let reads = 0;
  const w = world({ state: { runningReads: [busy], helperRounds: [okHelpers] },
    deps: { readSwitch: async () => (reads++ < attachedFor ? "attached" : "detached") } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
  assert.equal(out.result.forced, true);
  assert.equal(out.result.waitedMs, 45 * minute);
  assert.equal(restarts(w.log).length, 1);
  assert.equal(restarts(w.log)[0][1] - Date.parse("2026-12-25T17:00:00Z"), 45 * minute);
  assert.deepEqual(out.result.cutOff.threads, busy, "the cut-off list is the last read before the restart");
  assert.match(out.message, /Running turns cut off \(2\)/);
});

test("Switch still attached at 60 minutes: no restart, fail loud (exit 7), one message, the state recorded", async () => {
  const w = world({ state: { runningReads: [busy], switchReads: ["attached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.switchStillAttached);
  assert.equal(restarts(w.log).length, 0, "T3 is never restarted");
  assert.equal(out.result.restart, "skipped");
  assert.equal(out.result.waitedMs, plannedRestartPolicy.maxSwitchWaitMs);
  assert.equal(out.result.health, null);
  assert.equal(w.log.filter(([kind]) => kind === "helpers").length, 0);
  assert.equal(sends(w.log).length, 1);
  assert.match(out.message, /T3 was NOT restarted/);
  assert.match(out.message, /Running turns, not cut off \(2\): t-1/);
  assert.match(out.message, /Switch at the last check: attached\./);
  assert.doesNotMatch(out.message, /Turns cut off/);
  assert.equal(out.result.outcome, "NOT RESTARTED (Switch still attached after 60 min)");
  assert.ok(w.log.some(entry => entry[0] === "record" && entry[1] === exitCodes.switchStillAttached));
});

test("UNKNOWN Switch state does not hold the restart back: it restarts at 30 minutes and says why", async () => {
  const w = world({ state: { runningReads: [[]], helperRounds: [okHelpers] },
    deps: { readSwitch: async () => ({ state: "unknown", reason: "probe exit 2: ss failed" }) } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
  assert.equal(out.result.forced, true);
  assert.equal(out.result.waitedMs, 30 * minute);
  assert.equal(restarts(w.log).length, 1);
  assert.equal(restarts(w.log)[0][1] - Date.parse("2026-12-25T17:00:00Z"), 30 * minute);
  assert.match(out.message, /Switch state unknown: probe exit 2: ss failed\./);
  assert.equal(sends(w.log).length, 1);
  // a probe that cannot even run, or that answers with something unrecognized, is also unknown
  const crashed = await runPlannedRestart(world({ state: { helperRounds: [okHelpers] }, deps: { readSwitch: async () => { throw new Error("x"); } } }).deps);
  assert.match(crashed.message, /Switch state unknown: the probe could not be run\./);
  const odd = await runPlannedRestart(world({ state: { helperRounds: [okHelpers] }, deps: { readSwitch: async () => "maybe" } }).deps);
  assert.match(odd.message, /Switch state unknown: unrecognized probe answer\./);
  assert.equal(odd.code, 0);
});

test("unknown Switch with turns still running at 30 minutes: restarts and lists them", async () => {
  const w = world({ state: { runningReads: [busy], helperRounds: [okHelpers] }, deps: { readSwitch: async () => ({ state: "unknown", reason: "probe timed out after 30 s" }) } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
  assert.match(out.message, /Running turns cut off \(2\)/);
  assert.match(out.message, /probe timed out after 30 s/);
});

const GiB = 2 ** 30;
test("attached at 60 minutes and T3 memory not above 6.5 GiB: no restart, exit 7, the one message names the memory", async () => {
  for (const bytes of [3 * GiB, 6.5 * GiB]) {
    const w = world({ state: { runningReads: [busy], switchReads: ["attached"], helperRounds: [okHelpers] }, deps: { readMemory: async () => ({ bytes, source: "monitor sample" }) } });
    const out = await runPlannedRestart(w.deps);
    assert.equal(out.code, exitCodes.switchStillAttached, "exactly 6.5 GiB is not above the limit");
    assert.equal(restarts(w.log).length, 0);
    assert.equal(sends(w.log).length, 1);
    assert.match(out.message, new RegExp("NOT restarted: the Switch was still attached after 60 min\\. T3 memory " + (bytes / GiB).toFixed(1) + " GiB \\(limit 6\\.5 GiB\\)"));
  }
  const unreadable = world({ state: { runningReads: [[]], switchReads: ["attached"] }, deps: { readMemory: async () => { throw new Error("none"); } } });
  const out = await runPlannedRestart(unreadable.deps);
  assert.equal(out.code, exitCodes.switchStillAttached, "memory that cannot be read never forces a restart");
  assert.match(out.message, /T3 memory unknown/);
});

test("attached for 60 minutes but T3 memory above 6.5 GiB: restarts anyway and says so", async () => {
  const w = world({ state: { runningReads: [busy], switchReads: ["attached"], helperRounds: [okHelpers] },
    deps: { readMemory: async () => ({ bytes: 6.6 * GiB, source: "/proc" }) } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
  assert.equal(restarts(w.log).length, 1);
  assert.equal(restarts(w.log)[0][1] - Date.parse("2026-12-25T17:00:00Z"), 60 * minute);
  assert.equal(out.result.memoryOverride, true);
  assert.equal(out.result.forced, true);
  assert.match(out.message, /still attached after 60 min, but T3 memory 6\.6 GiB is above 6\.5 GiB, so T3 was restarted anyway/);
  assert.match(out.message, /Switch at restart: attached\./);
  assert.match(out.message, /Running turns cut off \(2\)/);
  assert.equal(sends(w.log).length, 1);
});

test("memory is only read at the 60 minute mark, never earlier", async () => {
  let reads = 0;
  const w = world({ state: { runningReads: [[]], switchReads: ["attached", "attached", "detached"], helperRounds: [okHelpers] }, deps: { readMemory: async () => { reads++; return { bytes: 9 * GiB }; } } });
  assert.equal((await runPlannedRestart(w.deps)).code, 0);
  assert.equal(reads, 0, "a Switch that lets go early never needs the memory check");
});

test("running and waiting cut-off threads are listed separately", async () => {
  const mixed = [{ threadId: "r-1", title: "Runner", projectId: "p", state: "running" }, { threadId: "w-1", title: "Asker", projectId: "p", state: "waiting" },
    { threadId: "r-2", title: "Other", projectId: "p", state: "running" }];
  const w = world({ state: { runningReads: [mixed], switchReads: ["detached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  const lines = out.message.split("\n");
  assert.ok(lines.includes("Running turns cut off (2): r-1 (Runner) [project p]; r-2 (Other) [project p]"));
  assert.ok(lines.includes("Waiting runs (approval or question cards) cut off (1): w-1 (Asker) [project p]"));
  const held = await runPlannedRestart(world({ state: { runningReads: [mixed], switchReads: ["attached"] } }).deps);
  assert.ok(held.message.includes("Running turns, not cut off (2): r-1"));
  assert.ok(held.message.includes("Waiting runs (approval or question cards), not cut off (1): w-1"));
});

test("an idle server whose Switch detaches at 50 minutes restarts then, not forced by the clock alone", async () => {
  let reads = 0;
  const w = world({ state: { runningReads: [[]], helperRounds: [okHelpers] }, deps: { readSwitch: async () => (reads++ < 50 ? "attached" : "detached") } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
  assert.equal(out.result.waitedMs, 50 * minute);
  assert.equal(out.result.cutOff.threads.length, 0);
});

test("a Switch that is attached keeps an otherwise idle server waiting", async () => {
  const w = world({ state: { runningReads: [[]], switchReads: ["attached", "attached", "detached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.result.waitedMs, 2 * minute);
  assert.equal(out.result.forced, false);
});

test("health failure: fails loud, skips the helper check, still sends the one message", async () => {
  const w = world({ state: { versions: ["0.1.17", "0.1.17", "", new Error("down"), "0.1.17", new Error("down")] } });
  const out = await runPlannedRestart(w.deps);
  // read 1 is the startup wait; the 12 tries see: answer, "", down, answer, then down repeating -> 2 answers total
  assert.equal(out.code, exitCodes.healthFailed);
  assert.equal(out.result.health.answered, 2);
  assert.equal(w.log.filter(([kind]) => kind === "helpers").length, 0);
  assert.equal(sends(w.log).length, 1);
  assert.match(out.message, /Health: 2 of 12 checks answered/);
  assert.equal(out.result.outcome, "FAILED (health: 2 of 12)");
});

test("health: never answers within the startup wait, or the unit fails: no further tries", async () => {
  const never = world({ state: { versions: [new Error("down")] } });
  const out = await runPlannedRestart(never.deps);
  assert.equal(out.code, exitCodes.healthFailed);
  assert.equal(out.result.health.answered, 0);
  assert.equal(never.clock() - Date.parse("2026-12-25T17:00:00Z"), plannedRestartPolicy.startupWaitMs, "waits the startup window");
  const failed = world({ state: { versions: [new Error("down")], unitFailed: true } });
  const quick = await runPlannedRestart(failed.deps);
  assert.equal(quick.code, exitCodes.healthFailed);
  assert.equal(failed.clock() - Date.parse("2026-12-25T17:00:00Z"), 0, "a failed unit ends the wait at once");
});

test("exactly 3 of 12 answers is enough", async () => {
  const w = world({ state: { versions: ["0.1.17", "0.1.17", new Error("x"), new Error("x"), "0.1.17", new Error("x"), new Error("x"), new Error("x"), new Error("x"), new Error("x"), new Error("x"), new Error("x"), "0.1.17", new Error("x")], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.result.health.answered, 3);
  assert.equal(out.code, 0);
});

test("helper not reconnecting: waits the helper window, fails loud with the helper named, one message", async () => {
  const stuck = helperSpecs.map(({ name }, index) => index === 1 ? { name, ok: false, reason: "no fresh snapshot since the restart" } : { name, ok: true });
  const w = world({ state: { helperRounds: [stuck] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.helpersNotReconnected);
  assert.match(out.message, /approval watcher NOT reconnected \(no fresh snapshot since the restart\)/);
  assert.equal(sends(w.log).length, 1);
  assert.ok(w.log.filter(([kind]) => kind === "helpers").length > 1, "polled more than once before giving up");
  // every poll compares against the moment the restart began
  assert.ok(w.log.filter(([kind]) => kind === "helpers").every(([, since]) => since === restarts(w.log)[0][1]));
});

test("helpers get at least 6 minutes: a full shell read takes up to 61 s, then start, ticket and a 30 s backoff", async () => {
  assert.ok(plannedRestartPolicy.helperWaitMs >= 6 * minute);
  const stuck = helperSpecs.map(({ name }) => ({ name, ok: false, reason: "still disconnected" }));
  const w = world({ state: { helperRounds: [stuck] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.helpersNotReconnected);
  const polls = w.log.filter(([kind]) => kind === "helpers");
  const sinceRestart = w.clock() - restarts(w.log)[0][1];
  assert.ok(sinceRestart >= 6 * minute, "kept polling for the full window");
  assert.ok(polls.length >= 6 * 12, "polled every 5 s");
  // a helper that reconnects after 5 minutes (backoff included) still passes
  let rounds = 0;
  const late = world({ state: {}, deps: { helperStates: async () => (rounds++ < 60 ? stuck : okHelpers) } });
  assert.equal((await runPlannedRestart(late.deps)).code, 0);
});

test("helper that reconnects a little later passes", async () => {
  const stuck = helperSpecs.map(({ name }) => ({ name, ok: false, reason: "still disconnected" }));
  const w = world({ state: { helperRounds: [stuck, stuck, okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, 0);
});

test("VP message failure: one attempt only (never resent), reported, record keeps the text", async () => {
  const w = world({ state: { helperRounds: [okHelpers], sendOk: false } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.messageFailed);
  assert.equal(sends(w.log).length, 1);
  assert.equal(out.delivered, false);
  assert.ok(w.log.some(entry => entry[0] === "record" && entry[1] === exitCodes.messageFailed));
});

test("send that throws counts as a failed message, still one attempt", async () => {
  const w = world({ state: { helperRounds: [okHelpers] }, deps: { send: async () => { throw new Error("cli"); } } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.messageFailed);
});

test("VP thread that cannot be resolved sends nothing and exits 6", async () => {
  const w = world({ state: { helperRounds: [okHelpers], vpFails: true } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.vpUnresolved);
  assert.equal(sends(w.log).length, 0);
});

test("restart command failure: no health or helper steps, exit 1, still one message attempt", async () => {
  const w = world({ state: { restartFails: true } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.code, exitCodes.restartFailed);
  assert.equal(out.result.health, null);
  assert.equal(sends(w.log).length, 1);
  assert.match(out.message, /restart command failed/);
});

test("an earlier failure keeps its exit code when the message also fails", async () => {
  const w = world({ state: { versions: [new Error("down")], sendOk: false } });
  assert.equal((await runPlannedRestart(w.deps)).code, exitCodes.healthFailed);
});

test("message text is single-purpose, ASCII, bounded and free of control characters", () => {
  const many = Array.from({ length: 80 }, (_, index) => ({ threadId: "t-" + index, title: "x\u0007\n\u202e" + "y".repeat(200), projectId: "p" }));
  const message = buildRestartMessage({ startedAt: "now", outcome: "OK", forced: true, waitedMs: 30 * minute, cutOff: { known: true, threads: many },
    switchState: "detached", restart: "done", health: { answered: 12, tries: 12, version: "v" }, helpers: [] });
  assert.match(message, /and 40 more/);
  assert.doesNotMatch(message, /[^\x20-\x7e\n]/);
  assert.ok(message.length < 8000);
});

// ---- host adapters ----

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "p594-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("running turns are read read-only: active runs of live threads only", t => {
  const dir = scratch(t);
  const home = join(dir, "t3");
  const { mkdirSync } = import_fs;
  mkdirSync(join(home, "userdata"), { recursive: true });
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, archived_at TEXT, deleted_at TEXT);`);
  const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?)");
  const run = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?)");
  thread.run("a", "pa", "Running", null, null); run.run("r1", "a", "running", null);
  thread.run("b", "pb", "Starting twice", null, null); run.run("r2", "b", "starting", null); run.run("r3", "b", "preparing", null);
  thread.run("c", "pc", "Done", null, null); run.run("r4", "c", "completed", "2026"); 
  thread.run("d", "pd", "Archived", "2026", null); run.run("r5", "d", "running", null);
  thread.run("e", "pe", "Deleted", null, "2026"); run.run("r6", "e", "running", null);
  thread.run("f", "pf", "Waiting on approval", null, null); run.run("r7", "f", "waiting", null);
  thread.run("g", "pg", "Queued", null, null); run.run("r8", "g", "queued", null);
  db.close();
  assert.deepEqual(readRunningTurns(home), [
    { threadId: "a", title: "Running", projectId: "pa", state: "running" },
    { threadId: "b", title: "Starting twice", projectId: "pb", state: "running" },
    { threadId: "f", title: "Waiting on approval", projectId: "pf", state: "waiting" },
  ]);
  assert.throws(() => readRunningTurns(join(dir, "missing")));
});
import * as import_fs from "node:fs";

test("Switch probe: exit 0 detached, exit 1 attached, anything else unknown", async () => {
  const fake = code => (path, args, options, callback) => { assert.deepEqual(args, []); assert.deepEqual(Object.keys(options.env), ["PATH"]); callback(code === 0 ? null : Object.assign(new Error("x"), { code, killed: code === "timeout" })); };
  assert.deepEqual(await runSwitchCheck("/p", fake(0)), { state: "detached" });
  assert.deepEqual(await runSwitchCheck("/p", fake(1)), { state: "attached" });
  assert.deepEqual(await runSwitchCheck("/p", fake(2)), { state: "unknown", reason: "probe exit 2" });
  assert.deepEqual(await runSwitchCheck("/p", fake("ENOENT")), { state: "unknown", reason: "probe could not be run" });
  assert.deepEqual(await runSwitchCheck("/p", fake("timeout")), { state: "unknown", reason: "probe timed out after 30 s" });
  // a one-line reason on stderr is carried along, sanitized and bounded
  assert.deepEqual(await runSwitchCheck("/p", (path, args, options, callback) => callback(Object.assign(new Error("x"), { code: 2 }), "", "ss failed\nsecond line\n")), { state: "unknown", reason: "probe exit 2: ss failed" });
  // only the two probe settings reach the probe; nothing else from the settings object does
  let seen;
  await runSwitchCheck("/p", (path, args, options, callback) => { seen = options.env; callback(null); },
    { T3_RESTART_SWITCH_IP: "192.0.2.7", T3_RESTART_SWITCH_RUN_PATTERN: "driver", T3_RESTART_SWITCH_RUN_DIR_GLOB: "/g/*", T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "20", T3_RESTART_CLI: "x", SECRET: "y", T3_RESTART_SWITCH_CHECK: "z" });
  assert.deepEqual(seen, { PATH: "/usr/bin:/bin", T3_RESTART_SWITCH_IP: "192.0.2.7", T3_RESTART_SWITCH_RUN_PATTERN: "driver", T3_RESTART_SWITCH_RUN_DIR_GLOB: "/g/*", T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "20" });
});

test("descriptor: loopback http only, returns the server version, refuses anything else", async () => {
  const fetcher = async url => ({ ok: true, json: async () => ({ serverVersion: "0.1.17", environmentId: "never-used" }), url });
  assert.equal(await readDescriptorVersion("http://127.0.0.1:3773/.well-known/t3/environment", fetcher), "0.1.17");
  await assert.rejects(readDescriptorVersion("http://example.com/.well-known/t3/environment", fetcher));
  await assert.rejects(readDescriptorVersion("https://127.0.0.1/x", fetcher));
  await assert.rejects(readDescriptorVersion("http://127.0.0.1:1/", async () => ({ ok: false })));
});

test("helper reconnect proof: active unit, state written since the restart, no open outage", async t => {
  const dir = scratch(t);
  const { mkdirSync } = import_fs;
  const since = Date.parse("2026-12-25T17:00:00Z");
  const run = (active) => (command, args, options, callback) => {
    assert.equal(command, "systemctl");
    assert.deepEqual(args.slice(0, 2), ["--user", "is-active"]);
    callback(active(args[2]) === "active" ? null : Object.assign(new Error("inactive"), { code: 3 }), active(args[2]) + "\n");
  };
  const write = (spec, state, at) => {
    const path = join(dir, spec.file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(state));
    utimesSync(path, new Date(at), new Date(at));
  };
  const good = { version: 1, service: "x", disconnectedAt: null, outageQueued: false, pendingOutages: 0, warnedExpiry: null, pendingExpiry: null };
  write(helperSpecs[0], good, since + 5000);
  write(helperSpecs[1], good, since - 5000);                          // written before the restart
  write(helperSpecs[2], { ...good, disconnectedAt: since + 1000 }, since + 5000); // still disconnected
  const states = await readHelperStates(dir, since, { run: run(() => "active") });
  assert.deepEqual(states.map(state => [state.ok, state.reason]), [[true, undefined], [false, "no fresh snapshot since the restart"], [false, "still disconnected"]]);
  write(helperSpecs[1], good, since + 6000); write(helperSpecs[2], good, since + 7000);
  assert.ok((await readHelperStates(dir, since, { run: run(() => "active") })).every(state => state.ok));
  const down = await readHelperStates(dir, since, { run: run(unit => unit === helperSpecs[2].unit ? "failed" : "active") });
  assert.deepEqual(down[2], { name: helperSpecs[2].name, ok: false, reason: helperSpecs[2].unit + " is failed" });
  writeFileSync(join(dir, helperSpecs[0].file), "{not json");
  assert.equal((await readHelperStates(dir, since, { run: run(() => "active") }))[0].reason, "state unreadable");
});

test("VP thread resolves through the real team_directory tool against a roles database", async t => {
  const dir = scratch(t);
  const desk = join(dir, "desk"); import_fs.mkdirSync(desk);
  const db = new DatabaseSync(join(desk, "roles.db"));
  db.exec(`CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT, approval_authority INTEGER);
    CREATE TABLE scoped_project_names (id TEXT, environment_id TEXT, title TEXT, repository TEXT, canonical TEXT);`);
  db.close();
  // team-mcp asks the T3 descriptor for the environment; serve a loopback stand-in.
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ environmentId: "env-1" })); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const t3Url = "http://127.0.0.1:" + server.address().port;
  const script = new URL("../scripts/team-mcp.mjs", import.meta.url).pathname;
  await assert.rejects(resolveVpThread({ script, deskData: desk, t3Url }), "no VP binding");
  const writer = new DatabaseSync(join(desk, "roles.db"));
  writer.prepare("INSERT INTO bindings VALUES ('env-1','p-1','VP','vp-thread-1',NULL,1)").run();
  writer.close();
  assert.equal(await resolveVpThread({ script, deskData: desk, t3Url }), "vp-thread-1");
  const second = new DatabaseSync(join(desk, "roles.db"));
  second.prepare("INSERT INTO bindings VALUES ('env-1','p-2','VP','vp-thread-2',NULL,1)").run();
  second.close();
  await assert.rejects(resolveVpThread({ script, deskData: desk, t3Url }), "two VPs is ambiguous");
});

test("run record is private and replaced atomically", async t => {
  const dir = scratch(t);
  await saveRunRecord(join(dir, "state"), { code: 0 });
  const path = join(dir, "state", "last-run.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "state")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { code: 0 });
});

// ---- command line ----

function capture() {
  const out = { stdout: [], stderr: [] };
  const log = console.log, error = console.error;
  console.log = (...args) => out.stdout.push(args.join(" "));
  console.error = (...args) => out.stderr.push(args.join(" "));
  return { out, restore: () => { console.log = log; console.error = error; } };
}

test("refuses to run with a relative probe path, and says only what is wrong; the real flow is never reached", async () => {
  const { out, restore } = capture();
  let code;
  const trap = async () => { throw new Error("must not be called"); };
  try { code = await main([], { HOME: "/home/x", T3_RESTART_SWITCH_CHECK: "relative", UNRELATED_SECRET: "must-not-appear" },
    { readRunning: trap, readSwitch: trap, restart: trap, send: trap, sleep: trap }); } finally { restore(); }
  assert.equal(code, exitCodes.notConfigured);
  assert.equal(out.stdout.length, 0);
  assert.equal(out.stderr.length, 1);
  assert.match(out.stderr[0], /T3_RESTART_SWITCH_CHECK/);
  assert.doesNotMatch(out.stderr[0], /must-not-appear/);
  assert.equal(plannedRestartConfig({ HOME: "/h", T3_RESTART_SWITCH_CHECK: "/bin/true" }).missing.length, 0);
  // the bundled probe needs no setting to be accepted: with nothing configured it answers "unknown"
  const bundled = plannedRestartConfig({ HOME: "/h", T3_RESTART_SWITCH_IP: "192.0.2.7", T3_RESTART_SWITCH_RUN_PATTERN: "driver",
    T3_RESTART_SWITCH_RUN_DIR_GLOB: "/tmp/run-*", T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "20", T3_RESTART_CLI: "/x" });
  assert.deepEqual(bundled.missing, []);
  assert.match(bundled.config.switchCheck, /scripts\/switch-attached-probe\.sh$/);
  assert.deepEqual(bundled.config.switchSettings, { T3_RESTART_SWITCH_IP: "192.0.2.7", T3_RESTART_SWITCH_RUN_PATTERN: "driver",
    T3_RESTART_SWITCH_RUN_DIR_GLOB: "/tmp/run-*", T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "20" });
  assert.deepEqual(plannedRestartConfig({ HOME: "/h" }).missing, []);
});

test("a successful run prints nothing at all; a failed one prints exactly one stderr line", async () => {
  const env = { HOME: "/home/x", T3_RESTART_SWITCH_CHECK: "/bin/true", SECRET_TOKEN: "do-not-print" };
  const good = world({ state: { helperRounds: [okHelpers] } });
  let capturing = capture(), code;
  const interlock = { acquireLock: () => () => {}, upgradeBlocker: () => null,
    systemctl: () => ({ status: 0, stdout: "LoadState=not-found\nActiveState=inactive\n" }) };
  try { code = await main([], env, { ...good.deps, ...interlock }); } finally { capturing.restore(); }
  assert.equal(code, 0);
  assert.deepEqual(capturing.out, { stdout: [], stderr: [] });
  const bad = world({ state: { versions: [new Error("down")] } });
  capturing = capture();
  try { code = await main([], env, { ...bad.deps, ...interlock }); } finally { capturing.restore(); }
  assert.equal(code, exitCodes.healthFailed);
  assert.equal(capturing.out.stdout.length, 0);
  assert.equal(capturing.out.stderr.length, 1);
  assert.doesNotMatch(JSON.stringify(capturing.out) + JSON.stringify(sends(bad.log)), /do-not-print/);
});

test("normal restart refuses under the real upgrade flock before probing or restarting", async t => {
  const dir = mkdtempSync(join(tmpdir(), "restart-flock-"));
  const release = acquireRestartLock(restartLockPath(dir));
  t.after(() => { release(); rmSync(dir, { recursive: true, force: true }); });
  const trap = () => assert.fail("called after upgrade lock refusal");
  const { out, restore } = capture();
  try {
    const code = await main([], { HOME: dir, XDG_RUNTIME_DIR: dir, T3_RESTART_SWITCH_CHECK: "/bin/true" },
      { readRunning: trap, readSwitch: trap, restart: trap, upgradeBlocker: trap });
    assert.equal(code, 8);
    assert.match(out.stderr[0], /restart\/upgrade lock held/);
  } finally { restore(); }
});

test("normal restart refuses an armed, active or due upgrade timer and a nonterminal run before any stop", async () => {
  const env = { HOME: "/home/x", T3_RESTART_SWITCH_CHECK: "/bin/true" };
  for (const [state, problem] of [
    ["UnitFileState=enabled\nActiveState=inactive\nNextElapseUSecRealtime=n/a", /upgrade timer armed/],
    ["UnitFileState=disabled\nActiveState=active\nNextElapseUSecRealtime=n/a", /upgrade timer armed/],
    [`UnitFileState=disabled\nActiveState=inactive\nNextElapseUSecRealtime=@${Math.floor(Date.now() / 1000) + 60}`, /due within 24 hours/],
    [null, /upgrade journal is not terminal/],
  ]) {
    let held = false, queried = 0, probes = 0;
    const trap = () => { probes++; throw new Error("unexpected operation after interlock"); };
    const { out, restore } = capture();
    try {
      const code = await main([], env, {
        acquireLock: () => { held = true; return () => { held = false; }; },
        upgradeBlocker: () => state ? null : "upgrade journal is not terminal",
        systemctl: (...argv) => {
          assert.ok(held);
          assert.ok(argv.includes("t3shepherd-upgrade-0118.timer"));
          assert.ok(argv.includes("NextElapseUSecRealtime"));
          queried++;
          return { status: 0, stdout: `LoadState=loaded\n${state}\n` };
        },
        readRunning: trap, readSwitch: trap, restart: trap, send: trap,
      });
      assert.equal(code, 8);
      assert.equal(out.stderr.length, 1);
      assert.match(out.stderr[0], problem);
      assert.equal(probes, 0);
      assert.equal(queried, state ? 1 : 0);
      assert.equal(held, false);
    } finally { restore(); }
  }
});

test("--check reads only: never restarts or messages, exit 0 only when idle and detached", async () => {
  const env = { HOME: "/home/x", T3_RESTART_SWITCH_CHECK: "/bin/true" };
  const trap = async () => { throw new Error("must not be called"); };
  const okFiles = helperSpecs.map(({ name }) => ({ name, ok: true }));
  const deps = { restart: trap, send: trap, readRunning: async () => busy, readSwitch: async () => "detached",
    resolveVp: async () => "vp-thread", checkHelperFiles: async () => okFiles, readMemory: async () => ({ bytes: 3 * 2 ** 30, source: "monitor sample" }) };
  let capturing = capture(), code;
  try { code = await main(["--check"], env, deps); } finally { capturing.restore(); }
  assert.equal(code, 1);
  assert.match(capturing.out.stdout.join("\n"), /Running turns: 2: t-1 \(Writer lane\)/);
  capturing = capture();
  try { code = await main(["--check"], env, { ...deps, readRunning: async () => [] }); } finally { capturing.restore(); }
  assert.equal(code, 0);
  capturing = capture();
  try { code = await main(["--check"], env, { ...deps, readRunning: trap }); } finally { capturing.restore(); }
  assert.equal(code, 1, "unknown state is not idle");
  assert.match(capturing.out.stdout[0], /unknown/);
  capturing = capture();
  try { code = await main(["--restart-now"], env, deps); } finally { capturing.restore(); }
  assert.equal(code, 2);
});

test("--check also verifies VP resolution and the three helper state files, still read only", async () => {
  const env = { HOME: "/home/x", T3_RESTART_SWITCH_CHECK: "/bin/true" };
  const trap = async () => { throw new Error("must not be called"); };
  const okFiles = helperSpecs.map(({ name }) => ({ name, ok: true }));
  const idle = { restart: trap, send: trap, readRunning: async () => [], readSwitch: async () => "detached",
    resolveVp: async () => "vp-thread", checkHelperFiles: async () => okFiles, readMemory: async () => ({ bytes: 3 * 2 ** 30, source: "monitor sample" }) };
  const run = async deps => {
    const capturing = capture();
    try { return { code: await main(["--check"], env, deps), ...capturing.out }; } finally { capturing.restore(); }
  };
  const good = await run(idle);
  assert.equal(good.code, 0);
  assert.match(good.stdout.join("\n"), /VP thread: resolved/);
  assert.match(good.stdout.join("\n"), /Helper state files: Desk warm bootstrap ok; approval watcher ok; completion wake ok/);
  assert.doesNotMatch(good.stdout.join("\n"), /vp-thread/, "the address itself is not printed");
  const noVp = await run({ ...idle, resolveVp: trap });
  assert.equal(noVp.code, 1);
  assert.match(noVp.stdout.join("\n"), /VP thread: NOT resolved/);
  const missing = await run({ ...idle, checkHelperFiles: async () => okFiles.map((file, index) => index === 1 ? { ...file, ok: false, reason: "state file missing" } : file) });
  assert.equal(missing.code, 1);
  assert.match(missing.stdout.join("\n"), /approval watcher NOT ok \(state file missing\)/);
  const broken = await run({ ...idle, checkHelperFiles: trap });
  assert.equal(broken.code, 1);
});

test("a run in waiting (approval or question card) blocks until the deadline and is listed as cut off when forced", async () => {
  const waiting = [{ threadId: "w-1", title: "Needs approval", projectId: "p-1", state: "waiting" }];
  const w = world({ state: { runningReads: [waiting], switchReads: ["detached"], helperRounds: [okHelpers] } });
  const out = await runPlannedRestart(w.deps);
  assert.equal(out.result.forced, true);
  assert.equal(out.result.waitedMs, plannedRestartPolicy.maxWaitMs);
  assert.match(out.message, /Waiting runs \(approval or question cards\) cut off \(1\): w-1 \(Needs approval\)/);
  const clears = world({ state: { runningReads: [waiting, waiting, []], switchReads: ["detached"], helperRounds: [okHelpers] } });
  const idleOut = await runPlannedRestart(clears.deps);
  assert.equal(idleOut.result.forced, false);
  assert.equal(idleOut.result.waitedMs, 2 * minute);
});

test("helper state files: existing and parseable pass; missing, unparseable and unrecognized fail", async () => {
  const files = {
    [helperSpecs[0].file]: JSON.stringify({ version: 1, disconnectedAt: null }),
    [helperSpecs[1].file]: "{nope",
    [helperSpecs[2].file]: JSON.stringify({ version: 2 }),
  };
  const readText = async path => {
    const entry = Object.entries(files).find(([file]) => path.endsWith(file));
    if (!entry) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return entry[1];
  };
  const states = await checkHelperStateFiles("/desk", { readText });
  assert.deepEqual(states.map(state => [state.ok, state.reason]), [[true, undefined], [false, "state unreadable"], [false, "state file not recognized"]]);
  const none = await checkHelperStateFiles("/desk", { readText: async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } });
  assert.ok(none.every(state => state.reason === "state file missing"));
  assert.deepEqual(helperSpecs.map(spec => spec.file), [
    "warm-bootstrap/subscription-alert.json",
    "approval-broker/subscription-alert-approval-watcher.json",
    "completion-wake/subscription-alert-completion-wake.json",
  ]);
});

// ---- the shipped files stay un-armed ----

test("unit files: not installed by the repo, timer has no schedule, service cannot take T3 down with it", () => {
  const service = readFileSync(new URL("../packaging/t3shepherd-planned-t3-restart.service", import.meta.url), "utf8");
  const timer = readFileSync(new URL("../packaging/t3shepherd-planned-t3-restart.timer", import.meta.url), "utf8");
  const active = text => text.split("\n").filter(line => !line.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(active(timer), /OnCalendar|OnBootSec|OnStartupSec|OnActiveSec|OnUnitActiveSec|OnUnitInactiveSec/, "no schedule until the owner sets one");
  assert.doesNotMatch(active(service), /^\[Install\]/m, "the service is only started by its timer");
  assert.doesNotMatch(active(service), /\b(Wants|Requires|BindsTo|PartOf|Requisite)=.*t3shepard-t3/);
  assert.match(active(service), /^Type=oneshot$/m);
  assert.match(active(service), /^ExecStart=\/usr\/bin\/node scripts\/planned-t3-restart\.mjs$/m);
  const timeoutSeconds = Number(/^TimeoutStartSec=(\d+)$/m.exec(active(service))?.[1]);
  const worstCaseMs = plannedRestartPolicy.maxSwitchWaitMs + plannedRestartPolicy.startupWaitMs
    + plannedRestartPolicy.healthTries * plannedRestartPolicy.healthIntervalMs + plannedRestartPolicy.helperWaitMs + 3 * minute;
  assert.ok(timeoutSeconds * 1000 >= worstCaseMs + 10 * minute, "60 wait + 5 startup + 1 health + 6 helpers + 3 message, with 10 minutes spare");
  assert.equal(active(service).match(/systemctl/g), null, "units never embed a restart command");
});

test("only the T3 unit is ever restarted: the unit name is a constant, not configuration", () => {
  const source = readFileSync(new URL("../lib/planned-t3-restart-host.mjs", import.meta.url), "utf8");
  assert.match(source, /export const t3Unit = "t3shepard-t3\.service"/);
  assert.equal([...new Set([...source.matchAll(/systemctl\(\[("[a-z-]+")/g)].map(match => match[1]))].sort().join(), '"is-active","restart","show"');
});
