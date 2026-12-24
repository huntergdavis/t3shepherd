import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The probe runs with fake `ss`, `pgrep`, `find` and `timeout` programs, so no network, process table
// or real directory tree is read, except in the tests that say they use real files and the real `find`.
const source = readFileSync(new URL("../scripts/switch-attached-probe.sh", import.meta.url), "utf8");
const ip = "192.0.2.7";
const minute = 60_000;

function rig(t, { fakeFind = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "p595-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"); mkdirSync(bin);
  const script = join(dir, "probe.sh");
  // Put the fakes first on the script's own PATH line; nothing else is changed.
  const patched = source.replace(/^PATH=.*$/m, "PATH=" + bin + ":/usr/bin:/bin");
  assert.notEqual(patched, source);
  writeFileSync(script, patched); chmodSync(script, 0o755);
  const fake = (name, body) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(bin, name), 0o755); };
  fake("ss", 'echo "$@" >> "$FAKE_DIR/ss.calls"; [ -z "${FAKE_SS_FAIL-}" ] || exit 1; printf "%s" "${FAKE_SS_OUT-}"');
  fake("pgrep", 'echo "$@" >> "$FAKE_DIR/pgrep.calls"; printf "%s" "${FAKE_PGREP_OUT-}"; exit "${FAKE_PGREP_RC-1}"');
  fake("timeout", 'echo "$@" >> "$FAKE_DIR/timeout.calls"; [ -z "${FAKE_TIMEOUT-}" ] || exit 124; shift; exec "$@"');
  if (fakeFind) fake("find", 'echo "$@" >> "$FAKE_DIR/find.calls"; printf "%s" "${FAKE_FIND_OUT-}"; exit "${FAKE_FIND_RC-0}"');
  const run = (env = {}) => {
    for (const name of ["ss", "pgrep", "find", "timeout"]) rmSync(join(dir, name + ".calls"), { force: true });
    const result = spawnSync("/bin/bash", [script], { env: { PATH: "/usr/bin:/bin", FAKE_DIR: dir, ...env }, encoding: "utf8" });
    const calls = name => { try { return readFileSync(join(dir, name + ".calls"), "utf8").trim().split("\n"); } catch { return []; } };
    return { code: result.status, stdout: result.stdout, stderr: result.stderr.trim(), ss: calls("ss"), pgrep: calls("pgrep"), find: calls("find"), timeout: calls("timeout") };
  };
  const runDir = name => { const path = join(dir, name); mkdirSync(path, { recursive: true }); return path; };
  return { run, dir, runDir };
}
const touch = (path, ageMinutes) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  const when = new Date(Date.now() - ageMinutes * minute);
  utimesSync(path, when, when);
};

test("TCP condition only: no connection is detached (0), and ss gets exactly the read-only arguments", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_IP: ip });
  assert.equal(result.code, 0);
  assert.deepEqual(result.ss, ["-tnH state established dst " + ip]);
  assert.deepEqual([result.pgrep, result.find, result.timeout], [[], [], []], "unset conditions are ignored");
  assert.equal(result.stdout + result.stderr, "", "silent");
});

test("an established connection to the Switch address (any port) means attached (1) and stops there", t => {
  const { run } = rig(t);
  for (const port of [6000, 5000, 22]) {
    const result = run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_OUT: "0 0 192.0.2.1:40000 " + ip + ":" + port + "\n", T3_RESTART_SWITCH_RUN_PATTERN: "driver", T3_RESTART_SWITCH_RUN_DIR_GLOB: "/x/*" });
    assert.equal(result.code, 1);
    assert.deepEqual([result.pgrep, result.find], [[], []], "later conditions are not evaluated once one is true");
  }
});

test("process condition: a live match is attached (1); the pattern reaches pgrep -af untouched", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_RUN_PATTERN: "python3?.*(job-a|job-b)\\.py", FAKE_PGREP_RC: "0", FAKE_PGREP_OUT: "4242 python3 /x/job-a.py\n" });
  assert.equal(result.code, 1);
  assert.deepEqual(result.pgrep, ["-af -- python3?.*(job-a|job-b)\\.py"]);
});

test("pgrep matching only the probe's own shell or its caller is not a run", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "0", FAKE_PGREP_OUT: String(process.pid) + " node test\n" });
  assert.equal(result.code, 0, "the caller (this test process) is the probe's parent");
  assert.equal(run({ T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "0", FAKE_PGREP_OUT: process.pid + " node test\n4242 real\n" }).code, 1);
  assert.equal(run({ T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "1" }).code, 0);
});

test("recent-file condition (the gap between runs): TCP closed, no process, a recent file is attached (1)", t => {
  const { run, runDir } = rig(t);
  const glob = runDir("scratch-run-a") + "/../scratch-*run*";
  const result = run({ T3_RESTART_SWITCH_IP: ip, T3_RESTART_SWITCH_RUN_PATTERN: "driver", T3_RESTART_SWITCH_RUN_DIR_GLOB: glob, FAKE_FIND_OUT: "/x/recent.log\n" });
  assert.equal(result.code, 1);
  assert.equal(result.ss.length, 1);
  assert.equal(result.pgrep.length, 1);
  assert.equal(result.find.length, 1);
  assert.match(result.find[0], /-maxdepth 2 -type f -mmin -20 -print -quit$/, "depth 2, mtime only, stop at the first hit, 20 minutes by default");
  assert.match(result.timeout[0], /^10 find /, "hard 10 second limit");
  assert.doesNotMatch(result.find[0], /-exec|-delete|-ok/);
});

test("recent-file condition: nothing recent is detached (0); a custom window is passed on; non-directories and no match are ignored", t => {
  const { run, runDir, dir } = rig(t);
  runDir("scratch-run-a"); writeFileSync(join(dir, "scratch-run-file"), "x");
  const base = { T3_RESTART_SWITCH_RUN_DIR_GLOB: join(dir, "scratch-*run*") };
  const result = run({ ...base, T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "7" });
  assert.equal(result.code, 0);
  assert.match(result.find[0], /-mmin -7 /);
  assert.ok(result.find[0].includes(join(dir, "scratch-run-a")));
  assert.ok(!result.find[0].includes("scratch-run-file"), "only directories are searched");
  const nothing = run({ T3_RESTART_SWITCH_RUN_DIR_GLOB: join(dir, "no-such-*") });
  assert.equal(nothing.code, 0, "no matching run directory: nothing recent");
  assert.deepEqual(nothing.find, []);
});

test("recent-file condition with real files and the real find: depth, age and directories", t => {
  const { run, runDir, dir } = rig(t, { fakeFind: false });
  const a = runDir("scratch-run-a");
  const env = { T3_RESTART_SWITCH_RUN_DIR_GLOB: join(dir, "scratch-*run*") };
  touch(join(a, "old.log"), 60); touch(join(a, "sub", "old2.log"), 60); touch(join(a, "sub", "deep", "recent-too-deep.log"), 1);
  assert.equal(run(env).code, 0, "old files, and a recent file three levels down, do not count");
  touch(join(a, "sub", "recent.log"), 5);
  assert.equal(run(env).code, 1, "a recent file in the run directory's own subfolder counts");
  rmSync(join(a, "sub", "recent.log"));
  touch(join(a, "recent-top.log"), 19);
  assert.equal(run(env).code, 1);
  assert.equal(run({ ...env, T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "10" }).code, 0, "19 minutes old is outside a 10 minute window");
  const second = runDir("scratch-run-b"); touch(join(second, "x.log"), 2);
  assert.equal(run({ ...env, T3_RESTART_SWITCH_RUN_RECENT_MINUTES: "10" }).code, 1, "any matched directory counts");
});

test("a large directory that times out is an unknown (2) for that condition, with the reason", t => {
  const { run, runDir, dir } = rig(t);
  runDir("scratch-run-a");
  const result = run({ T3_RESTART_SWITCH_RUN_DIR_GLOB: join(dir, "scratch-*run*"), FAKE_TIMEOUT: "1" });
  assert.equal(result.code, 2);
  assert.equal(result.stderr, "recent-file search timed out");
});

test("combination: one error and the others false is unknown (2); one error and another true is attached (1)", t => {
  const { run, runDir, dir } = rig(t);
  runDir("scratch-run-a");
  const glob = join(dir, "scratch-*run*");
  const errored = run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_FAIL: "1", T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "1" });
  assert.equal(errored.code, 2);
  assert.equal(errored.stderr, "ss failed");
  const twoErrors = run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_FAIL: "1", T3_RESTART_SWITCH_RUN_DIR_GLOB: glob, FAKE_FIND_RC: "1" });
  assert.equal(twoErrors.code, 2);
  assert.equal(twoErrors.stderr, "ss failed; recent-file search failed");
  // error in the TCP check, but a live process: attached
  assert.equal(run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_FAIL: "1", T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "0", FAKE_PGREP_OUT: "4242 x\n" }).code, 1);
  // error in the process check, but a recent file: attached
  assert.equal(run({ T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "2", T3_RESTART_SWITCH_RUN_DIR_GLOB: glob, FAKE_FIND_OUT: "/x/f\n" }).code, 1);
  // a timed-out search whose find still printed a hit before the limit counts as the hit
  assert.equal(run({ T3_RESTART_SWITCH_RUN_DIR_GLOB: glob, FAKE_FIND_OUT: "/x/f\n", FAKE_FIND_RC: "1" }).code, 1);
  // error in the file search but the TCP connection is up: attached, and later conditions are not needed
  assert.equal(run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_OUT: "x\n", T3_RESTART_SWITCH_RUN_DIR_GLOB: glob, FAKE_TIMEOUT: "1" }).code, 1);
  // pgrep failing with everything else false: unknown
  const pg = run({ T3_RESTART_SWITCH_IP: ip, T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "2" });
  assert.deepEqual([pg.code, pg.stderr], [2, "pgrep failed"]);
});

test("nothing configured, or a malformed setting, is unknown (2), never detached; malformed values never reach a tool", t => {
  const { run, runDir } = rig(t);
  const none = run({});
  assert.deepEqual([none.code, none.stderr], [2, "no Switch condition configured"]);
  for (const bad of ["not-an-ip", "192.0.2", "192.0.2.256", "192.0.2.7; id", "192.0.2.7 -x", "$(id)", "::1", " 192.0.2.7"]) {
    const result = run({ T3_RESTART_SWITCH_IP: bad });
    assert.deepEqual([result.code, result.stderr, result.ss], [2, "Switch address malformed", []], JSON.stringify(bad));
  }
  runDir("scratch-run-a");
  for (const bad of ["0", "-5", "abc", "1e3", "20; id", "100001"]) {
    const result = run({ T3_RESTART_SWITCH_RUN_DIR_GLOB: "/x/*", T3_RESTART_SWITCH_RUN_RECENT_MINUTES: bad });
    assert.deepEqual([result.code, result.stderr, result.find], [2, "recent-file minutes invalid", []], bad);
  }
});

test("the shipped probe keeps addresses, patterns and run directories out of the repo and only calls ss, pgrep, find and timeout", () => {
  assert.doesNotMatch(source, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "no address is hard-coded");
  assert.doesNotMatch(source, /\/home\/|scratch-lg|chain|op-manifest/, "no host path or LookingGlassNX value is hard-coded");
  const commands = [...source.matchAll(/\b(ss|pgrep|find|timeout|ip|curl|ssh|ftp|nc|ping|nmap|kill|rm|cat|grep|systemctl|env|printenv|stat|ls)\b(?= -|\s+"|\s+10 )/g)].map(match => match[1]);
  assert.deepEqual([...new Set(commands)].sort(), ["find", "pgrep", "ss", "timeout"]);
  assert.match(source, /-maxdepth 2 -type f -mmin "-\$minutes" -print -quit/);
  assert.doesNotMatch(source, /-exec|-delete|-fprint|-ok\b/);
});
