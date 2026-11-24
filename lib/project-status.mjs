import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertOwn, CrossProjectError, projectApi } from "./project-gh.mjs";
import { projectKeys, resolveProject } from "./project-registry.mjs";

// One deterministic report for ONE project. No LLM, no combined view: the project entry selects the
// GitHub repository, the T3 project and the deployed-state source, and nothing else is read.
export const REVIEW_CONTEXT = "dunkingsheep/review";
export const CARD_WAIT_MS = 5 * 60 * 1000;
export const ISSUE_STATUS_LABELS = Object.freeze(["in-progress", "in-review", "blocked-owner", "ready-to-deploy"]);
const LIST = "per_page=100";
const DEPLOYED_SHOWN = 5;

// A failing section is reported as unavailable; the others still print. Isolation failures are never soft.
const guarded = async fn => {
  try { return await fn(); }
  catch (error) {
    if (error instanceof CrossProjectError) throw error;
    return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
  }
};
const settle = fn => guarded(async () => ({ ok: true, value: await fn() }));

// ---------------------------------------------------------------- pull requests

export function ciState(checkRuns, statuses) {
  const runs = (checkRuns ?? []).map(r => ({ done: r.status === "completed", good: ["success", "neutral", "skipped"].includes(r.conclusion) }));
  const states = (statuses ?? []).filter(s => s.context !== REVIEW_CONTEXT).map(s => s.state);
  if (!runs.length && !states.length) return "none";
  if (runs.some(r => r.done && !r.good) || states.some(s => ["failure", "error"].includes(s))) return "failing";
  if (runs.some(r => !r.done) || states.includes("pending")) return "pending";
  return "passing";
}

function latestReviews(reviews, head) {
  const latest = new Map();
  for (const review of reviews ?? []) {
    if (review.commit_id !== head || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    latest.set(review.user?.login ?? "?", review.state);
  }
  const states = [...latest.values()];
  return { approved: states.filter(s => s === "APPROVED").length, changesRequested: states.filter(s => s === "CHANGES_REQUESTED").length };
}

async function pullRequests(api, project, brokerVerdicts) {
  const prs = (await api.get(`pulls?state=open&${LIST}`)) ?? [];
  const out = [];
  for (const pr of prs) {
    assertOwn(project, pr, `PR #${pr.number}`);
    const head = pr.head?.sha;
    const [runs, combined, reviews] = await Promise.all([
      api.get(`commits/${head}/check-runs?${LIST}`),
      api.get(`commits/${head}/status?${LIST}`),
      api.get(`pulls/${pr.number}/reviews?${LIST}`),
    ]);
    const statuses = combined?.statuses ?? [];
    const review = statuses.find(s => s.context === REVIEW_CONTEXT);
    out.push({
      number: pr.number, title: pr.title, draft: Boolean(pr.draft), head, branch: pr.head?.ref ?? null,
      author: pr.user?.login ?? null, url: pr.html_url ?? null,
      labels: (pr.labels ?? []).map(l => l.name),
      ci: ciState(runs?.check_runs, statuses),
      verdict: {
        reviews: latestReviews(reviews, head),
        appStatus: review?.state ?? null,
        broker: brokerVerdicts(pr.number, head),
      },
    });
  }
  return { items: out, truncated: prs.length >= 100 };
}

// Optional: the merge broker's recorded verdicts (#120), read-only, filtered to THIS repo and head.
// Absent or unrecognisable stores are reported as unavailable, never guessed at.
export function brokerVerdictReader(project, { dbPath } = {}) {
  if (!dbPath || !existsSync(dbPath)) return () => null;
  return (pr, head) => {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
      const columns = db.prepare("PRAGMA table_info(verdicts)").all().map(c => c.name);
      if (!["repo", "pr", "head", "reviewer_key", "verdict", "id"].every(c => columns.includes(c))) return null;
      // A HOLD recorded as non-blocking (all FOLLOW-UP findings) does not hold the PR.
      const blocking = columns.includes("blocking") ? "blocking" : "1 AS blocking";
      const latest = new Map();
      for (const row of db.prepare(`SELECT reviewer_key, verdict, ${blocking} FROM verdicts WHERE repo = ? AND pr = ? AND head = ? ORDER BY id`).all(project.repo, pr, head))
        latest.set(row.reviewer_key, row);
      const rows = [...latest.values()];
      return {
        pass: rows.filter(r => r.verdict === "PASS").length,
        hold: rows.filter(r => r.verdict === "HOLD" && r.blocking !== 0).length,
        nonBlockingHold: rows.filter(r => r.verdict === "HOLD" && r.blocking === 0).length,
      };
    } catch { return null; }
    finally { db?.close(); }
  };
}

// ---------------------------------------------------------------- issues

async function issuesByLabel(api, project, label, state = "open") {
  const rows = (await api.get(`issues?state=${state}&labels=${encodeURIComponent(label)}&${LIST}`)) ?? [];
  const items = rows.filter(r => !r.pull_request).map(r => {
    assertOwn(project, r, `issue #${r.number}`);
    return {
      number: r.number, title: r.title, state: r.state, url: r.html_url ?? null,
      labels: (r.labels ?? []).map(l => (typeof l === "string" ? l : l.name)),
      assignees: (r.assignees ?? []).map(a => a.login),
    };
  });
  return { items, truncated: rows.length >= 100 };
}

async function issueSections(api, project) {
  const sections = {};
  for (const label of ISSUE_STATUS_LABELS) {
    // GitHub closes an issue on merge ("Closes #N"), so ready-to-deploy is read across states and
    // excludes anything already labelled deployed.
    const state = label === "ready-to-deploy" ? "all" : "open";
    sections[label] = await settle(async () => {
      const result = await issuesByLabel(api, project, label, state);
      return label === "ready-to-deploy"
        ? { ...result, items: result.items.filter(i => !i.labels.includes("deployed")) } : result;
    });
  }
  return sections;
}

// ---------------------------------------------------------------- deployed

const run = (bin, args, { timeoutMs = 15_000 } = {}) => new Promise(resolve =>
  execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) =>
    resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: stdout ?? "", timedOut: Boolean(error?.killed) })));

async function deployedSection(api, project, { runLocal, repoRoot, receiptDir }) {
  if (project.deployed === "deploy-audit") {
    const script = join(repoRoot, "scripts", "deploy.sh");
    if (!existsSync(script)) return { ok: false, reason: "scripts/deploy.sh not present in this checkout (needs #123)" };
    const result = await runLocal(script, ["audit"]);
    if (result.timedOut) return { ok: false, reason: "deploy.sh audit timed out" };
    // audit exits 3 when it flags a stale process; its output is still the audit.
    if (![0, 3].includes(result.code)) return { ok: false, reason: `deploy.sh audit failed (exit ${result.code})` };
    return { ok: true, value: { source: "deploy.sh audit", lines: result.stdout.split("\n").filter(Boolean).slice(0, 40), stale: result.code === 3 } };
  }
  if (project.deployed === "install-receipt") {
    if (!existsSync(receiptDir)) return { ok: false, reason: `receipt directory not found: ${receiptDir}` };
    const found = readdirSync(receiptDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name.startsWith("install-"))
      .map(e => ({ path: join(receiptDir, e.name, "receipt.txt") }))
      .filter(e => existsSync(e.path))
      .map(e => ({ ...e, mtime: statSync(e.path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? 1 : -1));
    if (!found.length) return { ok: false, reason: "no install receipt found" };
    const [latest] = found;
    const lines = readFileSync(latest.path, "utf8").split("\n").map(l => l.trim()).filter(l => /sha-?256|source|head|commit/i.test(l)).slice(0, 4);
    return { ok: true, value: { source: "latest install receipt", path: latest.path, at: new Date(latest.mtime).toISOString(), lines } };
  }
  // poolrad: GitHub is the source: the most recent items labelled deployed.
  const result = await issuesByLabel(api, project, "deployed", "closed");
  return { ok: true, value: { source: "issues labelled deployed", items: result.items.slice(0, DEPLOYED_SHOWN) } };
}

// ---------------------------------------------------------------- T3 lanes

const T3_REQUIRED = {
  projection_projects: ["project_id", "title", "deleted_at"],
  orchestration_v2_projection_threads: ["thread_id", "project_id", "title", "archived_at", "deleted_at"],
  orchestration_v2_projection_runs: ["thread_id", "status", "requested_at"],
  orchestration_v2_projection_runtime_requests: ["thread_id", "kind", "status", "created_at"],
};

const shortId = id => String(id).replace(/^thread:/, "").slice(-8);

// Read-only: the T3 projection database holds every project, so rows are selected by this
// project's single T3 project id and by thread ids that belong to it.
export function readT3Lanes(project, { dbPath, now }) {
  if (!dbPath || !existsSync(dbPath)) throw new Error(`T3 state database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
  try {
    for (const [table, columns] of Object.entries(T3_REQUIRED)) {
      const have = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (!columns.every(c => have.includes(c))) throw new Error(`T3 schema changed: ${table} lacks ${columns.filter(c => !have.includes(c)).join(", ")}`);
    }
    const projects = db.prepare("SELECT project_id FROM projection_projects WHERE title = ? AND deleted_at IS NULL").all(project.t3Project);
    if (projects.length !== 1) throw new Error(`T3 project "${project.t3Project}" matched ${projects.length} projects`);
    const [{ project_id: projectId }] = projects;
    const running = db.prepare(`SELECT t.thread_id, t.title, r.status, r.requested_at AS at
      FROM orchestration_v2_projection_threads t
      JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
      WHERE t.project_id = ? AND t.archived_at IS NULL AND t.deleted_at IS NULL AND r.status IN ('running','queued')
      ORDER BY r.requested_at, t.thread_id`).all(projectId);
    const cards = db.prepare(`SELECT t.thread_id, t.title, q.kind, q.created_at AS at
      FROM orchestration_v2_projection_threads t
      JOIN orchestration_v2_projection_runtime_requests q ON q.thread_id = t.thread_id
      WHERE t.project_id = ? AND t.archived_at IS NULL AND t.deleted_at IS NULL AND q.status = 'pending'
      ORDER BY q.created_at, q.runtime_request_id`).all(projectId);
    const age = at => Math.max(0, now() - Date.parse(at));
    const waiting = new Set(cards.map(c => c.thread_id));
    // One row per lane: running wins over queued, and a lane holding a card is "waiting".
    const lanes = new Map();
    for (const r of running) {
      const lane = lanes.get(r.thread_id) ?? { id: shortId(r.thread_id), title: r.title, state: "queued", since: r.at, queuedRuns: 0 };
      if (r.status === "running") { lane.state = "running"; lane.since = r.at; } else lane.queuedRuns++;
      lanes.set(r.thread_id, lane);
    }
    const card = c => ({ id: shortId(c.thread_id), title: c.title, kind: c.kind, since: c.at, waitingMs: age(c.at) });
    const idle = [...lanes].filter(([id]) => !waiting.has(id)).map(([, lane]) => lane);
    return {
      running: idle.filter(l => l.state === "running"),
      queued: idle.filter(l => l.state === "queued"),
      waiting: cards.map(card),
      cardsOverFiveMinutes: cards.filter(c => age(c.at) > CARD_WAIT_MS).map(card),
    };
  } finally { db.close(); }
}

// ---------------------------------------------------------------- report

export async function buildReport(project, {
  gh, now = () => Date.now(), repoRoot, dbPath = process.env.T3_STATE_DB || join(homedir(), ".local/share/t3shepard/t3/userdata/statev2.sqlite"),
  brokerDb = process.env.DESK_DATA ? join(process.env.DESK_DATA, "merge-broker", "merge.db") : join(homedir(), ".local/share/t3shepard/desk/merge-broker/merge.db"),
  receiptDir = process.env.T3SHEPHERD_LG_RECEIPT_DIR || "/home/hunter/workspace/alice-14-device",
  runLocal = run, readLanes = readT3Lanes,
} = {}) {
  const api = projectApi(gh, project);
  const brokerVerdicts = brokerVerdictReader(project, { dbPath: brokerDb });
  const report = {
    project: project.key, repo: project.repo, t3Project: project.t3Project, generatedAt: new Date(now()).toISOString(),
  };
  report.pullRequests = await settle(() => pullRequests(api, project, brokerVerdicts));
  report.issues = await issueSections(api, project);
  report.deployed = await guarded(() => deployedSection(api, project, { runLocal, repoRoot, receiptDir }));
  report.lanes = await settle(() => readLanes(project, { dbPath, now }));
  report.complete = [report.pullRequests, report.deployed, report.lanes, ...Object.values(report.issues)].every(s => s.ok);
  return report;
}

// ---------------------------------------------------------------- text

const minutes = ms => `${Math.round(ms / 60_000)}m`;
const unavailable = section => `  unavailable: ${section.reason}`;

export function renderReport(report) {
  const out = [];
  const rule = "=".repeat(72);
  out.push(rule, `${report.project}  (${report.repo})   T3 project: ${report.t3Project}`, `generated ${report.generatedAt}   one project only, nothing combined`, rule);

  out.push("", "-- Open pull requests --");
  if (!report.pullRequests.ok) out.push(unavailable(report.pullRequests));
  else if (!report.pullRequests.value.items.length) out.push("  none");
  else for (const pr of report.pullRequests.value.items) {
    const v = pr.verdict;
    const parts = [];
    if (v.broker) parts.push(`broker PASS ${v.broker.pass} / HOLD ${v.broker.hold}${v.broker.nonBlockingHold ? ` / non-blocking HOLD ${v.broker.nonBlockingHold}` : ""}`);
    parts.push(`reviews approved ${v.reviews.approved} / changes-requested ${v.reviews.changesRequested}`);
    parts.push(`app status ${v.appStatus ?? "none"}`);
    out.push(`  #${pr.number} ${pr.draft ? "[draft] " : ""}${pr.title}`,
      `      head ${pr.head?.slice(0, 12)}  branch ${pr.branch}  by ${pr.author}`,
      `      CI ${pr.ci}  |  verdicts at head: ${parts.join("; ")}`);
  }
  if (report.pullRequests.ok && report.pullRequests.value.truncated) out.push("  (first 100 shown)");

  for (const label of ISSUE_STATUS_LABELS) {
    out.push("", `-- Issues: ${label} --`);
    const section = report.issues[label];
    if (!section.ok) out.push(unavailable(section));
    else if (!section.value.items.length) out.push("  none");
    else for (const issue of section.value.items) out.push(`  #${issue.number} ${issue.title}${issue.state === "closed" ? "  (closed by merge, not yet deployed)" : ""}`);
    if (section.ok && section.value.truncated) out.push("  (first 100 shown)");
  }

  out.push("", "-- Deployed --");
  if (!report.deployed.ok) out.push(unavailable(report.deployed));
  else {
    const d = report.deployed.value;
    out.push(`  source: ${d.source}`);
    if (d.path) out.push(`  ${d.path}  (${d.at})`);
    for (const line of d.lines ?? []) out.push(`  ${line}`);
    for (const item of d.items ?? []) out.push(`  #${item.number} ${item.title}`);
    if (d.items && !d.items.length) out.push("  none recorded");
    if (d.stale) out.push("  STALE process flagged by the audit");
  }

  out.push("", "-- T3 lanes --");
  if (!report.lanes.ok) out.push(unavailable(report.lanes));
  else {
    const l = report.lanes.value;
    out.push(`  running ${l.running.length}, queued ${l.queued.length}, waiting on a card ${l.waiting.length}`);
    for (const lane of l.running) out.push(`  running  ${lane.id}  ${lane.title}${lane.queuedRuns ? `  (+${lane.queuedRuns} queued)` : ""}`);
    for (const lane of l.queued) out.push(`  queued   ${lane.id}  ${lane.title}${lane.queuedRuns > 1 ? `  (${lane.queuedRuns} runs)` : ""}`);
    for (const lane of l.waiting) out.push(`  waiting  ${lane.id}  ${lane.title}  (${lane.kind}, ${minutes(lane.waitingMs)})`);
    out.push(`  cards waiting more than 5 minutes: ${l.cardsOverFiveMinutes.length}`);
    for (const card of l.cardsOverFiveMinutes) out.push(`  STUCK  ${card.id}  ${card.title}  ${card.kind}  ${minutes(card.waitingMs)}`);
  }
  out.push("");
  return out.join("\n");
}

// ---------------------------------------------------------------- command line

// Exit: 0 complete, 2 usage, 3 a section was unavailable, 4 cross-project data refused.
export async function runStatusCli(argv, options) {
  const json = argv.includes("--json");
  const positional = argv.filter(a => a !== "--json");
  const project = positional.length === 1 ? resolveProject(positional[0]) : null;
  if (!project || argv.length - positional.length > 1) {
    return { code: 2, stdout: "", stderr: `Usage: scripts/status.sh <${projectKeys().join("|")}> [--json]\nOne project per run; projects are never combined.\n` };
  }
  try {
    const report = await buildReport(project, options);
    return { code: report.complete ? 0 : 3, stdout: json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report), stderr: "" };
  } catch (error) {
    if (error instanceof CrossProjectError) return { code: 4, stdout: "", stderr: `${error.message}\n` };
    return { code: 1, stdout: "", stderr: "Status could not be built.\n" };
  }
}
