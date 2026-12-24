import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The probe is exercised with fake `ss` and `pgrep` programs, so no network or process table is read.
const source = readFileSync(new URL("../scripts/switch-attached-probe.sh", import.meta.url), "utf8");

function rig(t) {
  const dir = mkdtempSync(join(tmpdir(), "p595-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "probe.sh");
  // Put the fakes first on the script's own PATH line; nothing else is changed.
  const patched = source.replace(/^PATH=.*$/m, "PATH=" + dir + ":/usr/bin:/bin");
  assert.notEqual(patched, source);
  writeFileSync(script, patched); chmodSync(script, 0o755);
  const fake = (name, body) => { writeFileSync(join(dir, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(dir, name), 0o755); };
  fake("ss", 'echo "$@" >> "$FAKE_DIR/ss.calls"; [ -z "${FAKE_SS_FAIL-}" ] || exit 1; printf "%s" "${FAKE_SS_OUT-}"');
  fake("pgrep", 'echo "$@" >> "$FAKE_DIR/pgrep.calls"; printf "%s" "${FAKE_PGREP_OUT-}"; exit "${FAKE_PGREP_RC-1}"');
  const run = (env = {}) => {
    const result = spawnSync("/bin/bash", [script], { env: { PATH: "/usr/bin:/bin", FAKE_DIR: dir, ...env }, encoding: "utf8" });
    const calls = name => { try { return readFileSync(join(dir, name + ".calls"), "utf8").trim().split("\n"); } catch { return []; } };
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, ss: calls("ss"), pgrep: calls("pgrep") };
  };
  return { run, dir };
}
const ip = "192.0.2.7";

test("no connection and no run-driver pattern: detached (0), and ss gets exactly the read-only arguments", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_IP: ip });
  assert.equal(result.code, 0);
  assert.deepEqual(result.ss, ["-tnH state established dst " + ip]);
  assert.deepEqual(result.pgrep, [], "no pattern: pgrep is not called");
  assert.equal(result.stdout + result.stderr, "", "silent");
});

test("an established connection to the Switch address means attached (1) without looking further", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_OUT: "0 0 192.0.2.1:5000 " + ip + ":5000\n", T3_RESTART_SWITCH_RUN_PATTERN: "driver" });
  assert.equal(result.code, 1);
  assert.deepEqual(result.pgrep, []);
});

test("a live run-driver process means attached (1); the pattern reaches pgrep -f untouched", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_IP: ip, T3_RESTART_SWITCH_RUN_PATTERN: "run-driver .*--device", FAKE_PGREP_RC: "0", FAKE_PGREP_OUT: "4242\n" });
  assert.equal(result.code, 1);
  assert.deepEqual(result.pgrep, ["-f -- run-driver .*--device"]);
});

test("pgrep matching only the probe's own shell or its caller is not a run-driver", t => {
  const { run } = rig(t);
  const result = run({ T3_RESTART_SWITCH_IP: ip, T3_RESTART_SWITCH_RUN_PATTERN: "x", FAKE_PGREP_RC: "0", FAKE_PGREP_OUT: String(process.pid) + "\n" });
  assert.equal(result.code, 0, "the caller (this test process) is the probe's parent");
});

test("no matching process: detached (0)", t => {
  const { run } = rig(t);
  assert.equal(run({ T3_RESTART_SWITCH_IP: ip, T3_RESTART_SWITCH_RUN_PATTERN: "driver", FAKE_PGREP_RC: "1" }).code, 0);
});

test("a failing ss or pgrep is unknown (2), never detached", t => {
  const { run } = rig(t);
  assert.equal(run({ T3_RESTART_SWITCH_IP: ip, FAKE_SS_FAIL: "1" }).code, 2);
  assert.equal(run({ T3_RESTART_SWITCH_IP: ip, T3_RESTART_SWITCH_RUN_PATTERN: "driver", FAKE_PGREP_RC: "2" }).code, 2);
});

test("a missing or malformed address is unknown (2) and never reaches ss", t => {
  const { run } = rig(t);
  for (const bad of [undefined, "", "not-an-ip", "192.0.2", "192.0.2.256", "192.0.2.7; id", "192.0.2.7 -x", "$(id)", "::1", " 192.0.2.7"]) {
    const result = run(bad === undefined ? {} : { T3_RESTART_SWITCH_IP: bad });
    assert.equal(result.code, 2, JSON.stringify(bad));
    assert.deepEqual(result.ss, []);
  }
});

test("the shipped probe keeps the address and pattern out of the repo and only calls ss and pgrep", () => {
  assert.doesNotMatch(source, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b(?!\))/, "no address is hard-coded");
  const commands = [...source.matchAll(/\b(ss|pgrep|ip|curl|ssh|ftp|nc|ping|nmap|kill|rm|systemctl|env|printenv)\b(?= -|\s+")/g)].map(match => match[1]);
  assert.deepEqual([...new Set(commands)].sort(), ["pgrep", "ss"]);
});
