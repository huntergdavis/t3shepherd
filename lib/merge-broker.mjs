// Deterministic merge broker (#120). No LLM calls and no review judgment: it
// records reviewer verdicts, applies the acceptance rule in code, checks live
// GitHub state with the Reviewer App installation token, and only then marks
// ready, approves, posts the review status and merges at the pinned head.
//
// Trust model: reviewer and author thread ids are asserted by the caller (the
// Coordinator); the broker checks their grammar and compares them exactly but
// cannot verify them. Anything running as the same Unix user can write the SQLite file
// directly; the append-only triggers guard against mistakes, not tampering.
import { createHash, createSign, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_ALLOWLIST = Object.freeze(["huntergdavis/t3shepherd", "huntergdavis/poolrad-decomp"]);
export const REVIEW_STATUS_CONTEXT = "dunkingsheep/review";
const GITHUB_API = "https://api.github.com";
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const EVIDENCE_LIMIT = 4000;
const FINDING = /^(BLOCKER|FOLLOW-UP): (\S[^\u0000-\u001f\u007f]{0,499})$/;
const FINDINGS_LIMIT = 50;
const MERGEABLE_STATES = new Set(["clean", "has_hooks"]);
const PAGE = 100;
const MAX_PAGES = 20;
const MERGE_RESPONSE_HEADERS = ["x-github-request-id", "x-accepted-github-permissions", "retry-after", "x-ratelimit-remaining"];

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

/**
 * Native T3 thread ids, matched in full and compared as exact strings (VP ruling,
 * #122 round 2). Free-form input is never decoded, case-folded or reduced, so no
 * spelling can alias another: anything outside these grammars, including every
 * t3-thread:// URI, is refused.
 */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const THREAD_ID_GRAMMARS = Object.freeze([
  new RegExp(`^${UUID}$`),
  /^team-[0-9a-f]{32}$/,
  /^mcp:launch:[0-9a-f]{64}$/,
  new RegExp(`^mcp:${UUID}$`),
  new RegExp(`^thread:delegated-task:command%3Amcp%3A${UUID}%3Adelegate-task%3A${UUID}$`),
]);
export function isThreadId(value) {
  return typeof value === "string" && THREAD_ID_GRAMMARS.some(grammar => grammar.test(value));
}

const PEM_BLOCK = /-----BEGIN[\s\S]*?(?:-----END[^\n]*-----|$)/g;

/** Evidence is published in the PR review body: strip controls, neutralise mentions, redact secret shapes. */
export function publishable(text, limit = 600) {
  return String(text)
    .replace(PEM_BLOCK, "[redacted key]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})/g, "[redacted token]")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/@/g, "@\u200b")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, limit);
}

function openDatabase(dbPath, busyTimeoutMs) {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  // busy_timeout first, so a concurrent first open waits instead of failing on the WAL switch.
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))};`);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS verdicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr INTEGER NOT NULL,
      head TEXT NOT NULL,
      reviewer TEXT NOT NULL,
      reviewer_key TEXT NOT NULL,
      author TEXT NOT NULL,
      author_key TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'HOLD')),
      findings TEXT NOT NULL DEFAULT '[]',
      blocking INTEGER NOT NULL DEFAULT 1 CHECK (blocking IN (0, 1)),
      evidence TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS verdicts_target ON verdicts (repo, pr, head, id);
    CREATE TABLE IF NOT EXISTS severity_dispositions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      verdict_id INTEGER NOT NULL REFERENCES verdicts(id),
      finding TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (disposition IN ('FOLLOW-UP', 'BLOCKER')),
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      ruling TEXT NOT NULL,
      reason TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dispositions_verdict ON severity_dispositions (verdict_id, id);
    CREATE TRIGGER IF NOT EXISTS dispositions_no_update BEFORE UPDATE ON severity_dispositions BEGIN SELECT RAISE(ABORT, 'severity dispositions are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS dispositions_no_delete BEFORE DELETE ON severity_dispositions BEGIN SELECT RAISE(ABORT, 'severity dispositions are append-only'); END;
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
 * Apply rules 1 and 2 to the recorded verdicts at one exact head, comparing validated thread ids exactly.
 * Returns { ok, code, message, latest, passes, evidenceGaps }.
 */
export function evaluateVerdicts(rows, authorKey, dispositions = []) {
  const latest = new Map();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) latest.set(row.reviewer_key, row);
  const current = [...latest.values()].sort((a, b) => a.id - b.id);
  const evidenceGaps = [];
  const view = current.map(row => {
    const rulings = new Map();
    for (const d of dispositions) {
      if (d.verdict_id !== row.id || d.head !== row.head) continue;
      if (!rulings.has(d.finding) || rulings.get(d.finding).id < d.id) rulings.set(d.finding, d);
    }
    const findings = recordedFindings(row);
    // Legacy HOLDs with a blocking flag but no named blocker cannot be dispositioned.
    let blocking = row.blocking !== 0 && row.blocking !== 0n && !findings.some(f => f.severity === "BLOCKER");
    for (const f of findings) {
      const ruling = rulings.get(findingText(f));
      const severity = ruling?.disposition ?? f.severity;
      if (severity === "BLOCKER") {
        blocking = true;
      } else if (severity === "FOLLOW-UP") {
        evidenceGaps.push({ verdictId: row.id, verdict: row.verdict, summary: f.summary, ruling });
      }
    }
    return { id: row.id, reviewer: row.reviewer, reviewerKey: row.reviewer_key, verdict: row.verdict, blocking: row.verdict === "HOLD" && blocking, recorded_at: row.recorded_at };
  });
  const result = (ok, code, message, passes = []) => ({ ok, code, message, latest: view, evidenceGaps, passes: passes.map(r => r.id) });
  if (rows.some(r => r.author_key !== authorKey)) return result(false, "author-mismatch", "Recorded verdicts name a different author for this head.");
  if (rows.some(r => r.reviewer_key === authorKey)) return result(false, "author-as-reviewer", "The author thread recorded a verdict on its own change.");
  // Only a HOLD carrying a BLOCKER blocks. A follow-up-only HOLD is neither a PASS nor blocking.
  if (view.some(row => row.blocking)) return result(false, "hold", "A reviewer's latest verdict at this head is a HOLD with a BLOCKER finding.");
  const passes = current.filter(r => r.verdict === "PASS");
  if (passes.length < 2) return result(false, "insufficient-pass", "Fewer than two distinct non-author PASS verdicts at this head.", passes);
  return result(true, "eligible", "Two or more distinct non-author PASS verdicts at this head and no blocking HOLD.", passes);
}

/**
 * Exact-head check semantics shared by `accept` and the completion wake's readiness
 * notice (#405): latest check runs and commit statuses, none pending, all success,
 * and at least one check run.
 */
export function classifyChecks(runs, statuses, combined) {
  const checkRuns = runs.map(r => ({ name: String(r.name), status: String(r.status), conclusion: r.conclusion ?? null }));
  const commitStatuses = statuses.map(s => ({ context: String(s.context), state: String(s.state) }));
  const pending = [...checkRuns.filter(r => r.status !== "completed").map(r => r.name), ...commitStatuses.filter(s => s.state === "pending").map(s => s.context)];
  const failing = [...checkRuns.filter(r => r.status === "completed" && r.conclusion !== "success").map(r => r.name), ...commitStatuses.filter(s => !["pending", "success"].includes(s.state)).map(s => s.context)];
  return { checkRuns, commitStatuses, combinedState: combined?.state ?? null, pending, failing };
}
export const checksGreen = checks => !checks.pending.length && !checks.failing.length && checks.checkRuns.length > 0;

function recordedFindings(row) {
  try {
    const findings = Array.isArray(row.findings) ? row.findings : JSON.parse(row.findings ?? "[]");
    return Array.isArray(findings) ? findings.filter(f => f && typeof f.summary === "string") : [];
  } catch {
    return [];
  }
}

const findingText = ({ severity, summary }) => `${severity}: ${summary}`;

/**
 * Severity (owner decision 2026-11-24, #120): every finding is `BLOCKER: <summary>`
 * or `FOLLOW-UP: <summary>`. A HOLD needs at least one finding; a PASS may carry
 * FOLLOW-UPs as notes but never a BLOCKER.
 */
export function parseFindings(verdict, findings) {
  const list = findings === undefined ? [] : findings;
  if (!Array.isArray(list) || list.length > FINDINGS_LIMIT) refuse("invalid-arguments", `--finding may be given at most ${FINDINGS_LIMIT} times.`);
  const parsed = list.map(finding => {
    const match = typeof finding === "string" ? FINDING.exec(finding) : null;
    if (!match) refuse("invalid-finding", "Each --finding must be 'BLOCKER: <summary>' or 'FOLLOW-UP: <summary>' on one line.");
    return { severity: match[1], summary: match[2] };
  });
  const blocking = parsed.some(f => f.severity === "BLOCKER");
  if (verdict === "HOLD" && !parsed.length) refuse("invalid-finding", "A HOLD needs at least one BLOCKER or FOLLOW-UP finding.");
  if (verdict === "PASS" && blocking) refuse("invalid-finding", "A BLOCKER finding requires a HOLD, not a PASS.");
  return { findings: parsed, blocking };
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
function threadKey(value, role) {
  if (!isThreadId(value)) refuse(`invalid-${role}-id`, `--${role} must be a native T3 thread id (UUID, team-<32 hex>, mcp:launch:<64 hex>, mcp:<UUID> or thread:delegated-task:command%3Amcp%3A<UUID>%3Adelegate-task%3A<UUID>).`);
  return value;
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

/** The installation grant the broker needs. `checks: read` is required to read check runs. */
function permissionsSufficient(perms) {
  const write = p => perms?.[p] === "write";
  return write("contents") && write("pull_requests") && write("statuses") && ["read", "write"].includes(perms?.checks);
}

function mergeResponseDiagnostics(body, headers, bearer) {
  function clean(value) {
    if (typeof value !== "string") return "";
    // Strip complete terminal sequences before removing stray controls or redacting secrets.
    // The first two patterns cover OSC and the other ANSI control strings; the next covers CSI.
    const text = publishable(value
      .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)/g, "")
      .replace(/(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x80-\x9f]*(?:\x1b\\|\x9c)/g, "")
      .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g, "")
      .replace(/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
      .replace(PEM_BLOCK, "[redacted key]")
      .replaceAll(bearer, "[redacted token]")
      .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
      .replace(/\b(?:authorization|(?:set-)?cookie|(?:x[-_])?api[-_ ]?key|private[-_ ]?key|(?:access[-_ ]?)?token)\b["']?\s*[:=][^\r\n]*/gi, "[redacted credential]")
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted credential]")
      .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted token]"), Infinity);
    let end = 0;
    let count = 0;
    for (const point of text) {
      if (count++ === 300) break;
      end += point.length;
    }
    return text.slice(0, end).toWellFormed();
  }
  const diagnostics = {};
  for (const name of ["message", "documentation_url"]) {
    const value = clean(body?.[name]);
    if (value) diagnostics[name] = value;
  }
  if (typeof headers?.get === "function") {
    const keptHeaders = {};
    for (const name of MERGE_RESPONSE_HEADERS) {
      const value = clean(headers.get(name));
      if (value) keptHeaders[name] = value;
    }
    if (Object.keys(keptHeaders).length) diagnostics.headers = keptHeaders;
  }
  return Object.keys(diagnostics).length ? diagnostics : undefined;
}

function githubClient({ apiBase, timeoutMs, fetchImpl }) {
  async function call(method, path, bearer, body, includeMergeDiagnostics = false) {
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
    // Raw bodies are used internally only; the merge call may report sanitized diagnostics.
    const result = { status: response.status, body: parsed, path: path.split("?")[0] };
    if (includeMergeDiagnostics) result.diagnostics = mergeResponseDiagnostics(parsed, response.headers, bearer);
    return result;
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
  const db = openDatabase(options.dbPath, options.busyTimeoutMs ?? 5000);
  const github = githubClient({ apiBase, timeoutMs, fetchImpl });
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const insertAudit = db.prepare("INSERT INTO audit (attempt_id, at, command, repo, pr, head, step, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  function audit(ctx, step, outcome, detail) {
    insertAudit.run(ctx.attemptId, now().toISOString(), ctx.command, ctx.repo ?? null, ctx.pr ?? null, ctx.head ?? null, step, outcome, detail === undefined ? null : JSON.stringify(detail));
  }
  /** After an irreversible write, a failing audit store must not hide the result. */
  function auditAfterWrite(ctx, step, outcome, detail) {
    try { audit(ctx, step, outcome, detail); } catch { ctx.auditIncomplete = true; }
  }
  function immediate(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
  }
  const verdictsAt = db.prepare("SELECT id, head, attempt_id, reviewer, reviewer_key, author, author_key, verdict, findings, blocking, evidence, recorded_at FROM verdicts WHERE repo = ? AND pr = ? AND head = ? ORDER BY id");
  const allVerdicts = db.prepare("SELECT id, head, reviewer, reviewer_key, author, author_key, verdict, findings, blocking, evidence, recorded_at FROM verdicts WHERE repo = ? AND pr = ? ORDER BY id");
  const dispositionsAt = db.prepare(`SELECT d.*, v.head FROM severity_dispositions d JOIN verdicts v ON v.id = d.verdict_id
    WHERE v.repo = ? AND v.pr = ? AND v.head = ? ORDER BY d.id`);
  function evaluateHead(ctx, authorKey, rows = verdictsAt.all(ctx.repo, ctx.pr, ctx.head)) {
    return evaluateVerdicts(rows, authorKey, dispositionsAt.all(ctx.repo, ctx.pr, ctx.head));
  }
  const auditFor = db.prepare("SELECT id, attempt_id, at, command, head, step, outcome, detail FROM audit WHERE repo = ? AND pr = ? ORDER BY id");
  const leaseFor = db.prepare("SELECT attempt_id, expires_at FROM leases WHERE repo = ? AND pr = ?");

  async function run(command, input, body) {
    const ctx = { attemptId: randomUUID(), command, repo: typeof input.repo === "string" ? input.repo.slice(0, 201) : null, pr: null, head: SHA.test(input.head ?? "") ? input.head : null, auditIncomplete: false };
    try {
      ctx.pr = validateCommon(input, allowlist);
      const value = await body(ctx);
      auditAfterWrite(ctx, "result", value.outcome, value.auditDetail);
      delete value.auditDetail;
      return { ok: true, attemptId: ctx.attemptId, ...value, ...(ctx.auditIncomplete ? { auditIncomplete: true } : {}) };
    } catch (error) {
      const known = error instanceof BrokerRefusal;
      const code = known ? error.code : "internal-error";
      const message = known ? error.message : "Unexpected merge broker failure.";
      const detail = known && error.detail ? error.detail : undefined;
      auditAfterWrite(ctx, "result", code, { message, ...(detail ?? {}), ...(known ? {} : { error: String(error?.name ?? "Error") }) });
      return { ok: false, attemptId: ctx.attemptId, outcome: code, message, ...(detail ? { detail } : {}), ...(ctx.auditIncomplete ? { auditIncomplete: true } : {}) };
    }
  }

  function verdict(input) {
    return run("verdict", input, async ctx => {
      validateHead(input.head);
      const reviewerKey = threadKey(input.reviewer, "reviewer");
      const authorKey = threadKey(input.author, "author");
      if (!["PASS", "HOLD"].includes(input.verdict)) refuse("invalid-arguments", "--verdict must be PASS or HOLD.");
      const { findings, blocking } = parseFindings(input.verdict, input.findings);
      if (input.evidence !== undefined && (typeof input.evidence !== "string" || input.evidence.length > EVIDENCE_LIMIT)) {
        refuse("invalid-arguments", `--evidence must be text of at most ${EVIDENCE_LIMIT} characters.`);
      }
      if (reviewerKey === authorKey) refuse("author-as-reviewer", "The author thread cannot record a verdict on its own change.");
      const recordedAt = now().toISOString();
      // Serialised with accept: while an accept attempt holds this PR's lease, no verdict
      // can change the set that attempt is acting on. The caller records it after.
      const id = immediate(() => {
        const lease = leaseFor.get(ctx.repo, ctx.pr);
        if (lease && lease.expires_at > now().getTime()) refuse("accept-in-progress", "An accept attempt holds this pull request; record the verdict after it finishes.", { holder: lease.attempt_id });
        const existing = verdictsAt.all(ctx.repo, ctx.pr, input.head);
        if (existing.some(r => r.author_key !== authorKey)) refuse("author-mismatch", "Recorded verdicts at this head name a different author.");
        if (existing.some(r => r.author_key === reviewerKey)) refuse("author-as-reviewer", "The reviewer is the author recorded at this head.");
        const { lastInsertRowid } = db.prepare("INSERT INTO verdicts (attempt_id, repo, pr, head, reviewer, reviewer_key, author, author_key, verdict, findings, blocking, evidence, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(ctx.attemptId, ctx.repo, ctx.pr, input.head, input.reviewer, reviewerKey, input.author, authorKey, input.verdict, JSON.stringify(findings), blocking ? 1 : 0, input.evidence ?? null, recordedAt);
        return Number(lastInsertRowid);
      });
      return { outcome: "verdict-recorded", verdictId: id, repo: ctx.repo, pr: ctx.pr, head: input.head, reviewer: input.reviewer, reviewerKey, verdict: input.verdict, blocking: input.verdict === "HOLD" && blocking, findings, recordedAt, auditDetail: { verdictId: id, reviewerKey, verdict: input.verdict, blocking: input.verdict === "HOLD" && blocking, findings: findings.length } };
    });
  }

  function dispose(input) {
    return run("dispose", input, ctx => {
      validateHead(input.head);
      const actor = threadKey(input.actor, "actor");
      const { environment, finding, disposition, ruling, reason } = input;
      if (![environment, ruling, reason].every(value => typeof value === "string" && value.trim())) {
        refuse("invalid-arguments", "--environment, --ruling and --reason must be nonblank.");
      }
      if (!/^[1-9][0-9]*$/.test(String(input["verdict-id"])) || !Number.isSafeInteger(Number(input["verdict-id"])) ||
          !["FOLLOW-UP", "BLOCKER"].includes(disposition)) {
        refuse("invalid-arguments", "Supply a positive --verdict-id and --disposition FOLLOW-UP or BLOCKER.");
      }
      const verdictId = Number(input["verdict-id"]);
      if (!options.withClaimRoles) refuse("role-unresolved", "The registered VP role could not be resolved.");
      return options.withClaimRoles(environment, bindings => {
        const callers = bindings.filter(binding => binding.thread === actor);
        if (callers.length !== 1 || callers[0].role.toLowerCase() !== "vp") {
          refuse("vp-required", "The actor must be registered as VP in this environment.", { actor, environment });
        }
        return immediate(() => {
          const target = verdictsAt.all(ctx.repo, ctx.pr, ctx.head).find(row => row.id === verdictId);
          if (!target) refuse("verdict-not-found", "The verdict ID does not belong to this repository, PR and head.");
          if (!recordedFindings(target).some(f => findingText(f) === finding)) refuse("invalid-finding", "Supply the exact recorded finding, including its severity prefix.");
          if (target.verdict === "PASS" && disposition === "BLOCKER") refuse("invalid-disposition", "A VP BLOCKER disposition requires a HOLD.");
          const { lastInsertRowid } = db.prepare(`INSERT INTO severity_dispositions
            (verdict_id, finding, disposition, environment_id, actor, ruling, reason, attempt_id, recorded_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(verdictId, finding, disposition, environment, actor, ruling, reason, ctx.attemptId, now().toISOString());
          const detail = { dispositionId: Number(lastInsertRowid), verdictId, finding, disposition, environment, actor, ruling, reason };
          audit(ctx, "disposition", "recorded", detail);
          return { outcome: "disposition-recorded", ...detail };
        });
      });
    });
  }

  async function session(ctx) {
    const credentials = loadCredentials();
    const jwt = appJwt(credentials, Math.floor(now().getTime() / 1000));
    const installation = await github.expect("GET", `/repos/${ctx.repo}/installation`, jwt);
    if (!permissionsSufficient(installation?.permissions)) {
      refuse("app-permissions-insufficient", "Reviewer App lacks contents, pull_requests or statuses write, or checks read.");
    }
    if (!Number.isSafeInteger(installation.id)) refuse("github-error", "Installation response is malformed.");
    // Repository filter only: a `permissions` subset is answered 422 for this app
    // (sheep-recall:chunk:266841). The grant is validated above and on the response.
    const minted = await github.expect("POST", `/app/installations/${installation.id}/access_tokens`, jwt, { repositories: [ctx.repo.split("/")[1]] }, [201]);
    const token = minted?.token;
    if (typeof token !== "string" || !token) refuse("github-error", "Installation token response is malformed.");
    const scoped = minted.repositories;
    if (!Array.isArray(scoped) || scoped.length !== 1 || String(scoped[0]?.full_name).toLowerCase() !== ctx.repo.toLowerCase()) {
      refuse("token-scope-mismatch", "The installation token is not scoped to exactly this repository.");
    }
    if (!permissionsSufficient(minted.permissions)) refuse("app-permissions-insufficient", "The installation token lacks a required permission.");
    const botLogin = `${credentials.slug}[bot]`;
    return {
      botLogin,
      get: path => github.expect("GET", path, token),
      post: (path, body, ok = [200, 201]) => github.expect("POST", path, token, body, ok),
      put: (path, body) => github.call("PUT", path, token, body, true),
      graphql: async (query, variables) => {
        const result = await github.expect("POST", "/graphql", token, { query, variables });
        if (!result || result.errors) refuse("github-error", "GitHub GraphQL mutation returned errors.", { step: "graphql" });
        return result.data;
      },
    };
  }

  /** Never trusts total_count to stop early: only a short page ends a listing. */
  async function paginate(gh, path, key) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const body = await gh.get(`${path}${sep}per_page=${PAGE}&page=${page}`);
      const list = key ? body?.[key] : body;
      if (!Array.isArray(list)) refuse("github-error", `Malformed list at ${path.split("?")[0]}.`);
      items.push(...list);
      if (list.length < PAGE) {
        const total = key ? body.total_count : undefined;
        if (Number.isSafeInteger(total) && items.length < total) refuse("github-error", `Listing at ${path.split("?")[0]} ended short of its total.`);
        return { items, body };
      }
    }
    refuse("github-error", `Too many pages at ${path.split("?")[0]}.`);
  }

  async function liveChecks(gh, repo, head) {
    const { items: runs } = await paginate(gh, `/repos/${repo}/commits/${head}/check-runs?filter=latest`, "check_runs");
    const { items: statuses, body: combined } = await paginate(gh, `/repos/${repo}/commits/${head}/status`, "statuses");
    return classifyChecks(runs, statuses, combined);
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

  /**
   * Every live gate. With requireReady, a draft or unknown mergeability is polled, then refused.
   * With allowBlocked, mergeable_state "blocked" passes: before the app's own approval and
   * dunkingsheep/review status exist, branch protection necessarily reports "blocked". The
   * merge step re-requires a clean state once both are recorded (awaitMergeable).
   */
  async function gates(gh, ctx, defaultBranch, { requireReady, allowBlocked = false }) {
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
      if (allowBlocked && pr.mergeable === true && pr.mergeable_state === "blocked") return { pr, checks };
      const computing = pr.mergeable === null || pr.mergeable_state === "unknown";
      if (!computing || attempt >= pollAttempts) refuse("not-mergeable", "The pull request is not cleanly mergeable.", { mergeable: pr.mergeable ?? null, mergeableState: String(pr.mergeable_state) });
      await sleep(pollDelayMs);
    }
  }

  /** After approval and status: the pinned head must be cleanly mergeable, polled while GitHub recomputes. */
  async function awaitMergeable(gh, ctx, defaultBranch) {
    for (let attempt = 1; ; attempt++) {
      const pr = await readPr(gh, ctx);
      if (pr.merged) return pr;
      if (pr.state !== "open") refuse("pr-not-open", "The pull request is not open.");
      if (pr.head.sha !== ctx.head) refuse("head-changed", "The head moved before the merge.", { liveHead: pr.head.sha });
      if (pr.base?.ref !== defaultBranch || pr.base?.repo?.full_name !== ctx.repo) refuse("base-not-default", "The pull request base is not this repository's default branch.", { base: String(pr.base?.ref) });
      if (pr.mergeable === true && MERGEABLE_STATES.has(pr.mergeable_state)) return pr;
      const settling = pr.mergeable === null || pr.mergeable_state === "unknown" || (pr.mergeable === true && pr.mergeable_state === "blocked");
      if (!settling || attempt >= pollAttempts) refuse("not-mergeable", "The pull request is not cleanly mergeable after the app approval and review status.", { mergeable: pr.mergeable ?? null, mergeableState: String(pr.mergeable_state) });
      await sleep(pollDelayMs);
    }
  }

  function pinAcceptance(ctx, authorKey) {
    const snapshot = immediate(() => {
      const rows = verdictsAt.all(ctx.repo, ctx.pr, ctx.head);
      const dispositions = dispositionsAt.all(ctx.repo, ctx.pr, ctx.head);
      const evaluation = evaluateVerdicts(rows, authorKey, dispositions);
      audit(ctx, "verdicts", evaluation.code, {
        passes: evaluation.passes,
        latest: evaluation.latest.map(r => ({ id: r.id, verdict: r.verdict })),
        dispositionIds: [...new Set(evaluation.evidenceGaps.flatMap(gap => gap.ruling ? [gap.ruling.id] : []))],
      });
      if (!evaluation.ok) return { evaluation };
      const at = now().getTime();
      const lease = leaseFor.get(ctx.repo, ctx.pr);
      if (lease && lease.expires_at > at) return { evaluation, holder: lease.attempt_id };
      db.prepare("INSERT OR REPLACE INTO leases (repo, pr, attempt_id, expires_at) VALUES (?, ?, ?, ?)").run(ctx.repo, ctx.pr, ctx.attemptId, at + leaseMs);
      return { rows, dispositions, evaluation };
    });
    const { evaluation, holder } = snapshot;
    if (!evaluation.ok) refuse(evaluation.code, evaluation.message, { passes: evaluation.passes });
    if (holder) refuse("busy", "Another accept attempt holds this pull request.", { holder });
    return snapshot;
  }

  function releaseLease(ctx) {
    try {
      db.prepare("DELETE FROM leases WHERE repo = ? AND pr = ? AND attempt_id = ?").run(ctx.repo, ctx.pr, ctx.attemptId);
    } catch {
      ctx.auditIncomplete = true; // the lease then lapses at its expiry
    }
  }

  /**
   * Write fence, run immediately before every GitHub write. In one IMMEDIATE
   * transaction it confirms this attempt still holds the lease (and renews it),
   * checks for invalidating verdict writes outside the broker using the pinned
   * dispositions, and appends a write-ahead audit row for the pinned evidence.
   */
  function fence(ctx, step, authorKey, snapshot, detail) {
    return immediate(() => {
      const at = now().getTime();
      const lease = leaseFor.get(ctx.repo, ctx.pr);
      if (!lease || lease.attempt_id !== ctx.attemptId || lease.expires_at <= at) refuse("lease-lost", `This attempt no longer holds the pull request lease before ${step}.`);
      db.prepare("UPDATE leases SET expires_at = ? WHERE repo = ? AND pr = ? AND attempt_id = ?").run(at + leaseMs, ctx.repo, ctx.pr, ctx.attemptId);
      const rows = verdictsAt.all(ctx.repo, ctx.pr, ctx.head);
      const current = evaluateVerdicts(rows, authorKey, snapshot.dispositions);
      if (!current.ok) refuse(current.code, `${current.message} Re-checked before ${step}.`, { step, passes: current.passes });
      audit(ctx, step, "attempt", { verdictIds: snapshot.evaluation.passes, ...detail });
    });
  }

  function approvalEvidence(ctx, { passes, evidenceGaps }, rows) {
    const cited = rows.filter(r => passes.includes(r.id));
    const ruled = evidenceGaps.filter(gap => gap.ruling);
    const ordinary = evidenceGaps.filter(gap => !gap.ruling).slice(0, 50);
    const gaps = [...ruled, ...ordinary].map(followUpLine);
    // Bind the complete gap set, including entries omitted from the displayed excerpt.
    const digest = createHash("sha256").update(JSON.stringify([passes, evidenceGaps])).digest("hex");
    return [
      `Project acceptance at ${ctx.head}, recorded by the merge broker.`,
      "",
      "The app did not review the code; it reads nothing and judges nothing. It records acceptance on the strength of these independent reviewer verdicts at this exact commit, as asserted by the recording Coordinator:",
      ...cited.map(r => `- verdict #${r.id}: PASS from ${publishable(r.reviewer, 200)} at ${r.recorded_at}${r.evidence ? ` — ${publishable(r.evidence)}` : ""}`),
      ...(gaps.length ? ["", "Recorded non-blocking follow-ups:", ...gaps] : []),
      "",
      `Author thread: ${publishable(cited[0]?.author ?? "", 200)}.`,
      `Acceptance evidence SHA-256: ${digest}.`,
    ].join("\n");
  }

  function followUpLine({ verdictId, verdict, summary, ruling }) {
    const citation = ruling ? `; VP disposition #${ruling.id}, ruling ${publishable(ruling.ruling)} (full reason in broker audit)` : "";
    return `- FOLLOW-UP (verdict #${verdictId}, ${verdict}${citation}): ${publishable(summary, 300)}`;
  }

  function accept(input) {
    return run("accept", input, async ctx => {
      validateHead(input.head);
      const authorKey = threadKey(input.author, "author");
      const snapshot = pinAcceptance(ctx, authorKey);
      const { evaluation, rows } = snapshot;
      try {
        const gh = await session(ctx);
        audit(ctx, "credentials", "ok");
        const repoInfo = await gh.get(`/repos/${ctx.repo}`);
        const defaultBranch = repoInfo?.default_branch;
        if (typeof defaultBranch !== "string" || !defaultBranch) refuse("github-error", "Repository response is malformed.");

        const existing = await readPr(gh, ctx);
        if (existing.merged) return alreadyMerged(ctx, existing);

        let live = await gates(gh, ctx, defaultBranch, { requireReady: false, allowBlocked: true });
        if (live.merged) return alreadyMerged(ctx, live.pr);
        audit(ctx, "gates", "ok", { draft: Boolean(live.pr.draft), baseSha: String(live.pr.base?.sha), checkRuns: live.checks.checkRuns.length, statuses: live.checks.commitStatuses.length });

        // 1. Ready. Only the app marks ready; authors never do (owner ruling i49030).
        if (live.pr.draft) {
          if (typeof live.pr.node_id !== "string") refuse("github-error", "Pull request node id is missing.");
          fence(ctx, "ready", authorKey, snapshot);
          const data = await gh.graphql("mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}", { id: live.pr.node_id });
          if (data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) refuse("ready-failed", "The ready-for-review mutation did not take effect.");
          audit(ctx, "ready", "done");
        } else {
          audit(ctx, "ready", "skipped", { reason: "not-draft" });
        }

        // 2. Re-verify: head unchanged and every gate, now including mergeability. "blocked" is
        // allowed here only because the app's approval and status (steps 3-4) are not yet recorded.
        live = await gates(gh, ctx, defaultBranch, { requireReady: true, allowBlocked: true });
        if (live.merged) return alreadyMerged(ctx, live.pr);
        audit(ctx, "reverify", "ok", { mergeableState: live.pr.mergeable_state, baseSha: String(live.pr.base?.sha) });

        // 3. APPROVE as the app, citing the verdict IDs and evidence gaps pinned for this attempt.
        const { items: reviews } = await paginate(gh, `/repos/${ctx.repo}/pulls/${ctx.pr}/reviews`);
        const evidence = approvalEvidence(ctx, evaluation, rows);
        const prior = reviews.reduce((latest, review) => {
          if (review?.user?.login !== gh.botLogin || review.state !== "APPROVED" || review.commit_id !== ctx.head) return latest;
          return !latest || review.id > latest.id ? review : latest;
        }, null);
        const priorEvidence = typeof prior?.body === "string"
          ? prior.body.replace(/\r\n/g, "\n").trimEnd().replace(new RegExp(`\\nBroker attempt: ${UUID}\\.$`), "")
          : null;
        let reviewId;
        if (prior && priorEvidence === evidence) {
          reviewId = prior.id;
          audit(ctx, "approve", "skipped", { reason: "already-approved", reviewId });
        } else {
          fence(ctx, "approve", authorKey, snapshot);
          const body = `${evidence}\nBroker attempt: ${ctx.attemptId}.`;
          const review = await gh.post(`/repos/${ctx.repo}/pulls/${ctx.pr}/reviews`, { commit_id: ctx.head, event: "APPROVE", body }, [200]);
          if (review?.state !== "APPROVED" || review?.commit_id !== ctx.head) refuse("approve-failed", "The app approval was not recorded at the pinned head.");
          reviewId = review.id;
          audit(ctx, "approve", "done", { reviewId, verdictIds: evaluation.passes });
        }

        // 4. dunkingsheep/review = success on the head.
        const reviewStatus = live.checks.commitStatuses.find(s => s.context === REVIEW_STATUS_CONTEXT);
        if (reviewStatus?.state === "success") {
          audit(ctx, "status", "skipped", { reason: "already-success" });
        } else {
          fence(ctx, "status", authorKey, snapshot);
          const status = await gh.post(`/repos/${ctx.repo}/statuses/${ctx.head}`, {
            state: "success",
            context: REVIEW_STATUS_CONTEXT,
            description: `Accepted on ${evaluation.passes.length} independent exact-head PASS verdicts`,
            target_url: `https://github.com/${ctx.repo}/pull/${ctx.pr}`,
          }, [201]);
          if (status?.state !== "success") refuse("status-failed", "The review status was not recorded.");
          audit(ctx, "status", "done");
        }

        // Head pin once more immediately before the merge, now requiring a clean state: any
        // branch-protection requirement other than the app's own is still unmet if it stays
        // "blocked". The merge call also pins sha.
        const beforeMerge = await awaitMergeable(gh, ctx, defaultBranch);
        if (beforeMerge.merged) return alreadyMerged(ctx, beforeMerge);
        audit(ctx, "mergeable", "ok", { mergeableState: beforeMerge.mergeable_state });

        // 5. Merge at the pinned head with a merge commit, behind a write-ahead fence.
        fence(ctx, "merge", authorKey, snapshot, { baseSha: String(beforeMerge.base?.sha) });
        let merge = null;
        try {
          merge = await gh.put(`/repos/${ctx.repo}/pulls/${ctx.pr}/merge`, { sha: ctx.head, merge_method: "merge" });
        } catch (error) {
          if (!(error instanceof BrokerRefusal && error.code === "github-unavailable")) throw error;
        }
        if (merge?.status === 409) refuse("head-changed", "GitHub refused the merge because the head moved.");
        let mergeSha = merge?.status === 200 && merge.body?.merged === true && SHA.test(merge.body?.sha ?? "") ? merge.body.sha : null;
        if (!mergeSha) {
          // The response was lost or unclear: GitHub's own record decides.
          let after;
          try { after = await readPr(gh, ctx); } catch { refuse("merge-uncertain", "The merge response was lost and the pull request could not be re-read; run status or accept again."); }
          if (after.merged && after.head.sha === ctx.head && SHA.test(after.merge_commit_sha ?? "")) {
            mergeSha = after.merge_commit_sha;
            auditAfterWrite(ctx, "merge", "recovered", { mergeSha, httpStatus: merge?.status ?? null });
          } else if (!merge) {
            refuse("merge-uncertain", "The merge response was lost and the pull request is not merged at this head.");
          } else {
            const github = merge.diagnostics;
            const reason = github ? ` GitHub response: ${JSON.stringify(github)}` : "";
            refuse("merge-failed", `GitHub did not merge (HTTP ${merge.status}).${reason}`, {
              status: merge.status, ...(github ? { github } : {}),
            });
          }
        } else {
          auditAfterWrite(ctx, "merge", "done", { mergeSha });
        }

        // 6. Verify merged and record the merge SHA. From here on the merge is a fact:
        // later failures are reported with the merge SHA, never as a failure without it.
        let verified = false;
        try {
          const final = await readPr(gh, ctx);
          verified = Boolean(final.merged) && final.merge_commit_sha === mergeSha && final.head.sha === ctx.head;
        } catch { verified = false; }
        if (!verified) refuse("merge-unverified", "Merged, but post-merge verification did not match; inspect the pull request.", { mergeSha });
        auditAfterWrite(ctx, "verify", "ok", { mergeSha });
        return { outcome: "merged", repo: ctx.repo, pr: ctx.pr, head: ctx.head, mergeSha, reviewId, verdictIds: evaluation.passes, auditDetail: { mergeSha, reviewId, verdictIds: evaluation.passes } };
      } finally {
        releaseLease(ctx);
      }
    });
  }

  function alreadyMerged(ctx, pr) {
    if (pr.head?.sha !== ctx.head) refuse("merged-at-other-head", "The pull request merged at a different head.", { liveHead: String(pr.head?.sha) });
    if (!SHA.test(pr.merge_commit_sha ?? "")) refuse("merge-unverified", "The merged pull request has no merge commit SHA.");
    auditAfterWrite(ctx, "merge", "skipped", { reason: "already-merged", mergeSha: pr.merge_commit_sha });
    return { outcome: "already-merged", repo: ctx.repo, pr: ctx.pr, head: ctx.head, mergeSha: pr.merge_commit_sha, auditDetail: { mergeSha: pr.merge_commit_sha } };
  }

  function status(input) {
    return run("status", input, async ctx => {
      const verdicts = allVerdicts.all(ctx.repo, ctx.pr).map(v => ({ ...v, findings: JSON.parse(v.findings ?? "[]") }));
      let live;
      try {
        const gh = await session(ctx);
        const pr = await readPr(gh, ctx);
        const checks = await liveChecks(gh, ctx.repo, pr.head.sha);
        live = { state: pr.state, merged: Boolean(pr.merged), draft: Boolean(pr.draft), head: pr.head.sha, base: String(pr.base?.ref), baseSha: pr.base?.sha ?? null, mergeable: pr.mergeable ?? null, mergeableState: pr.mergeable_state ?? null, mergeSha: pr.merge_commit_sha ?? null, ...checks };
      } catch (error) {
        live = { error: error instanceof BrokerRefusal ? error.code : "internal-error", message: error instanceof BrokerRefusal ? error.message : "Unexpected failure reading live state." };
      }
      const heads = [...new Set(verdicts.map(v => v.head))];
      const evaluations = Object.fromEntries(heads.map(h => {
        const rows = verdicts.filter(v => v.head === h);
        const { code, passes, latest, evidenceGaps } = evaluateHead({ ...ctx, head: h }, rows[rows.length - 1].author_key, rows);
        return [h, { code, passes, latest, evidenceGaps }];
      }));
      const lease = leaseFor.get(ctx.repo, ctx.pr);
      const auditRows = auditFor.all(ctx.repo, ctx.pr).map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
      return { outcome: "status", repo: ctx.repo, pr: ctx.pr, verdicts, evaluations, lease: lease && lease.expires_at > now().getTime() ? lease : null, live, audit: auditRows };
    });
  }

  return { verdict, dispose, accept, status, close: () => db.close(), db };
}
