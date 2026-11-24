import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createMergeBroker, evaluateVerdicts, assertApiBase } from "../lib/merge-broker.mjs";

const REPO = "huntergdavis/t3shepherd";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);
const TOKEN = "ghs_FAKE_INSTALLATION_TOKEN_never_logged";
const AUTHOR = "thread-author";
const R1 = "thread-reviewer-1";
const R2 = "thread-reviewer-2";
const R3 = "thread-reviewer-3";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });

function verifyJwt(header) {
  const jwt = header?.replace(/^Bearer /, "") ?? "";
  const [h, p, s] = jwt.split(".");
  if (!s) return false;
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url"));
  return ok && JSON.parse(Buffer.from(p, "base64url")).iss === "5531872";
}

/** A fake GitHub REST + GraphQL API over loopback HTTP. */
async function fakeGitHub(overrides = {}) {
  const state = {
    pr: { number: 7, state: "open", merged: false, draft: false, node_id: "PR_node7", head: { sha: HEAD }, base: { ref: "main", repo: { full_name: REPO } }, mergeable: true, mergeable_state: "clean", merge_commit_sha: null },
    defaultBranch: "main",
    checkRuns: [{ name: "test", status: "completed", conclusion: "success" }],
    statuses: [],
    reviews: [],
    permissions: { contents: "write", pull_requests: "write", statuses: "write", checks: "read" },
    onReady: null,
    requests: [],
    ...overrides,
  };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    state.requests.push({ method: req.method, path, body, auth: req.headers.authorization });
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const repoPath = `/repos/${REPO}`;
    if (path.startsWith("/repos/") && !path.startsWith(repoPath)) return send(404, { message: "nope" });
    if (path === `${repoPath}/installation`) return verifyJwt(req.headers.authorization) ? send(200, { id: 77, permissions: state.permissions }) : send(401, {});
    if (path === "/app/installations/77/access_tokens" && req.method === "POST") return verifyJwt(req.headers.authorization) ? send(201, { token: TOKEN }) : send(401, {});
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "bad token" });
    const pr = state.pr;
    if (path === repoPath) return send(200, { default_branch: state.defaultBranch });
    if (path === `${repoPath}/pulls/7` && req.method === "GET") { state.onPrGet?.(state); return send(200, pr); }
    if (path === `${repoPath}/commits/${pr.head.sha}/check-runs` || path.endsWith("/check-runs")) {
      const sha = path.split("/")[5];
      const runs = sha === pr.head.sha ? state.checkRuns : [];
      return send(200, { total_count: runs.length, check_runs: runs });
    }
    if (path.endsWith("/status")) {
      const latest = new Map(state.statuses.map(s => [s.context, s]));
      return send(200, { state: "success", total_count: latest.size, statuses: [...latest.values()] });
    }
    if (path === "/graphql") {
      assert.match(body.query, /markPullRequestReadyForReview/);
      assert.equal(body.variables.id, "PR_node7");
      pr.draft = false;
      pr.mergeable_state = "clean";
      state.onReady?.(state);
      return send(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    }
    if (path === `${repoPath}/pulls/7/reviews` && req.method === "GET") return send(200, state.reviews);
    if (path === `${repoPath}/pulls/7/reviews` && req.method === "POST") {
      const review = { id: 900 + state.reviews.length, user: { login: "dunkingsheep-reviewer[bot]" }, state: body.event === "APPROVE" ? "APPROVED" : "COMMENTED", commit_id: body.commit_id, body: body.body };
      state.reviews.push(review);
      return send(200, review);
    }
    if (path.startsWith(`${repoPath}/statuses/`) && req.method === "POST") {
      state.statuses.push({ context: body.context, state: body.state });
      return send(201, { context: body.context, state: body.state });
    }
    if (path === `${repoPath}/pulls/7/merge` && req.method === "PUT") {
      if (body.sha !== pr.head.sha) return send(409, { message: "Head branch was modified" });
      if (state.mergeFailures > 0) { state.mergeFailures--; return send(405, { message: "secret upstream detail" }); }
      assert.equal(body.merge_method, "merge");
      Object.assign(pr, { merged: true, state: "closed", merge_commit_sha: MERGE_SHA });
      return send(200, { merged: true, sha: MERGE_SHA });
    }
    send(404, { message: "unhandled" });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  state.apiBase = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise(r => server.close(r));
  state.writes = () => state.requests.filter(r => r.method !== "GET" && !r.path.includes("access_tokens")).map(r => `${r.method} ${r.path.replace(`/repos/${REPO}`, "")}`);
  return state;
}

async function setup(t, overrides) {
  const dir = mkdtempSync(join(tmpdir(), "merge-broker-test-"));
  const gh = await fakeGitHub(overrides);
  writeFileSync(join(dir, "app.pem"), PEM, { mode: 0o600 });
  writeFileSync(join(dir, "app.json"), JSON.stringify({ id: 5531872, slug: "dunkingsheep-reviewer", pem: join(dir, "app.pem") }));
  const broker = createMergeBroker({ dbPath: join(dir, "merge-broker", "merge.db"), appConfigPath: join(dir, "app.json"), apiBase: gh.apiBase, pollDelayMs: 1, pollAttempts: 3, timeoutMs: 5000 });
  t.after(async () => { broker.close(); await gh.close(); rmSync(dir, { recursive: true, force: true }); });
  const pass = (reviewer, head = HEAD, verdict = "PASS") => broker.verdict({ repo: REPO, pr: "7", head, verdict, reviewer, author: AUTHOR, evidence: `evidence from ${reviewer}` });
  const accept = (head = HEAD) => broker.accept({ repo: REPO, pr: "7", head, author: AUTHOR });
  return { dir, gh, broker, pass, accept };
}

test("happy path: two distinct non-author PASSes, green checks, approve, status, merge", async t => {
  const { gh, broker, pass, accept } = await setup(t);
  const v1 = await pass(R1);
  const v2 = await pass(R2);
  assert.equal(v1.outcome, "verdict-recorded");
  const result = await accept();
  assert.equal(result.outcome, "merged", JSON.stringify(result));
  assert.equal(result.mergeSha, MERGE_SHA);
  assert.deepEqual(result.verdictIds, [v1.verdictId, v2.verdictId]);
  assert.deepEqual(gh.writes(), ["POST /pulls/7/reviews", "POST /statuses/" + HEAD, "PUT /pulls/7/merge"]);
  const review = gh.reviews[0];
  assert.equal(review.commit_id, HEAD);
  assert.match(review.body, new RegExp(`verdict #${v1.verdictId}: PASS from ${R1}`));
  assert.match(review.body, new RegExp(`verdict #${v2.verdictId}: PASS from ${R2}`));
  assert.match(review.body, /did not review the code/);
  assert.deepEqual(gh.statuses, [{ context: "dunkingsheep/review", state: "success" }]);
  const steps = broker.db.prepare("SELECT step, outcome FROM audit WHERE command = 'accept' ORDER BY id").all().map(r => `${r.step}:${r.outcome}`);
  assert.deepEqual(steps, ["verdicts:eligible", "credentials:ok", "gates:ok", "ready:skipped", "reverify:ok", "approve:done", "status:done", "merge:done", "verify:ok", "result:merged"]);
});

test("only one PASS is refused before any GitHub call", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  const result = await accept();
  assert.equal(result.outcome, "insufficient-pass");
  assert.equal(gh.requests.length, 0);
});

test("the same reviewer twice counts once", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R1);
  assert.equal((await accept()).outcome, "insufficient-pass");
  assert.equal(gh.requests.length, 0);
});

test("the author cannot be a reviewer", async t => {
  const { gh, broker, pass, accept } = await setup(t);
  const own = await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: AUTHOR, author: AUTHOR });
  assert.equal(own.outcome, "author-as-reviewer");
  // A verdict recorded under another claimed author cannot be laundered into acceptance.
  const laundered = await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: R1, author: "someone-else" });
  assert.equal(laundered.outcome, "verdict-recorded");
  await pass(R2).then(r => assert.equal(r.outcome, "author-mismatch"));
  assert.equal((await broker.accept({ repo: REPO, pr: 7, head: HEAD, author: R1 })).outcome, "author-mismatch");
  assert.equal((await accept()).outcome, "author-mismatch");
  assert.equal(gh.requests.length, 0);
  // The rule itself, independent of storage.
  const rows = [{ id: 1, reviewer: AUTHOR, author: AUTHOR, verdict: "PASS" }, { id: 2, reviewer: R1, author: AUTHOR, verdict: "PASS" }, { id: 3, reviewer: R2, author: AUTHOR, verdict: "PASS" }];
  assert.equal(evaluateVerdicts(rows, AUTHOR).code, "author-as-reviewer");
});

test("a later HOLD blocks, and HOLD wins over other PASSes until that reviewer converts", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  await pass(R3);
  await pass(R2, HEAD, "HOLD");
  assert.equal((await accept()).outcome, "hold");
  assert.equal(gh.requests.length, 0);
  await pass(R2, HEAD, "PASS");
  assert.equal((await accept()).outcome, "merged");
});

test("verdicts at another head never count", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1, OTHER);
  await pass(R2, OTHER);
  await pass(R1);
  assert.equal((await accept()).outcome, "insufficient-pass");
  assert.equal(gh.requests.length, 0);
  // Two PASSes at OTHER: acceptance at OTHER is refused live because the PR head is HEAD.
  const other = await accept(OTHER);
  assert.equal(other.outcome, "head-mismatch");
  assert.deepEqual(gh.writes(), []);
});

test("a head change between ready and merge stops before approval", async t => {
  const { gh, pass, accept } = await setup(t, {});
  gh.pr.draft = true;
  gh.pr.mergeable_state = "draft";
  gh.onReady = state => { state.pr.head.sha = OTHER; };
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "head-mismatch");
  assert.deepEqual(gh.writes(), ["POST /graphql"]);
  assert.equal(gh.pr.merged, false);
});

test("a head change after approval is refused at the merge pin", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  const original = gh.statuses.push.bind(gh.statuses);
  gh.statuses.push = s => { gh.pr.head.sha = OTHER; return original(s); };
  const result = await accept();
  assert.equal(result.outcome, "head-changed");
  assert.equal(gh.pr.merged, false);
  assert.ok(!gh.writes().includes("PUT /pulls/7/merge"));
});

test("a pending check run or pending commit status blocks every write", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.checkRuns.push({ name: "slow", status: "in_progress", conclusion: null });
  const run = await accept();
  assert.equal(run.outcome, "checks-pending");
  assert.deepEqual(run.detail.pending, ["slow"]);
  gh.checkRuns.pop();
  gh.statuses.push({ context: "ci/legacy", state: "pending" });
  assert.equal((await accept()).outcome, "checks-pending");
  assert.deepEqual(gh.writes(), []);
});

test("a failing check run or failing status blocks; absent checks block", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.checkRuns.push({ name: "lint", status: "completed", conclusion: "failure" });
  assert.equal((await accept()).outcome, "checks-failing");
  gh.checkRuns.pop();
  gh.statuses.push({ context: "ci/legacy", state: "error" });
  assert.equal((await accept()).outcome, "checks-failing");
  gh.statuses.pop();
  gh.checkRuns.length = 0;
  assert.equal((await accept()).outcome, "checks-absent");
  assert.deepEqual(gh.writes(), []);
});

test("a draft is marked ready by the app, then re-checked, then merged", async t => {
  const { gh, pass, accept } = await setup(t);
  gh.pr.draft = true;
  gh.pr.mergeable_state = "draft";
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "merged");
  assert.deepEqual(gh.writes(), ["POST /graphql", "POST /pulls/7/reviews", "POST /statuses/" + HEAD, "PUT /pulls/7/merge"]);
  assert.ok(gh.requests.filter(r => r.path === "/graphql").every(r => r.auth === `Bearer ${TOKEN}`));
});

test("unknown mergeability is polled, and a conflicting PR is refused", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.pr.mergeable = false;
  gh.pr.mergeable_state = "dirty";
  assert.equal((await accept()).outcome, "not-mergeable");
  assert.deepEqual(gh.writes(), []);
  gh.pr.mergeable = null;
  gh.pr.mergeable_state = "unknown";
  let polls = 0;
  gh.onPrGet = state => { if (++polls === 3) Object.assign(state.pr, { mergeable: true, mergeable_state: "clean" }); };
  assert.equal((await accept()).outcome, "merged");
});

test("an idempotent rerun skips finished steps and reports already merged", async t => {
  const { gh, broker, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  // First attempt approves and posts status, then the merge fails upstream.
  gh.mergeFailures = 1;
  const first = await accept();
  assert.equal(first.outcome, "merge-failed");
  assert.ok(!JSON.stringify(first).includes("secret upstream detail"));
  const second = await accept();
  assert.equal(second.outcome, "merged");
  assert.equal(gh.reviews.length, 1, "no second approval");
  assert.equal(gh.requests.filter(r => r.method === "POST" && r.path.includes("/statuses/")).length, 1, "no second status");
  const third = await accept();
  assert.equal(third.outcome, "already-merged");
  assert.equal(third.mergeSha, MERGE_SHA);
  assert.equal(gh.requests.filter(r => r.method === "PUT").length, 2);
  const skipped = broker.db.prepare("SELECT step FROM audit WHERE outcome = 'skipped' ORDER BY id").all().map(r => r.step);
  assert.deepEqual(skipped, ["ready", "ready", "approve", "status", "merge"]);
});

test("a repo not on the allow-list is refused for every command", async t => {
  const { gh, broker } = await setup(t);
  for (const result of [
    await broker.verdict({ repo: "huntergdavis/other", pr: 7, head: HEAD, verdict: "PASS", reviewer: R1, author: AUTHOR }),
    await broker.accept({ repo: "huntergdavis/other", pr: 7, head: HEAD, author: AUTHOR }),
    await broker.status({ repo: "huntergdavis/other", pr: 7 }),
  ]) assert.equal(result.outcome, "repo-not-allowed");
  assert.equal(gh.requests.length, 0);
});

test("base must be the default branch, and the PR must be open", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.pr.base.ref = "release";
  assert.equal((await accept()).outcome, "base-not-default");
  gh.pr.base.ref = "main";
  gh.pr.state = "closed";
  assert.equal((await accept()).outcome, "pr-not-open");
  assert.deepEqual(gh.writes(), []);
});

test("insufficient app permissions refuse before minting a token", async t => {
  const { gh, pass, accept } = await setup(t);
  gh.permissions = { contents: "write", pull_requests: "write", statuses: "read" };
  await pass(R1);
  await pass(R2);
  assert.equal((await accept()).outcome, "app-permissions-insufficient");
  assert.ok(!gh.requests.some(r => r.path.includes("access_tokens")));
});

test("status reports verdicts, live checks and audit; secrets never reach output or storage", async t => {
  const { dir, gh, broker, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  await accept();
  const status = await broker.status({ repo: REPO, pr: 7 });
  assert.equal(status.outcome, "status");
  assert.equal(status.verdicts.length, 2);
  assert.equal(status.evaluations[HEAD].code, "eligible");
  assert.equal(status.live.merged, true);
  assert.equal(status.live.checkRuns[0].name, "test");
  assert.ok(status.audit.some(r => r.step === "merge" && r.outcome === "done"));
  const everything = JSON.stringify(status) + readFileSync(join(dir, "merge-broker", "merge.db")).toString("latin1");
  assert.ok(!everything.includes(TOKEN));
  assert.ok(!everything.includes("PRIVATE KEY"));
  assert.ok(!everything.includes(PEM.split("\n")[1]));
  // Raw upstream bodies are not echoed in errors.
  gh.permissions = null;
  const broken = await broker.status({ repo: REPO, pr: 7 });
  assert.equal(broken.live.error, "app-permissions-insufficient");
});

test("audit and verdicts are append-only", async t => {
  const { broker, pass } = await setup(t);
  await pass(R1);
  assert.throws(() => broker.db.exec("UPDATE verdicts SET verdict = 'PASS'"), /append-only/);
  assert.throws(() => broker.db.exec("DELETE FROM verdicts"), /append-only/);
  assert.throws(() => broker.db.exec("DELETE FROM audit"), /append-only/);
});

test("credentials only go to api.github.com or loopback", () => {
  assert.equal(assertApiBase("https://api.github.com"), "https://api.github.com");
  assert.equal(assertApiBase("http://127.0.0.1:4000"), "http://127.0.0.1:4000");
  for (const bad of ["https://evil.example", "http://10.0.0.1:80", "http://127.0.0.1:4000/x", "ftp://127.0.0.1"]) {
    assert.throws(() => assertApiBase(bad), /api.github.com or a loopback/);
  }
});

test("CLI prints one JSON line with an outcome and exit code", async t => {
  const { dir, gh } = await setup(t);
  const run = args => promisify(execFile)(process.execPath, ["scripts/merge-broker.mjs", ...args], {
    env: { ...process.env, DESK_DATA: join(dir, "desk"), MERGE_BROKER_APP_CONFIG: join(dir, "app.json"), MERGE_BROKER_GITHUB_API: gh.apiBase, MERGE_BROKER_POLL_MS: "1" },
  }).then(r => ({ code: 0, out: r.stdout }), e => ({ code: e.code, out: e.stdout }));
  const line = r => { const lines = r.out.trim().split("\n"); assert.equal(lines.length, 1); return JSON.parse(lines[0]); };
  for (const reviewer of [R1, R2]) {
    const r = await run(["verdict", "--repo", REPO, "--pr", "7", "--head", HEAD, "--verdict", "PASS", "--reviewer", reviewer, "--author", AUTHOR, "--evidence", "focused tests"]);
    assert.equal(r.code, 0);
    assert.equal(line(r).outcome, "verdict-recorded");
  }
  const accepted = await run(["accept", "--repo", REPO, "--pr", "7", "--head", HEAD, "--author", AUTHOR]);
  assert.equal(accepted.code, 0);
  assert.deepEqual([line(accepted).outcome, line(accepted).mergeSha], ["merged", MERGE_SHA]);
  assert.ok(!accepted.out.includes(TOKEN));
  const bad = await run(["accept", "--repo", REPO, "--pr", "7"]);
  assert.equal(bad.code, 2);
  assert.equal(line(bad).outcome, "invalid-arguments");
  const evil = await promisify(execFile)(process.execPath, ["scripts/merge-broker.mjs", "status", "--repo", REPO, "--pr", "7"], {
    env: { ...process.env, DESK_DATA: join(dir, "desk"), MERGE_BROKER_APP_CONFIG: join(dir, "app.json"), MERGE_BROKER_GITHUB_API: "https://evil.example" },
  }).then(() => null, e => e);
  assert.equal(JSON.parse(evil.stdout).outcome, "invalid-arguments");
});
