import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createMergeBroker, evaluateVerdicts, assertApiBase, isThreadId, publishable, parseFindings } from "../lib/merge-broker.mjs";
import { DatabaseSync } from "node:sqlite";

const REPO = "huntergdavis/t3shepherd";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);
const TOKEN = "ghs_FAKE_INSTALLATION_TOKEN_never_logged";
// One of each native T3 thread-id grammar.
const AUTHOR = "bdcc7b39-7954-4080-a98c-effcd9303c12";
const R1 = `team-${"0123456789abcdef".repeat(2)}`;
const R2 = `mcp:launch:${"0123456789abcdef".repeat(4)}`;
const R3 = "thread:delegated-task:command%3Amcp%3A2e054e88-e44c-4fa5-8a01-a33335c11a8a%3Adelegate-task%3Af39cf0c1-d584-4bc9-a9e8-b597a2210ad1";
const VP = "5001a43c-964c-4be0-8414-67270d48bbed";
const OTHER_AUTHOR = "934455b2-2867-4221-8734-2365fb68eec4";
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
    const send = (status, value, headers) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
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
      if (state.mergeResponse) return send(...state.mergeResponse);
      if (state.mergeFailures > 0) { state.mergeFailures--; return send(405, { message: "Merge not allowed", errors: ["secret upstream detail"] }); }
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
  const dbPath = join(dir, "merge-broker", "merge.db");
  const broker = createMergeBroker({ dbPath, appConfigPath: join(dir, "app.json"), apiBase: gh.apiBase, pollDelayMs: 1, pollAttempts: 3, timeoutMs: 5000, ...brokerOptions });
  t.after(async () => { broker.close(); await gh.close(); rmSync(dir, { recursive: true, force: true }); });
  const pass = (reviewer, head = HEAD, verdict = "PASS", findings = verdict === "HOLD" ? [`BLOCKER: blocking finding from ${reviewer}`] : undefined) =>
    broker.verdict({ repo: REPO, pr: "7", head, verdict, reviewer, author: AUTHOR, evidence: `evidence from ${reviewer}`, findings });
  const accept = (head = HEAD) => broker.accept({ repo: REPO, pr: "7", head, author: AUTHOR });
  return { dir, dbPath, gh, broker, pass, accept };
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
  assert.deepEqual(steps, ["verdicts:eligible", "credentials:ok", "gates:ok", "ready:skipped", "reverify:ok", "approve:attempt", "approve:done", "status:attempt", "status:done", "mergeable:ok", "merge:attempt", "merge:done", "verify:ok", "result:merged"]);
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
  const laundered = await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: R1, author: OTHER_AUTHOR });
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

/** Branch protection: "blocked" until the app's approval and dunkingsheep/review status exist. */
function protectBranch(gh, { extraRequirement = false } = {}) {
  gh.pr.mergeable_state = "blocked";
  gh.onPrGet = state => {
    const approved = state.reviews.some(r => r.state === "APPROVED" && r.commit_id === HEAD);
    const reviewed = state.statuses.some(s => s.context === "dunkingsheep/review" && s.state === "success");
    state.pr.mergeable_state = approved && reviewed && !extraRequirement ? "clean" : "blocked";
  };
}

test("branch protection requiring the app's own approval and status does not deadlock", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  protectBranch(gh);
  const result = await accept();
  assert.equal(result.outcome, "merged");
  assert.deepEqual(gh.writes(), ["POST /pulls/7/reviews", "POST /statuses/" + HEAD, "PUT /pulls/7/merge"]);
});

test("a PR still blocked after the app's approval and status is refused before merging", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  protectBranch(gh, { extraRequirement: true });
  const result = await accept();
  assert.equal(result.outcome, "not-mergeable");
  assert.equal(gh.requests.filter(r => r.method === "PUT").length, 0, "no merge attempted");
});

test("a head that moves after approval is refused before merging", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.pr.mergeable_state = "blocked";
  gh.onPrGet = state => { if (state.statuses.length) state.pr.head.sha = OTHER; };
  const result = await accept();
  assert.equal(result.outcome, "head-changed");
  assert.equal(gh.requests.filter(r => r.method === "PUT").length, 0, "no merge attempted");
});

test("a base retargeted after approval is refused before merging", async t => {
  for (const retarget of [pr => { pr.base = { ...pr.base, ref: "release" }; }, pr => { pr.base = { ...pr.base, repo: { full_name: "someone/fork" } }; }]) {
    const { gh, pass, accept } = await setup(t);
    await pass(R1);
    await pass(R2);
    gh.pr.mergeable_state = "blocked";
    gh.onPrGet = state => { if (state.statuses.length) retarget(state.pr); };
    const result = await accept();
    assert.equal(result.outcome, "base-not-default");
    assert.equal(gh.requests.filter(r => r.method === "PUT").length, 0, "no merge attempted");
  }
});

test("blocked with a merge conflict is still refused at reverify", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  gh.pr.mergeable = false;
  gh.pr.mergeable_state = "blocked";
  assert.equal((await accept()).outcome, "not-mergeable");
  assert.deepEqual(gh.writes(), []);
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
    const r = await run(["verdict", "--repo", REPO, "--pr", "7", "--head", HEAD, "--verdict", "PASS", "--reviewer", reviewer, "--author", AUTHOR, "--evidence", "focused tests", "--finding", "FOLLOW-UP: docs nit", "--finding", "FOLLOW-UP: second note"]);
    assert.equal(r.code, 0);
    assert.equal(line(r).outcome, "verdict-recorded");
  }
  const registry = new DatabaseSync(join(dir, "desk", "roles.db"));
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  const bind = registry.prepare("INSERT INTO bindings VALUES ('pilot', 'home', ?, ?, NULL)");
  bind.run("VP", VP);
  bind.run("Coordinator", R1);
  registry.close();
  const hold = line(await run(["verdict", "--repo", REPO, "--pr", "7", "--head", HEAD, "--verdict", "HOLD",
    "--reviewer", R3, "--author", AUTHOR, "--finding", "BLOCKER: named finding"]));
  const disposeArgs = ["dispose", "--repo", REPO, "--pr", "7", "--head", HEAD,
    "--verdict-id", String(hold.verdictId), "--finding", "BLOCKER: named finding", "--disposition", "FOLLOW-UP",
    "--environment", "pilot", "--ruling", "T3 message #123", "--reason", "Outside the changed path", "--actor"];
  const denied = await run([...disposeArgs, R1]);
  assert.equal(denied.code, 2);
  assert.equal(line(denied).outcome, "vp-required");
  assert.equal(line(await run([...disposeArgs, VP])).outcome, "disposition-recorded");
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

/** Every alias the #122 round-2 probes used, built from a valid id. */
function aliasesOf(id) {
  return [
    id.toUpperCase(), `t3-thread://v2/env/${id}`, `T3-THREAD://V2/ENV/${id}/`, `t3-thread://v2/env/${id}//`,
    `t3-thread%3A%2F%2Fv2%2Fenv%2F${id}`, `t3-thread://v2/env/${id.replace(/[a-f]/, c => `%${c.charCodeAt(0).toString(16)}`)}`,
    `%2574%2533-thread://v2/e/${id}`, `${id}%2F`, `${id}%252F`, `${id}%00`, `${id}%e2%80%8b`, `${id}%`, `%${id}`,
    `${id}?x=1`, `t3-thread://v2/env/${id}?x=1`, `t3-thread://v2/env/${id}#frag`, `${id}#f`, `${id};p`, `${id}.`, `${id}:`,
    `t3-thread://user@v2/env/${id}`, `t3-thread://v2/env/${id}\\`, `t3-thread://v2/env/%2e%2e/${id}`,
    `t3-thread://v2/env/${id}%3Fx`, `t3-thread://v2/env/${id}%23f`, `${id}/`, ` ${id}`, `${id} `, `${id}\n`, `${id}2`, id.slice(0, -1),
    encodeURIComponent(id), id.replace(/-/g, "%2D"), id.replace(/%3A/g, "%3a"), id.replace(/%3A/g, ":"),
  ].filter(alias => alias !== id);
}
const ALIAS_PROBES = ["%25".repeat(5) + "41", "%2541", "%252541", "%25252541", "%2525252541", "%252525252541", "", "thread-author", "team-", "mcp:launch:", "thread:delegated-task:command:mcp:2e054e88"];

test("only native T3 thread-id grammars are accepted, matched in full", () => {
  for (const id of [AUTHOR, R1, R2, R3, OTHER_AUTHOR]) assert.equal(isThreadId(id), true, id);
  for (const id of [AUTHOR, R1, R2, R3]) for (const alias of aliasesOf(id)) assert.equal(isThreadId(alias), false, alias);
  for (const probe of ALIAS_PROBES) assert.equal(isThreadId(probe), false, probe);
  for (const value of [undefined, null, 7, ["x"], { toString: () => AUTHOR }]) assert.equal(isThreadId(value), false);
  assert.equal(isThreadId(`team-${"0".repeat(31)}`), false);
  assert.equal(isThreadId(`team-${"0".repeat(33)}`), false);
  assert.equal(isThreadId(`mcp:launch:${"0".repeat(63)}`), false);
  assert.equal(isThreadId(`mcp:launch:${"g".repeat(64)}`), false);
});

test("every alias is refused as reviewer or author, so none can add a PASS or dodge author exclusion", async t => {
  const { gh, broker, pass, accept } = await setup(t);
  for (const reviewer of [R1, R2, R3]) {
    for (const alias of aliasesOf(reviewer)) {
      const result = await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: alias, author: AUTHOR });
      assert.equal(result.outcome, "invalid-reviewer-id", alias);
    }
  }
  for (const alias of aliasesOf(AUTHOR)) {
    assert.equal((await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: R1, author: alias })).outcome, "invalid-author-id", alias);
    assert.equal((await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: alias, author: R2 })).outcome, "invalid-reviewer-id", alias);
    assert.equal((await broker.accept({ repo: REPO, pr: 7, head: HEAD, author: alias })).outcome, "invalid-author-id", alias);
  }
  assert.equal(broker.db.prepare("SELECT count(*) AS n FROM verdicts").get().n, 0, "no alias was recorded");
  // The reviewer probe's scenario: one reviewer under a URI and URI#2 is not two PASSes.
  assert.equal((await pass(R1)).outcome, "verdict-recorded");
  assert.equal((await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: `${R1}#2`, author: AUTHOR })).outcome, "invalid-reviewer-id");
  assert.equal((await accept()).outcome, "insufficient-pass");
  assert.deepEqual(gh.writes(), []);
  // Each valid grammar works as reviewer and as author.
  assert.equal((await pass(R3)).outcome, "verdict-recorded");
  assert.equal((await accept()).outcome, "merged");
});

test("each valid grammar can be the author, and is then excluded as a reviewer", async t => {
  for (const author of [R1, R2, R3, AUTHOR]) {
    const { broker } = await setup(t);
    const reviewers = [AUTHOR, R1, R2, R3, OTHER_AUTHOR].filter(id => id !== author);
    assert.equal((await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer: author, author })).outcome, "author-as-reviewer", author);
    for (const reviewer of reviewers.slice(0, 2)) {
      assert.equal((await broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "PASS", reviewer, author })).outcome, "verdict-recorded");
    }
  }
});

test("an author id recorded as a reviewer cannot launder acceptance", () => {
  const rows = [
    { id: 1, reviewer_key: R1, author_key: AUTHOR, verdict: "PASS" },
    { id: 2, reviewer_key: AUTHOR, author_key: AUTHOR, verdict: "PASS" },
  ];
  assert.equal(evaluateVerdicts(rows, AUTHOR).code, "author-as-reviewer");
});

test("a HOLD racing the accept: refused while the lease is held, and a raw HOLD is caught at the next write fence", async t => {
  const { dir, dbPath, gh, pass, accept } = await setup(t);
  gh.pr.draft = true;
  gh.pr.mergeable_state = "draft";
  await pass(R1);
  await pass(R2);
  // A second broker on the same database, as a separate coordinator process would be.
  const other = createMergeBroker({ dbPath, appConfigPath: join(dir, "app.json"), apiBase: gh.apiBase });
  t.after(() => other.close());
  let racing;
  gh.onReady = () => { racing = other.verdict({ repo: REPO, pr: 7, head: HEAD, verdict: "HOLD", reviewer: R2, author: AUTHOR, findings: ["BLOCKER: late hold"] }); };
  const first = await accept();
  assert.equal(first.outcome, "merged");
  assert.equal((await racing).outcome, "accept-in-progress", "the HOLD is not silently recorded behind a running accept");

  // Bypassing the broker (same-UID raw write) during the ready step is still caught before approval.
  const { gh: gh2, dbPath: dbPath2, pass: pass2, accept: accept2 } = await setup(t);
  gh2.pr.draft = true;
  gh2.pr.mergeable_state = "draft";
  await pass2(R1);
  await pass2(R2);
  gh2.onReady = () => {
    const raw = new DatabaseSync(dbPath2);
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

function acceptResultAudit(broker, result) {
  const row = broker.db.prepare("SELECT outcome, detail FROM audit WHERE attempt_id = ? AND step = 'result'").get(result.attemptId);
  assert.equal(row.outcome, result.outcome);
  return JSON.parse(row.detail);
}

test("merge refusal reports only the bounded GitHub diagnostics in the result and audit", async t => {
  const expected = {
    message: "Resource not accessible by integration. " + "m".repeat(259) + "🙂",
    documentation_url: "https://docs.github.com/" + "d".repeat(276),
    headers: {
      "x-github-request-id": "A".repeat(300),
      "x-accepted-github-permissions": "p".repeat(300),
      "retry-after": "1".repeat(300),
      "x-ratelimit-remaining": "0".repeat(300),
    },
  };
  const { gh, broker, pass, accept } = await setup(t, { mergeResponse: [403, {
    message: "\u009b1;31m\u202e\u2066Resource\u009dwindow title\u009c\u0085\x1b[0m" + expected.message.slice("Resource".length) + " not retained",
    documentation_url: expected.documentation_url + "not retained",
    errors: ["not retained"],
  }, {
    "X-GitHub-Request-Id": expected.headers["x-github-request-id"] + "not retained",
    "X-Accepted-GitHub-Permissions": expected.headers["x-accepted-github-permissions"] + "not retained",
    "Retry-After": expected.headers["retry-after"] + "9",
    "X-RateLimit-Remaining": expected.headers["x-ratelimit-remaining"] + "9",
    "X-Unrelated-Header": "not retained",
  }] });
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "merge-failed");
  assert.equal(result.message, `GitHub did not merge (HTTP 403). GitHub response: ${JSON.stringify(expected)}`);
  assert.deepEqual(result.detail, { status: 403, github: expected });
  assert.deepEqual(acceptResultAudit(broker, result), { message: result.message, ...result.detail });

  gh.mergeResponse[0] = 409;
  const changed = await accept();
  assert.equal(changed.outcome, "head-changed");
  assert.equal(changed.message, "GitHub refused the merge because the head moved.");
  assert.equal(changed.detail, undefined);
  assert.deepEqual(acceptResultAudit(broker, changed), { message: changed.message });
});

test("merge refusal redacts credentials in kept fields and never echoes credential headers", async t => {
  const fakeToken = "ghs_0123456789abcdefghijklmnopqrstuvwxyz";
  const fakeJwts = ['{"alg":"HS256"}', '  {"alg":"HS256"}', '{\n  "alg":"HS256"\n}']
    .map(header => `${Buffer.from(header).toString("base64url")}.e30.fixture_signature-`);
  const docsUrl = "https://docs.github.com/rest/pulls/pulls#merge-a-pull-request";
  const requestId = "ABCD:1234:56789:ABCDEF:12345678";
  const { broker, pass, accept } = await setup(t, { mergeResponse: [403, {
    message: `Access denied for ${fakeToken} (${TOKEN}), ${fakeJwts.join(", ")}.\nAuthorization: Bearer inline-auth-fixture\nCookie: session=inline-cookie-fixture\n${PEM}`,
    documentation_url: docsUrl,
  }, {
    Authorization: "Bearer header-auth-fixture",
    "Set-Cookie": "session=header-cookie-fixture",
    "X-Api-Key": "header-key-fixture",
    "X-GitHub-Request-Id": requestId,
    "X-Accepted-GitHub-Permissions": "api_key=inline-key-fixture",
    "X-RateLimit-Remaining": fakeJwts.join(", "),
  }] });
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "merge-failed");
  const expected = {
    message: "Access denied for [redacted token] ([redacted token]), [redacted token], [redacted token], [redacted token]. [redacted credential] [redacted credential] [redacted key]",
    documentation_url: docsUrl,
    headers: {
      "x-github-request-id": requestId,
      "x-accepted-github-permissions": "[redacted credential]",
      "x-ratelimit-remaining": "[redacted token], [redacted token], [redacted token]",
    },
  };
  assert.equal(result.message, `GitHub did not merge (HTTP 403). GitHub response: ${JSON.stringify(expected)}`);
  assert.deepEqual(result.detail, { status: 403, github: expected });
  assert.deepEqual(acceptResultAudit(broker, result), { message: result.message, ...result.detail });
});

test("a clean merge succeeds with a fetch adapter that uses plain-object headers", async t => {
  const fetchImpl = async (url, opts) => {
    const response = await fetch(url, opts);
    if (opts.method !== "PUT") return response;
    return { status: response.status, json: () => response.json(), headers: {} };
  };
  const { pass, accept } = await setup(t, {}, { fetch: fetchImpl });
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "merged", JSON.stringify(result));
  assert.equal(result.mergeSha, MERGE_SHA);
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
  const { gh, broker, pass, accept } = await setup(t, {}, { fetch: fetchImpl });
  await pass(R1);
  await pass(R2);
  const result = await accept();
  assert.equal(result.outcome, "merge-uncertain");
  assert.equal(result.message, "The merge response was lost and the pull request is not merged at this head.");
  assert.equal(result.detail, undefined);
  assert.deepEqual(acceptResultAudit(broker, result), { message: result.message });
  assert.equal(gh.pr.merged, false);
});

test("a locked audit store after the merge still reports merged with the merge SHA", async t => {
  const { gh, dbPath, pass, accept } = await setup(t, {}, { busyTimeoutMs: 200 });
  await pass(R1);
  await pass(R2);
  let lock;
  const mergeHandler = gh.requests.push.bind(gh.requests);
  gh.requests.push = r => {
    if (r.method === "PUT" && !lock) {
      lock = new DatabaseSync(dbPath);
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

test("severity: finding grammar, HOLD needs a finding, PASS never carries a BLOCKER", async t => {
  assert.deepEqual(parseFindings("HOLD", ["BLOCKER: race", "FOLLOW-UP: docs"]), { findings: [{ severity: "BLOCKER", summary: "race" }, { severity: "FOLLOW-UP", summary: "docs" }], blocking: true });
  assert.deepEqual(parseFindings("HOLD", ["FOLLOW-UP: docs"]).blocking, false);
  assert.deepEqual(parseFindings("PASS", undefined), { findings: [], blocking: false });
  assert.deepEqual(parseFindings("PASS", ["FOLLOW-UP: note"]).blocking, false);
  const { broker } = await setup(t);
  const record = (verdict, findings) => broker.verdict({ repo: REPO, pr: 7, head: HEAD, verdict, reviewer: R1, author: AUTHOR, findings });
  assert.equal((await record("HOLD")).outcome, "invalid-finding");
  assert.equal((await record("HOLD", [])).outcome, "invalid-finding");
  assert.equal((await record("PASS", ["BLOCKER: contradiction"])).outcome, "invalid-finding");
  for (const bad of ["blocker: lower", "BLOCKER:nospace", "BLOCKER: ", "BLOCKER:  leading space", "NIT: other", "BLOCKER: two\nlines", "FOLLOW-UP: tab\tinside", `BLOCKER: ${"x".repeat(501)}`, "BLOCKER - dash", 7]) {
    assert.equal((await record("HOLD", [bad])).outcome, "invalid-finding", String(bad));
  }
  assert.equal((await record("HOLD", Array.from({ length: 51 }, () => "FOLLOW-UP: x"))).outcome, "invalid-arguments");
  assert.equal(broker.db.prepare("SELECT count(*) AS n FROM verdicts").get().n, 0);
  const ok = await record("HOLD", ["BLOCKER: real", "FOLLOW-UP: later"]);
  assert.equal(ok.outcome, "verdict-recorded");
  assert.equal(ok.blocking, true);
});

test("severity: a latest HOLD with a BLOCKER blocks even with two other PASSes", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  await pass(R3, HEAD, "HOLD", ["FOLLOW-UP: minor", "BLOCKER: wrong merge method"]);
  const result = await accept();
  assert.equal(result.outcome, "hold");
  assert.deepEqual(gh.writes(), []);
});

test("severity: a follow-up-only HOLD neither blocks nor counts as a PASS", async t => {
  const { gh, pass, accept } = await setup(t);
  await pass(R1);
  await pass(R3, HEAD, "HOLD", ["FOLLOW-UP: tidy naming"]);
  assert.equal((await accept()).outcome, "insufficient-pass", "one PASS plus a follow-up HOLD is not two PASSes");
  await pass(R2);
  const merged = await accept();
  assert.equal(merged.outcome, "merged", "two PASSes plus a follow-up HOLD merges");
  const body = gh.reviews[0].body;
  assert.match(body, /Recorded non-blocking follow-ups:/);
  assert.match(body, /FOLLOW-UP \(verdict #\d+, HOLD\): tidy naming/);
  assert.ok(!body.includes(`PASS from ${R3}`), "the follow-up HOLD is not cited as a PASS");
});

test("severity: latest verdict wins across PASS, follow-up HOLD and BLOCKER HOLD", async t => {
  const { pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2);
  // R2's PASS is replaced by a follow-up-only HOLD: no longer a PASS, not blocking.
  await pass(R2, HEAD, "HOLD", ["FOLLOW-UP: note"]);
  assert.equal((await accept()).outcome, "insufficient-pass");
  // Escalated to a BLOCKER: blocks.
  await pass(R2, HEAD, "HOLD", ["BLOCKER: found a bug"]);
  await pass(R3);
  assert.equal((await accept()).outcome, "hold");
  // Downgraded to follow-up only: R1 and R3 PASS, R2 non-blocking.
  await pass(R2, HEAD, "HOLD", ["FOLLOW-UP: fixed enough"]);
  assert.equal((await accept()).outcome, "merged");
});

test("severity: a BLOCKER HOLD is converted only by that reviewer's later PASS", async t => {
  const { pass, accept } = await setup(t);
  await pass(R1);
  await pass(R2, HEAD, "HOLD", ["BLOCKER: x"]);
  await pass(R3);
  assert.equal((await accept()).outcome, "hold");
  await pass(R2, HEAD, "PASS", ["FOLLOW-UP: residual note"]);
  assert.equal((await accept()).outcome, "merged");
});

test("severity: a raw HOLD row without a severity flag is blocking (fail-closed)", () => {
  const rows = [
    { id: 1, reviewer_key: R1, author_key: AUTHOR, verdict: "PASS" },
    { id: 2, reviewer_key: R2, author_key: AUTHOR, verdict: "PASS" },
    { id: 3, reviewer_key: R3, author_key: AUTHOR, verdict: "HOLD" },
  ];
  assert.equal(evaluateVerdicts(rows, AUTHOR).code, "hold");
  rows[2].blocking = 0;
  assert.equal(evaluateVerdicts(rows, AUTHOR).code, "eligible");
});

test("an mcp:<UUID> native thread id (registered lanes such as Poolrad Reviewer 3) is accepted exactly", () => {
  const id = "mcp:42f307e5-faa6-4eeb-ac5c-8e418aab9ea2";
  assert.equal(isThreadId(id), true);
  for (const alias of ["MCP:42f307e5-faa6-4eeb-ac5c-8e418aab9ea2", "mcp:42F307E5-faa6-4eeb-ac5c-8e418aab9ea2",
    "mcp:42f307e5-faa6-4eeb-ac5c-8e418aab9ea2 ", "mcp%3A42f307e5-faa6-4eeb-ac5c-8e418aab9ea2",
    "mcp:42f307e5faa64eebac5c8e418aab9ea2", "mcp:launch:42f307e5-faa6-4eeb-ac5c-8e418aab9ea2",
    "t3-thread://v2/env/mcp:42f307e5-faa6-4eeb-ac5c-8e418aab9ea2", "mcp:"]) assert.equal(isThreadId(alias), false, alias);
});

const rulingOptions = {
  withClaimRoles: (environment, claim) => claim(environment === "pilot" ? [
    { thread: VP, role: "VP" },
    { thread: R1, role: "Coordinator" },
  ] : []),
};

function disposition(verdict, overrides = {}) {
  const { severity, summary } = verdict.findings[0];
  return {
    repo: REPO, pr: 7, head: verdict.head, "verdict-id": verdict.verdictId,
    finding: `${severity}: ${summary}`, disposition: "FOLLOW-UP",
    environment: "pilot", actor: VP, ruling: "T3 message #123", reason: "The affected path is outside this change.",
    ...overrides,
  };
}

test("VP dispositions clear each named blocker and travel with two PASSes as evidence gaps", async t => {
  const { gh, broker, pass, accept } = await setup(t, undefined, rulingOptions);
  const v1 = await pass(R1);
  const hold = await pass(R3, HEAD, "HOLD", ["BLOCKER: first", "BLOCKER: second"]);
  const input = disposition(hold);
  const ruling = await broker.dispose(input);
  assert.equal(ruling.outcome, "disposition-recorded");
  assert.equal((await accept()).outcome, "hold");
  const audit = broker.db.prepare("SELECT * FROM audit WHERE step = 'disposition'").get();
  assert.equal(audit.head, HEAD);
  assert.equal(audit.repo, REPO);
  assert.equal(audit.pr, 7);
  assert.equal(audit.attempt_id, ruling.attemptId);
  assert.deepEqual(JSON.parse(audit.detail), {
    dispositionId: ruling.dispositionId, verdictId: hold.verdictId, finding: input.finding,
    disposition: "FOLLOW-UP", environment: "pilot", actor: VP, ruling: input.ruling, reason: input.reason,
  });
  assert.throws(() => broker.db.exec("DELETE FROM severity_dispositions"), /append-only/);
  assert.throws(() => broker.db.exec("UPDATE severity_dispositions SET reason = 'changed'"), /append-only/);
  await broker.dispose(disposition(hold, { finding: "BLOCKER: second" }));
  assert.equal((await accept()).outcome, "insufficient-pass");
  const v2 = await pass(R2);
  await broker.dispose(disposition(hold, { disposition: "BLOCKER" }));
  assert.equal((await accept()).outcome, "hold");
  const restored = await broker.dispose(input);
  const result = await accept();
  assert.equal(result.outcome, "merged", JSON.stringify(result));
  assert.deepEqual(result.verdictIds, [v1.verdictId, v2.verdictId]);
  assert.ok(gh.reviews[0].body.includes(`HOLD; VP disposition #${restored.dispositionId}, ruling T3 message #123 (full reason in broker audit)): first`));
  const status = await broker.status({ repo: REPO, pr: 7 });
  const original = status.verdicts.find(row => row.id === hold.verdictId);
  assert.equal(original.verdict, "HOLD");
  assert.equal(original.blocking, 1);
  assert.deepEqual(original.findings, hold.findings);
});

test("dispositions require a registered VP, exact target and citation, and a BLOCKER requires HOLD", async t => {
  const { gh, broker, pass, accept } = await setup(t, undefined, rulingOptions);
  const hold = await pass(R3, HEAD, "HOLD");
  const otherHold = await pass(R3, OTHER, "HOLD", [disposition(hold).finding]);
  const good = await pass(R1, HEAD, "PASS", ["FOLLOW-UP: existing gap"]);

  assert.equal((await broker.dispose(disposition(hold, { actor: R1, role: "VP" }))).outcome, "vp-required");
  assert.equal((await broker.dispose(disposition(hold, { environment: "wrong" }))).outcome, "vp-required");
  assert.equal((await broker.dispose(disposition(hold, { head: OTHER }))).outcome, "verdict-not-found");
  assert.equal((await broker.dispose(disposition(hold, { finding: "BLOCKER: different text" }))).outcome, "invalid-finding");
  assert.equal((await broker.dispose(disposition(hold, { ruling: " " }))).outcome, "invalid-arguments");
  assert.equal((await broker.dispose(disposition(good, { disposition: "BLOCKER" }))).outcome, "invalid-disposition");
  assert.equal(broker.db.prepare("SELECT COUNT(*) AS count FROM severity_dispositions").get().count, 0);

  assert.equal((await broker.dispose(disposition(hold))).outcome, "disposition-recorded");
  assert.equal((await accept()).outcome, "insufficient-pass");
  assert.equal((await accept(otherHold.head)).outcome, "hold");
  assert.equal(gh.requests.length, 0);
});

test("retry records a new approval if the prior approval lacks an effective VP disposition", async t => {
  const { gh, broker, pass, accept } = await setup(t, undefined, rulingOptions);
  await pass(R1);
  await pass(R2);
  gh.mergeFailures = 1;
  assert.equal((await accept()).outcome, "merge-failed");
  const hold = await pass(R3, HEAD, "HOLD");
  const ruling = await broker.dispose(disposition(hold));
  assert.equal((await accept()).outcome, "merged");
  assert.equal(gh.reviews.length, 2);
  assert.ok(gh.reviews[1].body.includes(`VP disposition #${ruling.dispositionId}`));
});

test("retry replaces approval after a dispositioned HOLD is superseded at the same head", async t => {
  const { gh, broker, pass, accept } = await setup(t, undefined, rulingOptions);
  const firstPass = await pass(R1);
  await pass(R2);
  const hold = await pass(R3, HEAD, "HOLD");
  const ruling = await broker.dispose(disposition(hold));
  gh.mergeFailures = 1;
  assert.equal((await accept()).outcome, "merge-failed");
  assert.ok(gh.reviews[0].body.includes(`VP disposition #${ruling.dispositionId}`));

  await pass(R3, HEAD, "HOLD", ["FOLLOW-UP: replacement evidence gap"]);
  gh.mergeFailures = 1;
  assert.equal((await accept()).outcome, "merge-failed");
  assert.equal(gh.reviews.length, 2);
  assert.ok(gh.reviews[1].body.includes(`verdict #${firstPass.verdictId}: PASS`));
  assert.ok(gh.reviews[1].body.includes("replacement evidence gap"));
  assert.ok(!gh.reviews[1].body.includes(`VP disposition #${ruling.dispositionId}`));

  const replacementPass = await pass(R1);
  const merged = await accept();
  assert.equal(merged.outcome, "merged");
  assert.equal(gh.reviews.length, 3);
  assert.equal(merged.reviewId, gh.reviews[2].id);
  assert.ok(gh.reviews[2].body.includes(`verdict #${replacementPass.verdictId}: PASS`));
  assert.ok(!gh.reviews[2].body.includes(`verdict #${firstPass.verdictId}: PASS`));
});

test("dispositions written during acceptance affect the next snapshot only", async t => {
  const { gh, broker, pass, accept } = await setup(t, undefined, rulingOptions);
  await pass(R1);
  await pass(R2);
  const hold = await pass(R3, HEAD, "HOLD");
  const original = await broker.dispose(disposition(hold));
  const otherHold = await pass(R3, OTHER, "HOLD");
  gh.pr.draft = true;
  gh.mergeFailures = 1;
  let writes;
  gh.onReady = () => {
    writes = Promise.all([
      broker.dispose(disposition(hold, { ruling: "T3 message #456" })),
      broker.dispose(disposition(otherHold)),
    ]);
  };
  assert.equal((await accept()).outcome, "merge-failed");
  const [sameHead, otherHead] = await writes;
  assert.equal(sameHead.outcome, "disposition-recorded");
  assert.equal(otherHead.outcome, "disposition-recorded");
  assert.match(gh.reviews[0].body, new RegExp(`VP disposition #${original.dispositionId},`));
  assert.doesNotMatch(gh.reviews[0].body, new RegExp(`VP disposition #${sameHead.dispositionId},`));

  assert.equal((await accept()).outcome, "merged");
  assert.equal(gh.reviews.length, 2);
  assert.match(gh.reviews[1].body, new RegExp(`VP disposition #${sameHead.dispositionId},`));
  assert.doesNotMatch(gh.reviews[1].body, new RegExp(`VP disposition #${otherHead.dispositionId},`));
  const status = await broker.status({ repo: REPO, pr: 7 });
  assert.equal(status.evaluations[OTHER].code, "insufficient-pass");
  assert.equal(status.evaluations[OTHER].evidenceGaps[0].ruling.id, otherHead.dispositionId);
});

test("a BLOCKER disposition arriving during accept gates the next attempt", async t => {
  const { gh, broker, pass, accept } = await setup(t, undefined, rulingOptions);
  await pass(R1);
  await pass(R2);
  const hold = await pass(R3, HEAD, "HOLD");
  await broker.dispose(disposition(hold));
  gh.pr.draft = true;
  gh.mergeFailures = 1;
  let ruling;
  gh.onReady = () => { ruling = broker.dispose(disposition(hold, { disposition: "BLOCKER" })); };
  assert.equal((await accept()).outcome, "merge-failed");
  assert.equal((await ruling).outcome, "disposition-recorded");
  assert.equal(gh.writes().at(-1), "PUT /pulls/7/merge");
  const requests = gh.requests.length;
  assert.equal((await accept()).outcome, "hold");
  assert.equal(gh.requests.length, requests);
});
