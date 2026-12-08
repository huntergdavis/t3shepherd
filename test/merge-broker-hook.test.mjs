// #130: the merge broker's status-label hook is best effort. A missing, failing or
// hanging hook never changes the broker's stdout line, outcome, merge SHA or exit code,
// and the hook sees only a minimal receipt and environment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { createMergeBroker } from "../lib/merge-broker.mjs";

const REPO = "huntergdavis/t3shepherd";
const HEAD = "a".repeat(40);
const MERGE_SHA = "c".repeat(40);
const TOKEN = "ghs_FAKE_HOOK_TEST_TOKEN";
const AUTHOR = "bdcc7b39-7954-4080-a98c-effcd9303c12";
const R1 = `team-${"0123456789abcdef".repeat(2)}`;
const R2 = `mcp:launch:${"0123456789abcdef".repeat(4)}`;
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const PERMS = { contents: "write", pull_requests: "write", statuses: "write", checks: "read" };

/** Minimal fake GitHub: enough for a full merge (merged) or a rerun (already-merged). */
async function fakeGitHub({ merged }) {
  const pr = { number: 7, state: merged ? "closed" : "open", merged, draft: false, node_id: "PR_7", head: { sha: HEAD }, base: { ref: "main", sha: "d".repeat(40), repo: { full_name: REPO } }, mergeable: true, mergeable_state: "clean", merge_commit_sha: merged ? MERGE_SHA : null };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, "http://x").pathname;
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const base = `/repos/${REPO}`;
    if (path === `${base}/installation`) return send(200, { id: 77, permissions: PERMS });
    if (path === "/app/installations/77/access_tokens") return send(201, { token: TOKEN, permissions: PERMS, repositories: [{ full_name: REPO }] });
    if (path === base) return send(200, { default_branch: "main" });
    if (path === `${base}/pulls/7` && req.method === "GET") return send(200, pr);
    if (path.endsWith("/check-runs")) return send(200, { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] });
    if (path.endsWith("/status")) return send(200, { state: "success", total_count: 0, statuses: [] });
    if (path === `${base}/pulls/7/reviews` && req.method === "GET") return send(200, []);
    if (path === `${base}/pulls/7/reviews`) return send(200, { id: 1, state: "APPROVED", commit_id: HEAD });
    if (path.startsWith(`${base}/statuses/`)) return send(201, { state: "success" });
    if (path === `${base}/pulls/7/merge`) { Object.assign(pr, { merged: true, state: "closed", merge_commit_sha: MERGE_SHA }); return send(200, { merged: true, sha: MERGE_SHA }); }
    send(404, {});
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { apiBase: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

const HOOKS = {
  recording: `import { readFileSync, writeFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
writeFileSync(new URL("./hook-record.json", import.meta.url), JSON.stringify({ argv: process.argv.slice(2), input, env: Object.keys(process.env).sort(), canary: process.env.SECRET_CANARY ?? null }));
process.stdout.write('{"ok":true,"command":"merged"}\\n');`,
  failing: `process.stderr.write("labels: gh refused\\n"); process.exit(3);`,
  throwing: `throw new Error("hook bug");`,
  hanging: `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
  // An execFile'd gh stand-in the hook waits on forever, as a stuck \`gh api\` call would.
  "descendant-hang": `import { execFile } from "node:child_process";
execFile(process.execPath, [new URL("./fake-gh.mjs", import.meta.url).pathname], () => {});
process.on("SIGTERM", () => {});`,
  // The hook exits 0 but leaves its gh stand-in running.
  "descendant-orphan": `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
spawn(process.execPath, [new URL("./fake-gh.mjs", import.meta.url).pathname], { stdio: "ignore" });
const pidFile = new URL("./gh.pid", import.meta.url);
const wait = setInterval(() => { if (existsSync(pidFile)) { clearInterval(wait); process.exit(0); } }, 10);`,
};
const FAKE_GH = `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(new URL("./gh.pid", import.meta.url), String(process.pid));
setInterval(() => {}, 1000);`;

/** Gone or a zombie awaiting its reaper: either way it can no longer act. */
function stopped(pid) {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] === "Z"; } catch { return true; }
}

/** A copy of the broker in a scratch tree, so the hook beside it can be swapped per case. */
async function scenario(t, { hook, merged = true, verdicts = [R1, R2] }) {
  const dir = mkdtempSync(join(tmpdir(), "merge-broker-hook-"));
  const gh = await fakeGitHub({ merged });
  t.after(async () => { await gh.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const sub of ["scripts", "lib", "desk/merge-broker"]) mkdirSync(join(dir, sub), { recursive: true });
  copyFileSync(new URL("../scripts/merge-broker.mjs", import.meta.url), join(dir, "scripts/merge-broker.mjs"));
  copyFileSync(new URL("../lib/merge-broker.mjs", import.meta.url), join(dir, "lib/merge-broker.mjs"));
  copyFileSync(new URL("../lib/approval-role-registry.mjs", import.meta.url), join(dir, "lib/approval-role-registry.mjs"));
  if (hook) writeFileSync(join(dir, "scripts/status-label.mjs"), HOOKS[hook]);
  writeFileSync(join(dir, "scripts/fake-gh.mjs"), FAKE_GH);
  writeFileSync(join(dir, "app.pem"), PEM, { mode: 0o600 });
  writeFileSync(join(dir, "app.json"), JSON.stringify({ id: 5531872, slug: "dunkingsheep-reviewer", pem: join(dir, "app.pem") }));
  const seed = createMergeBroker({ dbPath: join(dir, "desk/merge-broker/merge.db"), appConfigPath: join(dir, "app.json"), apiBase: gh.apiBase });
  for (const reviewer of verdicts) assert.equal((await seed.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer, author: AUTHOR })).outcome, "verdict-recorded");
  seed.close();
  const started = Date.now();
  const run = await new Promise(resolve => execFile(process.execPath, [join(dir, "scripts/merge-broker.mjs"), "accept", "--repo", REPO, "--pr", "7", "--head", HEAD, "--author", AUTHOR], {
    env: { ...process.env, DESK_DATA: join(dir, "desk"), MERGE_BROKER_APP_CONFIG: join(dir, "app.json"), MERGE_BROKER_GITHUB_API: gh.apiBase, MERGE_BROKER_POLL_MS: "1", MERGE_BROKER_HOOK_TIMEOUT_MS: "1500", SECRET_CANARY: "must-not-reach-hook" },
    timeout: 120_000,
  }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  const lines = run.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `exactly one stdout line: ${run.stdout}`);
  const record = join(dir, "scripts/hook-record.json");
  const ghPid = join(dir, "scripts/gh.pid");
  // Read immediately at broker completion, before any test cleanup.
  const descendant = existsSync(ghPid) ? Number(readFileSync(ghPid, "utf8")) : null;
  const descendantStopped = descendant ? stopped(descendant) : null;
  if (descendant && !descendantStopped) try { process.kill(descendant, "SIGKILL"); } catch { /* gone */ }
  return { ...run, result: JSON.parse(lines[0]), elapsed: Date.now() - started, descendant, descendantStopped, record: existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null };
}

const expectMerged = (run, outcome) => {
  assert.equal(run.code, 0);
  assert.equal(run.result.ok, true);
  assert.equal(run.result.outcome, outcome);
  assert.equal(run.result.mergeSha, MERGE_SHA);
  assert.ok(!run.stdout.includes(TOKEN) && !run.stderr.includes(TOKEN));
};

test("a verified merge hands the hook only the receipt and a minimal environment", async t => {
  const run = await scenario(t, { hook: "recording", merged: false });
  expectMerged(run, "merged");
  assert.deepEqual(run.record.argv, ["merged-from-broker"]);
  assert.deepEqual(JSON.parse(run.record.input), { repo: REPO, pr: 7, head: HEAD, outcome: "merged", mergeSha: MERGE_SHA });
  assert.equal(run.record.canary, null);
  assert.ok(run.record.env.every(name => !name.startsWith("MERGE_BROKER_")), run.record.env.join(","));
  assert.ok(run.record.env.includes("DESK_DATA") && run.record.env.includes("PATH"));
  assert.match(run.stderr, /"command":"merged"/, "hook stdout is forwarded to stderr, not stdout");
});

test("already-merged reruns also run the hook", async t => {
  const run = await scenario(t, { hook: "recording", merged: true });
  expectMerged(run, "already-merged");
  assert.equal(JSON.parse(run.record.input).outcome, "already-merged");
});

test("a missing hook leaves the outcome, SHA and exit code unchanged", async t => {
  const run = await scenario(t, { hook: null });
  expectMerged(run, "already-merged");
  assert.match(run.stderr, /status labels not updated \(exit 1\)/);
});

test("a failing or throwing hook leaves the outcome, SHA and exit code unchanged", async t => {
  for (const hook of ["failing", "throwing"]) {
    const run = await scenario(t, { hook });
    expectMerged(run, "already-merged");
    assert.match(run.stderr, /status labels not updated \(exit [13]\)/, hook);
  }
});

test("a hanging hook that ignores SIGTERM is killed at the bound; outcome unchanged", async t => {
  const run = await scenario(t, { hook: "hanging" });
  expectMerged(run, "already-merged");
  assert.match(run.stderr, /status labels not updated \(timed out\)/);
});

test("a refused accept never runs the hook", async t => {
  const run = await scenario(t, { hook: "recording", verdicts: [R1] });
  assert.equal(run.code, 2);
  assert.equal(run.result.outcome, "insufficient-pass");
  assert.equal(run.record, null);
  assert.ok(!run.stderr.includes("status labels"));
});

test("a timed-out hook's gh descendant is stopped by broker completion", async t => {
  const run = await scenario(t, { hook: "descendant-hang" });
  expectMerged(run, "already-merged");
  assert.match(run.stderr, /status labels not updated \(timed out\)/);
  assert.ok(run.descendant, "the gh stand-in started");
  assert.equal(run.descendantStopped, true, "no gh stand-in survives the broker");
  assert.ok(!run.stderr.includes("did not stop"));
});

test("a gh descendant left behind by a hook that exited 0 is stopped too", async t => {
  const run = await scenario(t, { hook: "descendant-orphan" });
  expectMerged(run, "already-merged");
  assert.ok(!run.stderr.includes("status labels not updated"), run.stderr);
  assert.ok(run.descendant, "the gh stand-in started");
  assert.equal(run.descendantStopped, true, "no gh stand-in survives the broker");
});
