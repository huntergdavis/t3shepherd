import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const script = path.resolve("scripts/deploy.sh");

// A sandbox with a git repo (A <- B on origin/main, C off main), a releases folder,
// unit files, and stub gh/systemctl/journalctl/curl/ps on PATH driven by files in the sandbox.
function sandbox(t) {
  const root = mkdtempSync(path.join(tmpdir(), "t3-deploy-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo"), releases = path.join(root, "releases"), units = path.join(root, "units");
  const bin = path.join(root, "bin"), state = path.join(root, "state");
  for (const dir of [repo, releases, units, bin, state]) mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  const commit = (body) => {
    writeFileSync(path.join(repo, "server.mjs"), body);
    git("add", "-A");
    git("commit", "-q", "-m", body);
    return git("rev-parse", "HEAD");
  };
  const A = commit("export const v = 1;\n"), B = commit("export const v = 2;\n");
  git("update-ref", "refs/remotes/origin/main", B);
  git("checkout", "-q", "-b", "side", A);
  const C = commit("export const v = 3;\n");
  git("checkout", "-q", "main");
  const stage = (sha) => {
    const dir = path.join(releases, sha.slice(0, 7));
    mkdirSync(dir);
    execFileSync("sh", ["-c", `git -C "${repo}" archive ${sha} | tar -x -C "${dir}"`]);
    writeFileSync(path.join(dir, ".source-sha"), sha + "\n");
    return dir;
  };
  const prevA = stage(A);
  const current = path.join(root, "current");
  symlinkSync(prevA, current);
  for (const unit of ["t3shepherd-approval-watcher.service", "t3shepherd-completion-wake.service"])
    writeFileSync(path.join(units, unit), `[Service]\nWorkingDirectory=${prevA}\nExecStart=/bin/true\n`);
  const stub = (name, body) => {
    writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub("gh", `if [ "$1" = run ]; then cat "${state}/runs.json"; else echo "$@" >> "${state}/gh.log"; fi\n`);
  stub("systemctl", `echo "$@" >> "${state}/systemctl.log"
case "$*" in
  *is-active*) cat "${state}/active" 2>/dev/null || echo active ;;
  *NRestarts*) echo 0 ;;
esac\n`);
  stub("journalctl", `cat "${state}/journal" 2>/dev/null; exit 0\n`);
  stub("curl", `echo 200\n`);
  stub("ps", `cat "${state}/ps" 2>/dev/null; exit 0\n`);
  writeFileSync(path.join(state, "runs.json"), JSON.stringify([{ databaseId: 7, status: "completed", conclusion: "success" }]));
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, T3_DEPLOY_REPO: repo, T3_DEPLOY_RELEASES: releases,
    T3_DEPLOY_CURRENT: current, T3_DEPLOY_UNITS: units, T3_DEPLOY_LOG: path.join(state, "deploy.log"),
    T3_DEPLOY_NO_FETCH: "1", T3_DEPLOY_HEALTH_TIMEOUT: "2", T3_DEPLOY_SETTLE: "0", T3_DEPLOY_TEAM_CHECK: "0",
  };
  const run = (...args) => spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
  const write = (name, text) => writeFileSync(path.join(state, name), text);
  const unitDir = (unit) => readFileSync(path.join(units, unit), "utf8").match(/^WorkingDirectory=(.*)$/m)[1];
  return { A, B, C, prevA, releases, current, state, run, write, unitDir };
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
  assert.equal(existsSync(path.join(s.releases, s.B.slice(0, 7))), false);
});

test("desk deploy switches the symlink, restarts, passes health and writes a receipt", (t) => {
  const s = sandbox(t);
  const r = s.run("desk", s.B, "--issue", "42");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const dir = path.join(s.releases, s.B.slice(0, 7));
  assert.equal(readlinkSync(s.current), dir);
  assert.match(readFileSync(path.join(s.state, "systemctl.log"), "utf8"), /restart t3shepherd\.service/);
  assert.match(readFileSync(path.join(dir, ".vp-deploy-receipt"), "utf8"), /deployed .*rollback target/);
  assert.match(readFileSync(path.join(s.state, "deploy.log"), "utf8"), /deployed desk/);
  assert.match(readFileSync(path.join(s.state, "gh.log"), "utf8"), /issue comment 42/);
});

test("watcher deploy waits for readiness, and a failed health check rolls back", (t) => {
  const s = sandbox(t);
  s.write("journal", "nothing useful\n");
  const failed = s.run("watcher", s.B);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /rolling back/);
  assert.equal(s.unitDir("t3shepherd-approval-watcher.service"), s.prevA);
  assert.match(readFileSync(path.join(s.state, "deploy.log"), "utf8"), /rollback-unhealthy watcher|rolled-back watcher/);
  s.write("journal", "Approval broker ready. Role claims are procedural.\n");
  const ok = s.run("watcher", s.B);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(s.unitDir("t3shepherd-approval-watcher.service"), path.join(s.releases, s.B.slice(0, 7)));
});

test("wake deploy requires one complete sweep", (t) => {
  const s = sandbox(t);
  s.write("journal", 'Completion wake sweep {"lanes":11,"candidates":0,"unavailable":0,"interrupted":false}\n');
  const r = s.run("wake", s.B);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(s.unitDir("t3shepherd-completion-wake.service"), path.join(s.releases, s.B.slice(0, 7)));
});

test("audit flags processes that still run from the development checkout", (t) => {
  const s = sandbox(t);
  const repo = path.dirname(s.releases) + "/repo";
  s.write("ps", `101 node ${repo}/scripts/team-mcp.mjs\n102 node /elsewhere/t3shepard-releases/x/scripts/team-mcp.mjs\n`);
  const r = s.run("audit");
  assert.equal(r.status, 3);
  assert.match(r.stdout, /STALE pid=101/);
  assert.doesNotMatch(r.stdout, /STALE pid=102/);
});
