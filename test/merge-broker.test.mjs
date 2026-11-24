import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createMergeBroker, evaluateVerdicts, assertApiBase, canonicalThread, publishable } from "../lib/merge-broker.mjs";
import { DatabaseSync } from "node:sqlite";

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
    if (path === "/app/installations/77/access_tokens" && req.method === "POST") {
      if (!verifyJwt(req.headers.authorization)) return send(401, {});
      // Mirrors the live API for this app: a requested permissions subset is refused with 422.
      if (body?.permissions) return send(422, { message: "permissions subset refused" });
      if (JSON.stringify(body) !== JSON.stringify({ repositories: ["t3shepherd"] })) return send(422, {});
      return send(201, { token: TOKEN, permissions: state.mintPermissions ?? state.permissions, repositories: state.mintRepositories ?? [{ full_name: REPO }] });
    }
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

async function setup(t, overrides, brokerOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "merge-broker-test-"));
  const gh = await fakeGitHub(overrides);
  writeFileSync(join(dir, "app.pem"), PEM, { mode: 0o600 });
  writeFileSync(join(dir, "app.json"), JSON.stringify({ id: 5531872, slug: "dunkingsheep-reviewer", pem: join(dir, "app.pem") }));
  const broker = createMergeBroker({ dbPath: join(dir, "merge-broker", "merge.db"), appConfigPath: join(dir, "app.json"), apiBase: gh.apiBase, pollDelayMs: 1, pollAttempts: 3, timeoutMs: 5000, ...brokerOptions });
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
  assert.deepEqual(steps, ["verdicts:eligible", "credentials:ok", "gates:ok", "ready:skipped", "reverify:ok", "approve:attempt", "approve:done", "status:attempt", "status:done", "merge:attempt", "merge:done", "verify:ok", "result:merged"]);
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
  const rows = [{ id: 1, reviewer_key: AUTHOR, author_key: AUTHOR, verdict: "PASS" }, { id: 2, reviewer_key: R1, author_key: AUTHOR, verdict: "PASS" }, { id: 3, reviewer_key: R2, author_key: AUTHOR, verdict: "PASS" }];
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

test("aliases of one thread collapse: case, percent-encoding and t3-thread URIs", async t => {
  const uuid = "bdcc7b39-7954-4080-a98c-effcd9303c12";
  const delegated = "thread:delegated-task:command:mcp:2e054e88";
  for (const alias of [uuid.toUpperCase(), `t3-thread://v2/934455b2/${uuid}`, `T3-THREAD://v2/other-env/${uuid.toUpperCase()}/`, encodeURIComponent(uuid)]) {
    assert.equal(canonicalThread(alias), uuid, alias);
  }
  assert.equal(canonicalThread(`t3-thread://v2/934455b2/${encodeURIComponent(delegated)}`), delegated);
  assert.equal(canonicalThread(encodeURIComponent(encodeURIComponent(delegated))), delegated);
  for (const bad of ["", "has space", "https://example/x", "a/b", "%E0%A4%A", "%C3%A9", "x".repeat(513)]) assert.equal(canonicalThread(bad), null, bad);

  const { gh, broker, accept } = await setup(t);
  const record = (reviewer, author = AUTHOR) => broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer, author });
  assert.equal((await record("thread-reviewer-1")).outcome, "verdict-recorded");
  assert.equal((await record("THREAD-REVIEWER-1")).outcome, "verdict-recorded");
  assert.equal((await record("t3-thread://v2/env/thread%2Dreviewer%2D1")).outcome, "verdict-recorded");
  assert.equal((await accept()).outcome, "insufficient-pass", "three spellings of one reviewer are one PASS");
  // The author under any spelling is refused as a reviewer, and the author key must match.
  assert.equal((await record("THREAD-AUTHOR")).outcome, "author-as-reviewer");
  assert.equal((await record("t3-thread://v2/env/thread-author")).outcome, "author-as-reviewer");
  assert.equal((await record(R2, "Thread-Author")).outcome, "verdict-recorded", "an author alias is the same author");
  assert.equal((await broker.accept({ repo: REPO, pr: 7, head: HEAD, author: "t3-thread://v2/env/THREAD-AUTHOR" })).outcome, "merged");
  assert.equal(gh.pr.merged, true);
});

test("an author alias recorded as a reviewer elsewhere cannot launder acceptance", () => {
  const rows = [
    { id: 1, reviewer_key: R1, author_key: AUTHOR, verdict: "PASS" },
    { id: 2, reviewer_key: canonicalThread("THREAD-AUTHOR"), author_key: AUTHOR, verdict: "PASS" },
  ];
  assert.equal(evaluateVerdicts(rows, AUTHOR).code, "author-as-reviewer");
});

test("a HOLD racing the accept: refused while the lease is held, and a raw HOLD is caught at the next write fence", async t => {
  const { dir, gh, broker, pass, accept } = await setup(t);
  gh.pr.draft = true;
  gh.pr.mergeable_state = "draft";
  await pass(R1);
  await pass(R2);
  // A second broker on the same database, as a separate coordinator process would be.
  const other = createMergeBroker({ dbPath: join(dir, "merge-broker", "merge.db"), appConfigPath: join(dir, "app.json"), apiBase: gh.apiBase });
  t.after(() => other.close());
  let racing;
  gh.onReady = () => { racing = other.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "HOLD", reviewer: R2, author: AUTHOR }); };
  const first = await accept();
  assert.equal(first.outcome, "merged");
  assert.equal((await racing).outcome, "accept-in-progress", "the HOLD is not silently recorded behind a running accept");

  // Bypassing the broker (same-UID raw write) during the ready step is still caught before approval.
  const { gh: gh2, broker: b2, pass: pass2, accept: accept2 } = await setup(t);
  gh2.pr.draft = true;
  gh2.pr.mergeable_state = "draft";
  await pass2(R1);
  await pass2(R2);
  gh2.onReady = () => {
    const raw = new DatabaseSync(b2.db.location());
    raw.prepare("INSERT INTO verdicts (attempt_id, repo, pr, head, reviewer, reviewer_key, author, author_key, verdict, recorded_at) VALUES ('raw', ?, 7, ?, ?, ?, ?, ?, 'HOLD', ?)").run(REPO, HEAD, R2, R2, AUTHOR, AUTHOR, new Date().toISOString());
    raw.close();
  };
  const second = await accept2();
  assert.equal(second.outcome, "hold");
  assert.equal(second.detail.step, "approve");
  assert.deepEqual(gh2.writes(), ["POST /graphql"]);
  assert.equal(gh2.pr.merged, false);
});

test("once the lease is released, a later verdict records normally", async t => {
  const { broker, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  assert.equal((await accept()).outcome, "merged");
  assert.equal((await pass(R3)).outcome, "verdict-recorded");
  assert.equal(broker.db.prepare("SELECT count(*) AS n FROM leases").get().n, 0);
});

test("token mint sends only the repository filter and checks the response scope", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.mintRepositories = [{ full_name: REPO }, { full_name: "huntergdavis/poolrad-decomp" }];
  assert.equal((await accept()).outcome, "token-scope-mismatch");
  gh.mintRepositories = undefined;
  gh.mintPermissions = { contents: "write", pull_requests: "write", statuses: "write", metadata: "read" };
  assert.equal((await accept()).outcome, "app-permissions-insufficient");
  assert.deepEqual(gh.writes(), []);
  const mint = gh.requests.find(r => r.path.includes("access_tokens"));
  assert.deepEqual(mint.body, { repositories: ["t3shepherd"] });
});

test("pagination ignores an understated total_count and fails closed on short or endless listings", async t => {
  const runs = Array.from({ length: 150 }, (_, i) => ({ name: `job${i}`, status: "completed", conclusion: i === 140 ? "failure" : "success" }));
  let mode = "understated";
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/check-runs")) {
      const page = Number(u.searchParams.get("page"));
      const per = Number(u.searchParams.get("per_page"));
      if (mode === "endless") return Response.json({ total_count: 99999, check_runs: Array.from({ length: per }, (_, i) => ({ name: `n${i}`, status: "completed", conclusion: "success" })) });
      if (mode === "short") return Response.json({ total_count: 150, check_runs: page === 1 ? runs.slice(0, 50) : [] });
      return Response.json({ total_count: 100, check_runs: runs.slice((page - 1) * per, page * per) });
    }
    return fetch(url, opts);
  };
  const { gh, pass, accept } = await setup(t, {}, { fetch: fetchImpl });
  await pass(R1);
  await pass(R2);
  const understated = await accept();
  assert.equal(understated.outcome, "checks-failing");
  assert.deepEqual(understated.detail.failing, ["job140"]);
  mode = "short";
  assert.equal((await accept()).outcome, "github-error");
  mode = "endless";
  assert.match((await accept()).message, /Too many pages/);
  assert.deepEqual(gh.writes(), []);
});

test("a lost merge response is resolved from GitHub's record, and a write-ahead row precedes it", async t => {
  let drop = true;
  const fetchImpl = async (url, opts) => {
    const response = await fetch(url, opts);
    if (drop && opts.method === "PUT") { drop = false; throw new TypeError("socket hang up"); }
    return response;
  };
  const { broker, pass, accept } = await setup(t, {}, { fetch: fetchImpl });
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "merged");
  assert.equal(result.mergeSha, MERGE_SHA);
  const steps = broker.db.prepare("SELECT step, outcome FROM audit WHERE command = 'accept' ORDER BY id").all().map(r => `${r.step}:${r.outcome}`);
  assert.deepEqual(steps.slice(-4), ["merge:attempt", "merge:recovered", "verify:ok", "result:merged"]);
});

test("a lost merge response with no merge upstream is reported as uncertain, not merged", async t => {
  const fetchImpl = async (url, opts) => {
    if (opts.method === "PUT") throw new TypeError("socket hang up");
    return fetch(url, opts);
  };
  const { gh, pass, accept } = await setup(t, {}, { fetch: fetchImpl });
  await pass(R1);
  await pass(R2);
  assert.equal((await accept()).outcome, "merge-uncertain");
  assert.equal(gh.pr.merged, false);
});

test("a locked audit store after the merge still reports merged with the merge SHA", async t => {
  const { gh, broker, pass, accept } = await setup(t, {}, { busyTimeoutMs: 200 });
  await pass(R1);
  await pass(R2);
  let lock;
  const mergeHandler = gh.requests.push.bind(gh.requests);
  gh.requests.push = r => {
    if (r.method === "PUT" && !lock) {
      lock = new DatabaseSync(broker.db.location());
      lock.exec("PRAGMA busy_timeout = 100; BEGIN IMMEDIATE");
    }
    return mergeHandler(r);
  };
  const result = await accept();
  lock.exec("ROLLBACK");
  lock.close();
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "merged");
  assert.equal(result.mergeSha, MERGE_SHA);
  assert.equal(result.auditIncomplete, true);
  // The unreleased lease lapses; until then a rerun is busy, and afterwards already-merged.
  assert.equal((await accept()).outcome, "busy");
});

test("published evidence neutralises mentions, controls and secret shapes", async t => {
  assert.equal(publishable("ping @someone\nnext\u0000"), "ping @\u200bsomeone next");
  assert.equal(publishable("token ghs_abc123 and github_pat_ABCDEF123"), "token [redacted token] and [redacted token]");
  assert.equal(publishable("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY----- tail"), "[redacted key] tail");
  const { gh, broker, accept } = await setup(t);
  for (const r of [R1, R2]) await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: r, author: AUTHOR, evidence: "see @someone token ghs_abc123\n<script>" });
  await accept();
  const body = gh.reviews[0].body;
  assert.ok(!/@someone/.test(body) && !/ghs_abc123/.test(body) && !/<script>/.test(body));
});
