// Deterministic merge broker (#120). No LLM calls and no review judgment: it
// records reviewer verdicts, applies the acceptance rule in code, checks live
// GitHub state with the Reviewer App installation token, and only then marks
// ready, approves, posts the review status and merges at the pinned head.
import { createSign, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_ALLOWLIST = Object.freeze(["huntergdavis/t3shepherd", "huntergdavis/poolrad-decomp"]);
export const REVIEW_STATUS_CONTEXT = "dunkingsheep/review";
const GITHUB_API = "https://api.github.com";
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const THREAD = /^[\x21-\x7e]{1,512}$/;
const EVIDENCE_LIMIT = 4000;
const MERGEABLE_STATES = new Set(["clean", "has_hooks"]);

/** An expected refusal. `code` is the outcome; `detail` must never carry secrets or raw upstream bodies. */
export class BrokerRefusal extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}
const refuse = (code, message, detail) => { throw new BrokerRefusal(code, message, detail); };

/** Only GitHub itself, or a loopback fake for tests, may receive app credentials. */
export function assertApiBase(apiBase) {
  if (apiBase === GITHUB_API) return apiBase;
  let url;
  try { url = new URL(apiBase); } catch { refuse("invalid-arguments", "Invalid GitHub API base."); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.pathname !== "/" || url.search || url.username || url.password) {
    refuse("invalid-arguments", "The GitHub API base must be api.github.com or a loopback test server.");
  }
  return url.origin;
}

function openDatabase(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS verdicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr INTEGER NOT NULL,
      head TEXT NOT NULL,
      reviewer TEXT NOT NULL,
      author TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'HOLD')),
      evidence TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS verdicts_target ON verdicts (repo, pr, head, reviewer, id);
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id TEXT NOT NULL,
      at TEXT NOT NULL,
      command TEXT NOT NULL,
      repo TEXT,
      pr INTEGER,
      head TEXT,
      step TEXT NOT NULL,
      outcome TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS audit_target ON audit (repo, pr, id);
    CREATE TRIGGER IF NOT EXISTS verdicts_no_update BEFORE UPDATE ON verdicts BEGIN SELECT RAISE(ABORT, 'verdicts are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS verdicts_no_delete BEFORE DELETE ON verdicts BEGIN SELECT RAISE(ABORT, 'verdicts are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
    CREATE TABLE IF NOT EXISTS leases (
      repo TEXT NOT NULL,
      pr INTEGER NOT NULL,
      attempt_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (repo, pr)
    );
  `);
  return db;
}

/**
 * Apply rules 1 and 2 to the recorded verdicts at one exact head.
 * Returns { ok, code, message, latest, passes }.
 */
export function evaluateVerdicts(rows, author) {
  const latest = new Map();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) latest.set(row.reviewer, row);
  const current = [...latest.values()].sort((a, b) => a.id - b.id);
  const view = current.map(({ id, reviewer, verdict, recorded_at }) => ({ id, reviewer, verdict, recorded_at }));
  const result = (ok, code, message, passes = []) => ({ ok, code, message, latest: view, passes: passes.map(r => r.id) });
  const mismatched = rows.filter(r => r.author !== author);
  if (mismatched.length) return result(false, "author-mismatch", "Recorded verdicts name a different author for this head.");
  if (rows.some(r => r.reviewer === author)) return result(false, "author-as-reviewer", "The author thread recorded a verdict on its own change.");
  const holds = current.filter(r => r.verdict === "HOLD");
  if (holds.length) return result(false, "hold", "A reviewer's latest verdict at this head is HOLD.");
  const passes = current.filter(r => r.verdict === "PASS");
  if (passes.length < 2) return result(false, "insufficient-pass", "Fewer than two distinct non-author PASS verdicts at this head.", passes);
  return result(true, "eligible", "Two or more distinct non-author PASS verdicts at this head and no HOLD.", passes);
}

function validateCommon({ repo, pr }, allowlist) {
  if (typeof repo !== "string" || !REPO.test(repo)) refuse("invalid-arguments", "--repo must be owner/name.");
  if (!allowlist.includes(repo)) refuse("repo-not-allowed", "Repository is not on the merge broker allow-list.");
  const number = typeof pr === "number" ? pr : /^[1-9][0-9]{0,9}$/.test(String(pr)) ? Number(pr) : NaN;
  if (!Number.isSafeInteger(number) || number < 1) refuse("invalid-arguments", "--pr must be a positive integer.");
  return number;
}
function validateHead(head) {
  if (typeof head !== "string" || !SHA.test(head)) refuse("invalid-arguments", "--head must be a full 40-character lowercase SHA.");
}
function validateThread(value, flag) {
  if (typeof value !== "string" || !THREAD.test(value)) refuse("invalid-arguments", `${flag} must be a non-empty thread reference without whitespace.`);
}

/** Load the app id and private key. Key bytes stay in this closure and are never logged. */
export function loadAppCredentials(configPath) {
  let config;
  try { config = JSON.parse(readFileSync(configPath, "utf8")); } catch { refuse("credentials-unavailable", "Reviewer App configuration is unreadable."); }
  const appId = config?.id;
  if (!Number.isSafeInteger(appId) || appId < 1 || typeof config.slug !== "string" || !config.slug || typeof config.pem !== "string") {
    refuse("credentials-unavailable", "Reviewer App configuration is incomplete.");
  }
  let key;
  try { key = readFileSync(config.pem, "utf8"); } catch { refuse("credentials-unavailable", "Reviewer App key is unreadable."); }
  return { appId, slug: config.slug, sign(payload) { return createSign("RSA-SHA256").update(payload).sign(key); } };
}

const b64url = value => Buffer.from(value).toString("base64url");
function appJwt(credentials, nowSeconds) {
  const payload = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(credentials.appId) }))}`;
  return `${payload}.${credentials.sign(payload).toString("base64url")}`;
}

function githubClient({ apiBase, timeoutMs, fetchImpl }) {
  async function call(method, path, bearer, body) {
    let response;
    try {
      response = await fetchImpl(apiBase + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${bearer}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "t3shepherd-merge-broker",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      refuse("github-unavailable", `GitHub request failed (${error?.name === "TimeoutError" ? "timeout" : "network"}) at ${method} ${path.split("?")[0]}.`);
    }
    let parsed = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    // Only the status code and path are reported; raw upstream bodies never leave this function.
    return { status: response.status, body: parsed, path: path.split("?")[0] };
  }
  async function expect(method, path, bearer, body, okStatuses = [200]) {
    const result = await call(method, path, bearer, body);
    if (!okStatuses.includes(result.status)) refuse("github-error", `GitHub HTTP ${result.status} at ${method} ${result.path}.`, { status: result.status, step: `${method} ${result.path}` });
    return result.body;
  }
  return { call, expect };
}

export function createMergeBroker(options = {}) {
  const allowlist = options.allowlist ?? DEFAULT_ALLOWLIST;
  const apiBase = assertApiBase(options.apiBase ?? GITHUB_API);
  const timeoutMs = options.timeoutMs ?? 20000;
  const pollAttempts = options.pollAttempts ?? 6;
  const pollDelayMs = options.pollDelayMs ?? 2000;
  const leaseMs = options.leaseMs ?? 10 * 60 * 1000;
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const loadCredentials = options.loadCredentials ?? (() => loadAppCredentials(options.appConfigPath));
  const db = openDatabase(options.dbPath);
  const github = githubClient({ apiBase, timeoutMs, fetchImpl });
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const insertAudit = db.prepare("INSERT INTO audit (attempt_id, at, command, repo, pr, head, step, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  function audit(ctx, step, outcome, detail) {
    insertAudit.run(ctx.attemptId, now().toISOString(), ctx.command, ctx.repo ?? null, ctx.pr ?? null, ctx.head ?? null, step, outcome, detail === undefined ? null : JSON.stringify(detail));
  }
  const verdictsAt = db.prepare("SELECT id, attempt_id, reviewer, author, verdict, evidence, recorded_at FROM verdicts WHERE repo = ? AND pr = ? AND head = ? ORDER BY id");
  const allVerdicts = db.prepare("SELECT id, head, reviewer, author, verdict, evidence, recorded_at FROM verdicts WHERE repo = ? AND pr = ? ORDER BY id");
  const auditFor = db.prepare("SELECT id, attempt_id, at, command, head, step, outcome, detail FROM audit WHERE repo = ? AND pr = ? ORDER BY id");

  async function run(command, input, body) {
    const ctx = { attemptId: randomUUID(), command, repo: typeof input.repo === "string" ? input.repo.slice(0, 201) : null, pr: null, head: SHA.test(input.head ?? "") ? input.head : null };
    try {
      ctx.pr = validateCommon(input, allowlist);
      const value = await body(ctx);
      audit(ctx, "result", value.outcome, value.auditDetail);
      delete value.auditDetail;
      return { ok: true, attemptId: ctx.attemptId, ...value };
    } catch (error) {
      const code = error instanceof BrokerRefusal ? error.code : "internal-error";
      const message = error instanceof BrokerRefusal ? error.message : "Unexpected merge broker failure.";
      try { audit(ctx, "result", code, { message, ...(error instanceof BrokerRefusal && error.detail ? error.detail : {}) }); } catch { /* audit store unavailable */ }
      return { ok: false, attemptId: ctx.attemptId, outcome: code, message, ...(error instanceof BrokerRefusal && error.detail ? { detail: error.detail } : {}) };
    }
  }

  function verdict(input) {
    return run("verdict", input, async ctx => {
      validateHead(input.head);
      validateThread(input.reviewer, "--reviewer");
      validateThread(input.author, "--author");
      if (!["PASS", "HOLD"].includes(input.verdict)) refuse("invalid-arguments", "--verdict must be PASS or HOLD.");
      if (input.evidence !== undefined && (typeof input.evidence !== "string" || input.evidence.length > EVIDENCE_LIMIT)) {
        refuse("invalid-arguments", `--evidence must be text of at most ${EVIDENCE_LIMIT} characters.`);
      }
      if (input.reviewer === input.author) refuse("author-as-reviewer", "The author thread cannot record a verdict on its own change.");
      const existing = verdictsAt.all(input.repo, ctx.pr, input.head);
      if (existing.some(r => r.author !== input.author)) refuse("author-mismatch", "Recorded verdicts at this head name a different author.");
      const recordedAt = now().toISOString();
      const { lastInsertRowid } = db.prepare("INSERT INTO verdicts (attempt_id, repo, pr, head, reviewer, author, verdict, evidence, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(ctx.attemptId, input.repo, ctx.pr, input.head, input.reviewer, input.author, input.verdict, input.evidence ?? null, recordedAt);
      const id = Number(lastInsertRowid);
      return { outcome: "verdict-recorded", verdictId: id, repo: input.repo, pr: ctx.pr, head: input.head, reviewer: input.reviewer, verdict: input.verdict, recordedAt, auditDetail: { verdictId: id, reviewer: input.reviewer, verdict: input.verdict } };
    });
  }

  async function session(ctx) {
    const credentials = loadCredentials();
    const jwt = appJwt(credentials, Math.floor(now().getTime() / 1000));
    const installation = await github.expect("GET", `/repos/${ctx.repo}/installation`, jwt);
    const perms = installation?.permissions ?? {};
    const write = p => perms[p] === "write";
    if (!write("contents") || !write("pull_requests") || !write("statuses") || !["read", "write"].includes(perms.checks)) {
      refuse("app-permissions-insufficient", "Reviewer App lacks contents, pull_requests or statuses write, or checks read.");
    }
    if (!Number.isSafeInteger(installation.id)) refuse("github-error", "Installation response is malformed.");
    const name = ctx.repo.split("/")[1];
    const minted = await github.expect("POST", `/app/installations/${installation.id}/access_tokens`, jwt,
      { repositories: [name], permissions: { contents: "write", pull_requests: "write", statuses: "write", checks: "read" } }, [201]);
    const token = minted?.token;
    if (typeof token !== "string" || !token) refuse("github-error", "Installation token response is malformed.");
    const botLogin = `${credentials.slug}[bot]`;
    return {
      botLogin,
      get: path => github.expect("GET", path, token),
      post: (path, body, ok = [200, 201]) => github.expect("POST", path, token, body, ok),
      put: (path, body) => github.call("PUT", path, token, body),
      graphql: async (query, variables) => {
        const result = await github.expect("POST", "/graphql", token, { query, variables });
        if (!result || result.errors) refuse("github-error", "GitHub GraphQL mutation returned errors.", { step: "graphql" });
        return result.data;
      },
    };
  }

  async function paginate(gh, path, key) {
    const items = [];
    for (let page = 1; page <= 20; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const body = await gh.get(`${path}${sep}per_page=100&page=${page}`);
      const list = key ? body?.[key] : body;
      if (!Array.isArray(list)) refuse("github-error", `Malformed list at ${path.split("?")[0]}.`);
      items.push(...list);
      const total = key ? body.total_count : undefined;
      if (list.length < 100 || (Number.isSafeInteger(total) && items.length >= total)) return { items, body };
    }
    refuse("github-error", `Too many pages at ${path.split("?")[0]}.`);
  }

  async function liveChecks(gh, repo, head) {
    const { items: runs } = await paginate(gh, `/repos/${repo}/commits/${head}/check-runs?filter=latest`, "check_runs");
    const { items: statuses, body: combined } = await paginate(gh, `/repos/${repo}/commits/${head}/status`, "statuses");
    const checkRuns = runs.map(r => ({ name: String(r.name), status: String(r.status), conclusion: r.conclusion ?? null }));
    const commitStatuses = statuses.map(s => ({ context: String(s.context), state: String(s.state) }));
    const pending = [...checkRuns.filter(r => r.status !== "completed").map(r => r.name), ...commitStatuses.filter(s => s.state === "pending").map(s => s.context)];
    const failing = [...checkRuns.filter(r => r.status === "completed" && r.conclusion !== "success").map(r => r.name), ...commitStatuses.filter(s => !["pending", "success"].includes(s.state)).map(s => s.context)];
    return { checkRuns, commitStatuses, combinedState: combined?.state ?? null, pending, failing };
  }

  function requireChecks(checks) {
    if (checks.pending.length) refuse("checks-pending", "A check run or commit status on the head is still pending.", { pending: checks.pending });
    if (checks.failing.length) refuse("checks-failing", "A check run or commit status on the head did not succeed.", { failing: checks.failing });
    if (!checks.checkRuns.length) refuse("checks-absent", "No check runs exist on the head; an absent check is not a green check.");
  }

  async function readPr(gh, ctx) {
    const pr = await gh.get(`/repos/${ctx.repo}/pulls/${ctx.pr}`);
    if (!pr || typeof pr.head?.sha !== "string") refuse("github-error", "Pull request response is malformed.");
    return pr;
  }

  /** Every live gate. With requireReady, a draft or unknown mergeability is polled, then refused. */
  async function gates(gh, ctx, defaultBranch, { requireReady }) {
    for (let attempt = 1; ; attempt++) {
      const pr = await readPr(gh, ctx);
      if (pr.merged) return { pr, merged: true };
      if (pr.state !== "open") refuse("pr-not-open", "The pull request is not open.");
      if (pr.head.sha !== ctx.head) refuse("head-mismatch", "The pull request head is not the pinned SHA.", { liveHead: pr.head.sha });
      if (pr.base?.ref !== defaultBranch || pr.base?.repo?.full_name !== ctx.repo) refuse("base-not-default", "The pull request base is not this repository's default branch.", { base: String(pr.base?.ref) });
      const checks = await liveChecks(gh, ctx.repo, ctx.head);
      requireChecks(checks);
      if (!requireReady && pr.draft) return { pr, checks };
      if (pr.draft) refuse("still-draft", "The pull request is still a draft.");
      if (pr.mergeable === true && MERGEABLE_STATES.has(pr.mergeable_state)) return { pr, checks };
      const computing = pr.mergeable === null || pr.mergeable_state === "unknown";
      if (!computing || attempt >= pollAttempts) refuse("not-mergeable", "The pull request is not cleanly mergeable.", { mergeable: pr.mergeable ?? null, mergeableState: String(pr.mergeable_state) });
      await sleep(pollDelayMs);
    }
  }

  function acquireLease(ctx) {
    const at = now().getTime();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT attempt_id, expires_at FROM leases WHERE repo = ? AND pr = ?").get(ctx.repo, ctx.pr);
      if (row && row.expires_at > at) refuse("busy", "Another accept attempt holds this pull request.", { holder: row.attempt_id });
      db.prepare("INSERT OR REPLACE INTO leases (repo, pr, attempt_id, expires_at) VALUES (?, ?, ?, ?)").run(ctx.repo, ctx.pr, ctx.attemptId, at + leaseMs);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function releaseLease(ctx) {
    db.prepare("DELETE FROM leases WHERE repo = ? AND pr = ? AND attempt_id = ?").run(ctx.repo, ctx.pr, ctx.attemptId);
  }

  function approvalBody(ctx, passes, rows) {
    const cited = rows.filter(r => passes.includes(r.id));
    const lines = [
      `Project acceptance at ${ctx.head}, recorded by the merge broker.`,
      "",
      "The app did not review the code; it reads nothing and judges nothing. It records acceptance on the strength of these independent reviewer verdicts at this exact commit:",
      ...cited.map(r => `- verdict #${r.id}: PASS from ${r.reviewer} at ${r.recorded_at}${r.evidence ? ` — ${r.evidence.replace(/\s+/g, " ").slice(0, 600)}` : ""}`),
      "",
      `Author thread: ${cited[0]?.author}. Broker attempt: ${ctx.attemptId}.`,
    ];
    return lines.join("\n");
  }

  function accept(input) {
    return run("accept", input, async ctx => {
      validateHead(input.head);
      validateThread(input.author, "--author");
      const rows = verdictsAt.all(ctx.repo, ctx.pr, ctx.head);
      const evaluation = evaluateVerdicts(rows, input.author);
      audit(ctx, "verdicts", evaluation.code, { passes: evaluation.passes, latest: evaluation.latest.map(r => ({ id: r.id, verdict: r.verdict })) });
      if (!evaluation.ok) refuse(evaluation.code, evaluation.message, { passes: evaluation.passes });

      acquireLease(ctx);
      try {
        const gh = await session(ctx);
        audit(ctx, "credentials", "ok");
        const repoInfo = await gh.get(`/repos/${ctx.repo}`);
        const defaultBranch = repoInfo?.default_branch;
        if (typeof defaultBranch !== "string" || !defaultBranch) refuse("github-error", "Repository response is malformed.");

        const existing = await readPr(gh, ctx);
        if (existing.merged) return alreadyMerged(ctx, existing);

        let live = await gates(gh, ctx, defaultBranch, { requireReady: false });
        if (live.merged) return alreadyMerged(ctx, live.pr);
        audit(ctx, "gates", "ok", { draft: Boolean(live.pr.draft), checkRuns: live.checks.checkRuns.length, statuses: live.checks.commitStatuses.length });

        // 1. Ready. Only the app marks ready; authors never do (owner ruling i49030).
        if (live.pr.draft) {
          if (typeof live.pr.node_id !== "string") refuse("github-error", "Pull request node id is missing.");
          const data = await gh.graphql("mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}", { id: live.pr.node_id });
          if (data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) refuse("ready-failed", "The ready-for-review mutation did not take effect.");
          audit(ctx, "ready", "done");
        } else {
          audit(ctx, "ready", "skipped", { reason: "not-draft" });
        }

        // 2. Re-verify: head unchanged and every gate, now including mergeability.
        live = await gates(gh, ctx, defaultBranch, { requireReady: true });
        if (live.merged) return alreadyMerged(ctx, live.pr);
        audit(ctx, "reverify", "ok", { mergeableState: live.pr.mergeable_state });

        // 3. APPROVE as the app, citing the verdict ids.
        const { items: reviews } = await paginate(gh, `/repos/${ctx.repo}/pulls/${ctx.pr}/reviews`);
        const prior = reviews.find(r => r?.user?.login === gh.botLogin && r.state === "APPROVED" && r.commit_id === ctx.head);
        let reviewId;
        if (prior) {
          reviewId = prior.id;
          audit(ctx, "approve", "skipped", { reason: "already-approved", reviewId });
        } else {
          const review = await gh.post(`/repos/${ctx.repo}/pulls/${ctx.pr}/reviews`, { commit_id: ctx.head, event: "APPROVE", body: approvalBody(ctx, evaluation.passes, rows) }, [200]);
          if (review?.state !== "APPROVED" || review?.commit_id !== ctx.head) refuse("approve-failed", "The app approval was not recorded at the pinned head.");
          reviewId = review.id;
          audit(ctx, "approve", "done", { reviewId, verdictIds: evaluation.passes });
        }

        // 4. dunkingsheep/review = success on the head.
        const reviewStatus = live.checks.commitStatuses.find(s => s.context === REVIEW_STATUS_CONTEXT);
        if (reviewStatus?.state === "success") {
          audit(ctx, "status", "skipped", { reason: "already-success" });
        } else {
          const status = await gh.post(`/repos/${ctx.repo}/statuses/${ctx.head}`, {
            state: "success",
            context: REVIEW_STATUS_CONTEXT,
            description: `Accepted on ${evaluation.passes.length} independent exact-head PASS verdicts`,
            target_url: `https://github.com/${ctx.repo}/pull/${ctx.pr}`,
          }, [201]);
          if (status?.state !== "success") refuse("status-failed", "The review status was not recorded.");
          audit(ctx, "status", "done");
        }

        // Head pin once more immediately before the merge; the merge call also pins sha.
        const beforeMerge = await readPr(gh, ctx);
        if (beforeMerge.merged) return alreadyMerged(ctx, beforeMerge);
        if (beforeMerge.head.sha !== ctx.head) refuse("head-changed", "The head moved before the merge.", { liveHead: beforeMerge.head.sha });

        // 5. Merge at the pinned head with a merge commit.
        const merge = await gh.put(`/repos/${ctx.repo}/pulls/${ctx.pr}/merge`, { sha: ctx.head, merge_method: "merge" });
        if (merge.status === 409) refuse("head-changed", "GitHub refused the merge because the head moved.");
        if (merge.status !== 200 || merge.body?.merged !== true || !SHA.test(merge.body?.sha ?? "")) {
          refuse("merge-failed", `GitHub did not merge (HTTP ${merge.status}).`, { status: merge.status });
        }
        audit(ctx, "merge", "done", { mergeSha: merge.body.sha });

        // 6. Verify merged and record the merge SHA.
        const final = await readPr(gh, ctx);
        if (!final.merged || final.merge_commit_sha !== merge.body.sha || final.head.sha !== ctx.head) refuse("merge-unverified", "Post-merge verification did not match.", { mergeSha: merge.body.sha });
        audit(ctx, "verify", "ok", { mergeSha: final.merge_commit_sha });
        return { outcome: "merged", repo: ctx.repo, pr: ctx.pr, head: ctx.head, mergeSha: final.merge_commit_sha, reviewId, verdictIds: evaluation.passes, auditDetail: { mergeSha: final.merge_commit_sha, reviewId, verdictIds: evaluation.passes } };
      } finally {
        releaseLease(ctx);
      }
    });
  }

  function alreadyMerged(ctx, pr) {
    if (pr.head?.sha !== ctx.head) refuse("merged-at-other-head", "The pull request merged at a different head.", { liveHead: String(pr.head?.sha) });
    if (!SHA.test(pr.merge_commit_sha ?? "")) refuse("merge-unverified", "The merged pull request has no merge commit SHA.");
    audit(ctx, "merge", "skipped", { reason: "already-merged", mergeSha: pr.merge_commit_sha });
    return { outcome: "already-merged", repo: ctx.repo, pr: ctx.pr, head: ctx.head, mergeSha: pr.merge_commit_sha, auditDetail: { mergeSha: pr.merge_commit_sha } };
  }

  function status(input) {
    return run("status", input, async ctx => {
      const verdicts = allVerdicts.all(ctx.repo, ctx.pr);
      let live;
      try {
        const gh = await session(ctx);
        const pr = await readPr(gh, ctx);
        const checks = await liveChecks(gh, ctx.repo, pr.head.sha);
        live = { state: pr.state, merged: Boolean(pr.merged), draft: Boolean(pr.draft), head: pr.head.sha, base: String(pr.base?.ref), mergeable: pr.mergeable ?? null, mergeableState: pr.mergeable_state ?? null, mergeSha: pr.merge_commit_sha ?? null, ...checks };
      } catch (error) {
        live = { error: error instanceof BrokerRefusal ? error.code : "internal-error", message: error instanceof BrokerRefusal ? error.message : "Unexpected failure reading live state." };
      }
      const heads = [...new Set(verdicts.map(v => v.head))];
      const evaluations = Object.fromEntries(heads.map(h => {
        const rows = verdicts.filter(v => v.head === h);
        const { code, passes, latest } = evaluateVerdicts(rows, rows[rows.length - 1].author);
        return [h, { code, passes, latest }];
      }));
      const auditRows = auditFor.all(ctx.repo, ctx.pr).map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
      return { outcome: "status", repo: ctx.repo, pr: ctx.pr, verdicts, evaluations, live, audit: auditRows };
    });
  }

  return { verdict, accept, status, close: () => db.close(), db };
}
