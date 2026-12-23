import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const script = path.resolve("scripts/deploy.sh");

// A sandbox with a git repo (A <- B on origin/main, C off main), a releases folder,
// unit files, and stub gh/systemctl/journalctl/curl/ps on PATH driven by files in state/.
function sandbox(t, { statusHook = null, teamFailures = 0 } = {}) {
  const scratch = path.resolve(process.env.T3_TEST_SCRATCH || process.env.RUNNER_TEMP || "/home/hunter/workspace/t3shepherd-scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "deploy-565-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, "repo"), releases = path.join(root, "releases"), units = path.join(root, "units");
  const bin = path.join(root, "bin"), state = path.join(root, "state");
  const home = path.join(root, "home"), temp = path.join(root, "tmp"), piDir = path.join(root, "pi-agent");
  for (const dir of [repo, releases, units, bin, state, home, temp, piDir]) mkdirSync(dir, { recursive: true });
  // Keep extensionless command mocks in their own CommonJS package boundary.
  writeFileSync(path.join(bin, "package.json"), "{\"type\":\"commonjs\"}\n");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  const commit = (body) => {
    writeFileSync(path.join(repo, "server.mjs"), body);
    mkdirSync(path.join(repo, "scripts"), { recursive: true });
    writeFileSync(path.join(repo, "scripts", "deploy.sh"), readFileSync(script));
    writeFileSync(path.join(repo, "scripts", "team-mcp.mjs"), `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const counter = process.env.T3_TEST_TEAM_COUNTER;
let attempt = 0;
try { attempt = Number(readFileSync(counter, "utf8")); } catch {}
attempt += 1;
writeFileSync(counter, String(attempt));
if (attempt <= Number(process.env.T3_TEST_TEAM_FAILURES || 0)) process.exit(1);
process.stdout.write('{"approvalAuthority":1}\\n');
`);
    mkdirSync(path.join(repo, "public"), { recursive: true });
    writeFileSync(path.join(repo, "public", "app.js"), "import \"./module.js\";\n");
    writeFileSync(path.join(repo, "public", "module.js"), "export const x = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", body);
    return git("rev-parse", "HEAD");
  };
  const A = commit("export const v = 1;\n");
  if (statusHook !== null) {
    mkdirSync(path.join(repo, "scripts"), { recursive: true });
    writeFileSync(path.join(repo, "scripts", "status-label.mjs"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(path.join(root, "status-hook.log"))}, process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(${statusHook});\n`);
  }
  const B = commit("export const v = 2;\n");
  git("update-ref", "refs/remotes/origin/main", B);
  git("checkout", "-q", "-b", "side", A);
  const C = commit("export const v = 3;\n");
  git("checkout", "-q", "main");
  const prevA = path.join(releases, A.slice(0, 7));
  mkdirSync(prevA);
  execFileSync("sh", ["-c", `git -C "${repo}" archive ${A} | tar -x -C "${prevA}"`]);
  writeFileSync(path.join(prevA, ".source-sha"), A + "\n");
  const current = path.join(root, "current");
  symlinkSync(prevA, current);
  for (const unit of ["t3shepherd-approval-watcher.service", "t3shepherd-completion-wake.service"])
    writeFileSync(path.join(units, unit), `[Service]\nWorkingDirectory=${prevA}\nExecStart=/bin/true\n`);
  const stub = (name, body) => {
    writeFileSync(path.join(bin, name), "#!/bin/bash\n" + body);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub("gh", `if [ "$1" = run ]; then cat "${state}/runs.json"; exit 0; fi
echo "$@" >> "${state}/gh.log"; [ -e "${state}/gh-comment-fail" ] && exit 1; exit 0\n`);
  stub("systemctl", `echo "$@" >> "${state}/systemctl.log"
args="$*"; unit=""; for a in "$@"; do case "$a" in *.service) unit="$a";; esac; done
case "$args" in
  *is-active*) cat "${state}/active" 2>/dev/null || echo active ;;
  *"-p WorkingDirectory"*) sed -n 's/^WorkingDirectory=//p' "${units}/$unit" ;;
  *"-p InvocationID"*) if [ -e "${state}/no-invocation" ]; then echo ""; else echo 0123456789abcdef0123456789abcdef; fi ;;
  *"-p MainPID"*|*"-p NRestarts"*) echo 0 ;;
  restart*|*" restart "*)
    if [ -e "${state}/restart-fail-once" ]; then rm -f "${state}/restart-fail-once"; exit 1; fi ;;
esac
exit 0\n`);
  stub("journalctl", `cat "${state}/journal" 2>/dev/null; exit 0\n`);
  stub("curl", `if [ -e "${state}/curl-fail" ]; then echo 500; else echo 200; fi\n`);
  stub("ps", `cat "${state}/ps" 2>/dev/null; exit 0\n`);
  writeFileSync(path.join(state, "runs.json"), JSON.stringify([{ databaseId: 7, status: "completed", conclusion: "success" }]));
  const env = {
    ...process.env, HOME: home, TMPDIR: temp, PI_CODING_AGENT_DIR: piDir,
    PATH: `${bin}:${process.env.PATH}`, T3_DEPLOY_REPO: repo, T3_DEPLOY_RELEASES: releases,
    T3_DEPLOY_CURRENT: current, T3_DEPLOY_UNITS: units, T3_DEPLOY_LOG: path.join(state, "deploy.log"),
    T3_DEPLOY_NO_FETCH: "1", T3_DEPLOY_HEALTH_TIMEOUT: "2", T3_DEPLOY_SETTLE: "0", T3_DEPLOY_TEAM_CHECK: "0",
    T3_TEST_TEAM_COUNTER: path.join(state, "team-attempts"), T3_TEST_TEAM_FAILURES: String(teamFailures),
  };
  const run = (...args) => spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
  const write = (name, text) => writeFileSync(path.join(state, name), text);
  const read = (name) => readFileSync(path.join(state, name), "utf8");
  const unitDir = (unit) => readFileSync(path.join(units, unit), "utf8").match(/^WorkingDirectory=(.*)$/m)[1];
  const releaseB = path.join(releases, B.slice(0, 7));
  return { A, B, C, prevA, releaseB, releases, units, current, state, env, run, write, read, unitDir };
}

test("deploy refuses a commit that is not on origin/main", (t) => {
  const s = sandbox(t);
  const r = s.run("desk", s.C);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not on origin\/main/);
  assert.equal(readlinkSync(s.current), s.prevA);
});

test("deploy refuses when post-merge CI is missing, pending or failed", (t) => {
  const s = sandbox(t);
  for (const runs of [[], [{ databaseId: 8, status: "in_progress", conclusion: "" }],
    [{ databaseId: 9, status: "completed", conclusion: "failure" }]]) {
    s.write("runs.json", JSON.stringify(runs));
    const r = s.run("desk", s.B);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /post-merge CI/);
  }
  assert.equal(readlinkSync(s.current), s.prevA);
});

test("deploy refuses to move a service backwards", (t) => {
  const s = sandbox(t);
  assert.equal(s.run("desk", s.B).status, 0);
  const r = s.run("desk", s.A);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /would regress/);
});

test("a dry run checks every gate and changes nothing", (t) => {
  const s = sandbox(t);
  const r = s.run("watcher", s.B, "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run: gates passed/);
  assert.equal(s.unitDir("t3shepherd-approval-watcher.service"), s.prevA);
  assert.equal(existsSync(s.releaseB), false);
});

test("desk deploy switches, passes health, makes the release read-only and records a procedural receipt", (t) => {
  const s = sandbox(t);
  const r = s.run("desk", s.B, "--issue", "42");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readlinkSync(s.current), s.releaseB);
  assert.match(s.read("systemctl.log"), /restart t3shepherd\.service/);
  assert.match(s.read("deploy.log"), /deployed desk .* by .*\(claimed VP; procedural\)/);
  assert.match(s.read("gh.log"), /issue comment 42/);
  const receipts = readdirSync(path.join(s.releases, ".receipts"));
  assert.equal(receipts.length, 1);
  assert.throws(() => writeFileSync(path.join(s.releaseB, "server.mjs"), "tampered"), /EACCES/);
});

test("team_directory health retries a transient failure and deploys without rollback", (t) => {
  const s = sandbox(t, { teamFailures: 1 });
  const r = spawnSync("bash", [script, "desk", s.B], {
    env: { ...s.env, T3_DEPLOY_TEAM_CHECK: "1" }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readlinkSync(s.current), s.releaseB);
  assert.equal(s.read("team-attempts"), "2");
  assert.doesNotMatch(s.read("deploy.log"), /rolled-back|rollback-unhealthy/);
});

test("persistent team_directory failure is bounded and rolls back", (t) => {
  const s = sandbox(t, { teamFailures: 100 });
  const started = Date.now();
  const r = spawnSync("bash", [script, "desk", s.B], {
    env: { ...s.env, T3_DEPLOY_TEAM_CHECK: "1" }, encoding: "utf8",
  });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(elapsed < 15000, `team check and rollback took ${elapsed}ms`);
  assert.equal(readlinkSync(s.current), s.prevA);
  assert.match(r.stdout, /health check failed; rolling back/);
  assert.match(s.read("deploy.log"), /rollback-unhealthy desk .*reason="health check failed"/);
});

test("disabled team_directory gate skips the check", (t) => {
  const s = sandbox(t, { teamFailures: 100 });
  const r = s.run("desk", s.B);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readlinkSync(s.current), s.releaseB);
  assert.equal(existsSync(path.join(s.state, "team-attempts")), false);
});

test("a failed restart is rolled back and logged", (t) => {
  const s = sandbox(t);
  s.write("journal", "Approval broker ready.\n");
  s.write("restart-fail-once", "");
  const r = s.run("watcher", s.B);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /switch or restart failed; rolling back/);
  assert.equal(s.unitDir("t3shepherd-approval-watcher.service"), s.prevA);
  assert.match(s.read("deploy.log"), /rolled-back watcher .*reason="switch or restart failed"/);
});

test("a failed health check rolls the desk back to the previous release", (t) => {
  const s = sandbox(t);
  s.write("curl-fail", "");
  const r = s.run("desk", s.B);
  assert.equal(r.status, 1);
  assert.equal(readlinkSync(s.current), s.prevA);
  assert.match(s.read("deploy.log"), /rollback-unhealthy desk .*reason="health check failed"/);
});

test("watcher and wake need their own readiness lines", (t) => {
  const s = sandbox(t);
  s.write("journal", 'Completion wake sweep {"lanes":11,"candidates":0,"unavailable":0,"interrupted":false}\n');
  assert.equal(s.run("wake", s.B).status, 0);
  assert.equal(s.unitDir("t3shepherd-completion-wake.service"), s.releaseB);
  const watcher = s.run("watcher", s.B);
  assert.equal(watcher.status, 1, "a wake sweep line must not satisfy the watcher");
  assert.equal(s.unitDir("t3shepherd-approval-watcher.service"), s.prevA);
});

test("an existing release that differs from the commit is refused, and a stale .partial is discarded", (t) => {
  const s = sandbox(t);
  mkdirSync(s.releaseB);
  writeFileSync(path.join(s.releaseB, "server.mjs"), "export const v = 'tampered';\n");
  const tampered = s.run("desk", s.B);
  assert.equal(tampered.status, 2);
  assert.match(tampered.stderr, /does not match a fresh archive/);
  rmSync(s.releaseB, { recursive: true });
  mkdirSync(s.releaseB + ".partial");
  writeFileSync(path.join(s.releaseB + ".partial", "INJECTED.js"), "bad");
  assert.equal(s.run("desk", s.B).status, 0);
  assert.equal(existsSync(path.join(s.releaseB, "INJECTED.js")), false);
  assert.equal(readFileSync(path.join(s.releaseB, ".source-sha"), "utf8").trim(), s.B);
});

test("a second deploy is refused while one holds the lock", async (t) => {
  const s = sandbox(t);
  mkdirSync(s.releases, { recursive: true });
  const holder = spawn("flock", [path.join(s.releases, ".deploy.lock"), "sleep", "5"]);
  t.after(() => holder.kill());
  await delay(300);
  const r = s.run("watcher", s.B);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /another deploy is running/);
});

test("--issue must be a number, and a failed comment does not fail a good deploy", (t) => {
  const s = sandbox(t);
  const bad = s.run("desk", s.B, "--issue", "--web");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--issue needs an issue number/);
  s.write("gh-comment-fail", "");
  const ok = s.run("desk", s.B, "--issue", "7");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /commenting on issue #7 failed/);
});

test("audit flags processes from the development checkout and survives a missing unit file", (t) => {
  const s = sandbox(t);
  const repo = path.join(path.dirname(s.releases), "repo");
  unlinkSync(path.join(s.units, "t3shepherd-completion-wake.service"));
  s.write("ps", `101 node ${repo}/scripts/team-mcp.mjs\n102 node /elsewhere/t3shepard-releases/x/scripts/team-mcp.mjs\n`);
  const r = s.run("audit");
  assert.equal(r.status, 3);
  assert.match(r.stdout, /STALE pid=101/);
  assert.doesNotMatch(r.stdout, /STALE pid=102/);
  assert.match(r.stdout, /^wake /m);
});

test("a symlink standing in for a tracked file is not accepted as the release", (t) => {
  const s = sandbox(t);
  mkdirSync(s.releaseB);
  execFileSync("sh", ["-c", `git -C "${path.join(path.dirname(s.releases), "repo")}" archive ${s.B} | tar -x -C "${s.releaseB}"`]);
  const real = path.join(path.dirname(s.releases), "elsewhere.mjs");
  writeFileSync(real, readFileSync(path.join(s.releaseB, "server.mjs")));
  unlinkSync(path.join(s.releaseB, "server.mjs"));
  symlinkSync(real, path.join(s.releaseB, "server.mjs"));
  const r = s.run("desk", s.B);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /does not match a fresh archive/);
});

test("without an InvocationID the watcher's readiness is not trusted", (t) => {
  const s = sandbox(t);
  s.write("journal", "Approval broker ready.\n");
  s.write("no-invocation", "");
  const r = s.run("watcher", s.B);
  assert.equal(r.status, 1);
  assert.equal(s.unitDir("t3shepherd-approval-watcher.service"), s.prevA);
});

test("a deploy marks its issues deployed through the release's status-label hook", (t) => {
  const s = sandbox(t, { statusHook: 0 });
  const r = s.run("desk", s.B, "--issue", "42");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const log = readFileSync(path.join(path.dirname(s.releases), "status-hook.log"), "utf8");
  assert.match(log, new RegExp(`^deployed --project t3shepherd --sha ${s.B} --issue 42$`, "m"));
});

test("a failing status-label hook warns but never undoes a verified deploy", (t) => {
  const s = sandbox(t, { statusHook: 1 });
  const r = s.run("desk", s.B);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status labels were not updated/);
  assert.equal(readlinkSync(s.current), s.releaseB);
});

test("the status-label hook is skipped when the GitHub repository is overridden", (t) => {
  const s = sandbox(t, { statusHook: 0 });
  const r = spawnSync("bash", [script, "desk", s.B, "--issue", "42"],
    { env: { ...s.env, T3_DEPLOY_GH_REPO: "fixture/test-fork" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status labels skipped/);
  assert.equal(existsSync(path.join(path.dirname(s.releases), "status-hook.log")), false);
});

test("a deploy with --skip-status defers deployment reporting and issue closure until qualification (#410)", (t) => {
  const s = sandbox(t, { statusHook: 0 });
  const r = s.run("desk", s.B, "--skip-status");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status labels skipped \(--skip-status\)/);
  assert.match(r.stdout, /after qualification run: node scripts\/status-label\.mjs deployed --project t3shepherd --sha [0-9a-f]{40}/);
  assert.equal(existsSync(path.join(path.dirname(s.releases), "status-hook.log")), false);
  assert.equal(readlinkSync(s.current), s.releaseB);
});

test("a deploy with --skip-status and --issue still defers the status hook and issue comment (#410)", (t) => {
  const s = sandbox(t, { statusHook: 0 });
  const r = s.run("desk", s.B, "--issue", "42", "--skip-status");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status labels skipped \(--skip-status\)/);
  assert.match(r.stdout, /--issue 42/);
  assert.equal(existsSync(path.join(path.dirname(s.releases), "status-hook.log")), false);
  const ghLog = path.join(s.state, "gh.log");
  const gh = existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "";
  assert.doesNotMatch(gh, /issue comment 42/);
});

test("the retry guidance for a failed hook keeps the issue number", (t) => {
  const s = sandbox(t, { statusHook: 1 });
  const r = s.run("desk", s.B, "--issue", "42");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status-label\.mjs deployed --project t3shepherd --sha [0-9a-f]{40} --issue 42/);
});

test("a desk deploy whose import graph has a missing module fails health and rolls back", (t) => {
  const s = sandbox(t);
  const repo = path.join(path.dirname(s.releases), "repo");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("checkout", "-q", "main");
  rmSync(path.join(repo, "public", "module.js"));
  git("add", "-A");
  git("commit", "-q", "-m", "drop module");
  const E = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", E);
  const r = s.run("desk", E);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /could not enumerate desk import graph/);
  assert.equal(readlinkSync(s.current), s.prevA);
});

test("deploy self-check passes when the executing script matches the target commit (--dry-run)", (t) => {
  const s = sandbox(t);
  const r = s.run("desk", s.B, "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run: gates passed/);
  assert.doesNotMatch(r.stderr, /REFUSED/);
  assert.equal(readlinkSync(s.current), s.prevA);
  assert.equal(existsSync(s.releaseB), false);
});

test("deploy self-check refuses when the executing script differs from the target commit", (t) => {
  const s = sandbox(t);
  const repo = path.join(path.dirname(s.releases), "repo");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("checkout", "-q", "main");
  writeFileSync(path.join(repo, "scripts", "deploy.sh"), "#!/bin/bash\necho different\n");
  git("add", "-A");
  git("commit", "-q", "-m", "tamper deploy.sh");
  const E = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", E);
  const r = s.run("desk", E, "--dry-run");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /executing deploy\.sh differs from/);
  assert.equal(readlinkSync(s.current), s.prevA);
  assert.equal(existsSync(path.join(s.releases, E.slice(0, 7))), false);
  assert.equal(existsSync(path.join(s.releases, ".deploy.lock")), false);
  assert.equal(existsSync(path.join(s.state, "systemctl.log")), false);
  assert.equal(existsSync(path.join(s.state, "deploy.log")), false);
});

test("deploy self-check refuses when the target commit has no scripts/deploy.sh", (t) => {
  const s = sandbox(t);
  const repo = path.join(path.dirname(s.releases), "repo");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("checkout", "-q", "main");
  rmSync(path.join(repo, "scripts", "deploy.sh"));
  git("add", "-A");
  git("commit", "-q", "-m", "remove deploy.sh");
  const E = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", E);
  const r = s.run("desk", E, "--dry-run");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /has no scripts\/deploy\.sh/);
  assert.equal(readlinkSync(s.current), s.prevA);
  assert.equal(existsSync(path.join(s.releases, E.slice(0, 7))), false);
  assert.equal(existsSync(path.join(s.releases, ".deploy.lock")), false);
});
