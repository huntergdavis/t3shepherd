import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { approvalKinds, validApprovalRequestId } from "./public/native-approval.js";
import { checksGreen, classifyChecks } from "./lib/merge-broker.mjs";

const exec = promisify(execFile);
export const stuckApprovalMs = 180_000;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const prefixPattern = /^[A-Za-z0-9_-]{1,40}-$/;
const sha = /^[a-f0-9]{40}$/;
const invocation = /^(?!0{32})[a-f0-9]{32}$/;
const conclusions = new Set(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure"]);
const pageSize = 20;
export const buildPageSize = 20;
const buildUnit = /^[A-Za-z0-9_@.-]{1,180}\.service$/;
const buildLogTag = "t3-coordinator-build";
const terminal = (state, sub) => ["inactive:dead", "failed:failed", "active:exited"].includes(state + ":" + sub);
export const noticeKey = (kind, ...parts) =>
  "event:" + kind + ":" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function approvalNotices(view, environment, project, source, current, wasDecided, onlyRequest) {
  const thread = view?.thread;
  if (!thread || thread.id !== source || thread.projectId !== project || thread.deletedAt || thread.archivedAt) return [];
  const requests = view.runtimeRequests ?? [];
  const seen = new Set(), duplicates = new Set();
  for (const request of requests) {
    if (seen.has(request.id)) duplicates.add(request.id);
    seen.add(request.id);
  }
  return requests.filter(request => (!onlyRequest || request.id === onlyRequest) && approvalKinds.has(request.kind) && request.status === "pending" &&
    request.decision == null && validApprovalRequestId(request.id) && !duplicates.has(request.id) &&
    typeof request.createdAt === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(request.createdAt) &&
    current - Date.parse(request.createdAt) > stuckApprovalMs
  ).slice(0, pageSize).flatMap(request => {
    // Only non-secret identity travels. Command text, options and prompts stay in the source.
    const { id, kind, createdAt } = request;
    if (wasDecided(environment, project, source, id)) return [];
    return [{
      kind: "approval", project, source, request: id, requestKind: kind, createdAt,
      key: noticeKey("approval", source, id, createdAt),
    }];
  });
}

export function eventText(event, environment) {
  const project = "Project ID " + JSON.stringify(event.project);
  if (event.kind === "approval") return [
    "An approval request has been waiting for more than three minutes.",
    project,
    "Lane " + `t3-thread://v2/${environment}/${event.source}`,
    "Request ID " + JSON.stringify(event.request),
    "Request kind " + event.requestKind,
    "Created at " + event.createdAt,
  ].join("\n");
  if (event.kind === "build") return [
    "A configured build invocation finished.", project,
    "Unit " + event.unit, "Invocation " + event.invocation,
    (["1", "exited"].includes(event.code) ? "Exit status " : "Terminated by signal ") + event.status +
      (["3", "dumped"].includes(event.code) ? " (core dumped)" : "") + " (" + event.result + ")",
    "User journal: journalctl --user _SYSTEMD_INVOCATION_ID=" + event.invocation,
  ].join("\n");
  if (event.kind === "ready") return [
    "CI is green and the required verdicts are recorded at this pull request head. " +
      "Inspect it, then run broker accept if it is still eligible. This notice is not an acceptance.",
    project, "Pull request https://github.com/" + event.repo + "/pull/" + event.number,
    "Head " + event.head,
    "Recorded PASS verdict IDs " + event.passes.join(", "),
  ].join("\n");
  return [
    event.kind === "pr-head" ? "A watched pull request changed head." : "Completed CI for a watched pull request head.",
    project, "Pull request https://github.com/" + event.repo + "/pull/" + event.number,
    "Head " + event.head,
    ...(event.kind === "ci" ? ["Check suite conclusions " + event.conclusions.join(", ")] : []),
  ].join("\n");
}

export function validateEventSources(config, allowedProjects) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid event configuration");
  const repos = config.repositories ?? [], units = config.unitPrefixes ?? [];
  if (!Array.isArray(repos) || !Array.isArray(units) || repos.length > 4 || units.length > 4)
    throw new Error("Event configuration exceeds its poll budget");
  for (const { project, repo } of repos)
    if (!allowedProjects.has(project) || typeof repo !== "string" || !repoPattern.test(repo) ||
        repo.length > 200 || repo.split("/").some(part => [".", ".."].includes(part)))
      throw new Error("Invalid repository scope");
  if (new Set(repos.map(({ repo }) => repo.toLowerCase())).size !== repos.length)
    throw new Error("Ambiguous repository scope");
  for (const { project, prefix } of units)
    if (!allowedProjects.has(project) || typeof prefix !== "string" || !prefixPattern.test(prefix) ||
        units.filter(item => prefix.startsWith(item.prefix)).length !== 1)
      throw new Error("Invalid or overlapping unit prefix scope");
  return { repos: repos.map(({ project, repo }) => ({ project, repo: repo.toLowerCase() })), units };
}

const verdictIds = passes => Array.isArray(passes) && passes.length >= 2 &&
  passes.every(id => Number.isSafeInteger(id) && id > 0);
const pageLimit = 100;

// Latest check runs and commit statuses at one exact head, classified exactly as the
// merge broker's `accept` gate does. Each read is complete or throws.
export async function exactHeadChecks(repo, head, request, signal) {
  if (!sha.test(head)) throw new Error("Invalid head");
  const runs = await request(`repos/${repo}/commits/${head}/check-runs?filter=latest&per_page=${pageLimit}`, signal);
  const status = await request(`repos/${repo}/commits/${head}/status?per_page=${pageLimit}`, signal);
  if (!Array.isArray(runs?.check_runs) || runs.total_count !== runs.check_runs.length ||
      !Array.isArray(status?.statuses) || status.total_count !== status.statuses.length)
    throw new Error("Incomplete check read");
  return classifyChecks(runs.check_runs, status.statuses, status);
}

// A head is ready for broker accept when the merge broker's recorded verdicts at that
// exact head are eligible and its current check runs and statuses pass the broker's own
// gate. Either may change first: the check runs on every sweep until a notice is sent,
// and CI is read live each time, so a same-head rerun counts.
export async function readyEvents({ project, repo }, heads, { checks, readiness, needsReady, offer, signal }) {
  let unavailable = 0;
  for (const { number, head } of heads) {
    signal.throwIfAborted();
    const key = noticeKey("ready", repo, number, head);
    if (!needsReady(project, key)) continue;
    let passes;
    try { passes = readiness(repo, number, head); } catch { unavailable++; continue; }
    if (!verdictIds(passes)) continue;
    try {
      if (!checksGreen(await checks(repo, head, signal))) continue;
    } catch { signal.throwIfAborted(); unavailable++; continue; }
    offer({ kind: "ready", project, repo, number, head, passes: [...passes].sort((a, b) => a - b), key });
  }
  return unavailable;
}

export async function githubEvents({ project, repo }, { request, previousHead, setHead, offer, needsCi, takeCi, signal, ready }) {
  const pulls = await request(`repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${pageSize}`, signal);
  if (!Array.isArray(pulls) || pulls.length > pageSize) throw new Error("Invalid pull response");
  const pending = [];
  for (const pr of pulls) {
    signal.throwIfAborted();
    const number = pr?.number, head = pr?.head?.sha;
    if (!Number.isSafeInteger(number) || number <= 0 || pr?.state !== "open" || !sha.test(head ?? "")) continue;
    const old = previousHead(repo, number);
    if (!old || (old !== head && offer({ kind: "pr-head", project, repo, number, head,
      key: noticeKey("pr-head", repo, number, head) }))) setHead(repo, number, head);
    const key = noticeKey("ci", repo, number, head);
    if (needsCi(project, key)) pending.push({ number, head, key });
  }
  const heads = [];
  for (const pr of pulls) {
    const number = pr?.number, head = pr?.head?.sha;
    if (Number.isSafeInteger(number) && number > 0 && pr?.state === "open" && sha.test(head ?? "")) heads.push({ number, head });
  }
  let unavailable = 0;
  for (const { number, head, key } of takeCi(repo, pending)) {
    signal.throwIfAborted();
    try {
      const data = await request(`repos/${repo}/commits/${head}/check-suites?per_page=${pageSize}`, signal);
      const suites = data?.check_suites;
      if (!Array.isArray(suites) || !suites.length || suites.length > pageSize || data.total_count !== suites.length ||
          !suites.every(suite => suite.head_sha === head && suite.status === "completed" && conclusions.has(suite.conclusion))) continue;
      offer({ kind: "ci", project, repo, number, head,
        conclusions: [...new Set(suites.map(suite => suite.conclusion))].sort(), key });
    } catch { signal.throwIfAborted(); unavailable++; }
  }
  // After this sweep's CI offers, so a head whose verdicts were recorded first is ready at once.
  if (ready) unavailable += await readyEvents({ project, repo }, heads, { ...ready, offer, signal });
  return unavailable;
}

export function retainedBuildPage(list, prefix, after) {
  if (!Array.isArray(list)) throw new Error("Invalid unit inventory");
  const names = [...new Set(list.filter(row => typeof row?.unit === "string" && row.unit.startsWith(prefix) && buildUnit.test(row.unit) &&
    terminal(row.active, row.sub)).map(row => row.unit))].sort();
  const start = names.findIndex(name => name > after);
  const offset = Math.max(start, 0);
  return names.slice(offset, offset + buildPageSize);
}

export function finishedBuilds(output, { project, prefix }, after, through) {
  const checked = [];
  for (const block of output.trim().split(/\n\n+/)) {
    const fields = Object.fromEntries(block.split("\n").filter(line => line.includes("=")).map(line => {
      const index = line.indexOf("=");
      return [line.slice(0, index), line.slice(index + 1)];
    }));
    const { Id, ActiveState, SubState, InvocationID, ExecMainCode, ExecMainStatus, Result, ExecMainExitTimestamp } = fields;
    const finished = /^@(\d{1,12})$/.exec(ExecMainExitTimestamp ?? "");
    const exitedAt = finished ? Number(finished[1]) * 1000 : 0;
    const start = Number(fields.ExecMainStartTimestampMonotonic), exit = Number(fields.ExecMainExitTimestampMonotonic);
    if (!Id?.startsWith(prefix) || !buildUnit.test(Id) || !terminal(ActiveState, SubState) ||
        !(exitedAt > after && exitedAt <= through) ||
        !invocation.test(InvocationID ?? "") || !/^[123]$/.test(ExecMainCode ?? "") ||
        !/^\d{1,3}$/.test(ExecMainStatus ?? "") || !/^[a-z-]{1,32}$/.test(Result ?? "") ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(exit) || start <= 0 || exit < start) continue;
    checked.push({ kind: "build", project, unit: Id, invocation: InvocationID,
      code: ExecMainCode, status: ExecMainStatus, result: Result,
      key: noticeKey("build", Id, InvocationID) });
    if (checked.length >= buildPageSize) break;
  }
  return checked;
}

export function journalBuilds(output, { project, prefix }, after, through) {
  const checked = [];
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    const entry = JSON.parse(line);
    const { _SYSTEMD_USER_UNIT: unit, _SYSTEMD_INVOCATION_ID: run, __REALTIME_TIMESTAMP: timestamp } = entry;
    const exitedAt = Number(timestamp) / 1000;
    if (typeof unit !== "string" || !unit.startsWith(prefix) || !buildUnit.test(unit) ||
        typeof run !== "string" || !invocation.test(run) || !(exitedAt > after && exitedAt <= through) ||
        typeof entry.MESSAGE !== "string") continue;
    let marker;
    try { marker = JSON.parse(entry.MESSAGE); } catch { continue; }
    const { type, code, status, result } = marker ?? {};
    if (type !== "completion-build-exit-v1" || typeof status !== "string" || typeof result !== "string" ||
        !/^[a-z-]{1,32}$/.test(result) ||
        !(code === "exited" && /^\d{1,3}$/.test(status) ||
          ["killed", "dumped"].includes(code) && /^[A-Z0-9+_-]{1,16}$/.test(status))) continue;
    checked.push({ kind: "build", project, unit, invocation: run, code, status, result,
      key: noticeKey("build", unit, run) });
  }
  return checked;
}

const options = signal => ({ encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 192 * 1024,
  signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", SYSTEMD_PAGER: "cat", LC_ALL: "C" } });

// Filter inside gh so execFile never buffers PR bodies or check-suite app metadata.
const githubFields = {
  pulls: "map({number, state, head: {sha: .head.sha}})",
  "check-suites": "{total_count, check_suites: [.check_suites[] | {head_sha, status, conclusion}]}",
  "check-runs": "{total_count, check_runs: [.check_runs[] | {name, status, conclusion}]}",
  status: "{state, total_count, statuses: [.statuses[] | {context, state}]}",
};
// Paginated exact-head reads print one projected page per line; merge them.
const paginated = { "check-runs": "check_runs", status: "statuses" };

export function localEventReaders({ runGitHub = exec } = {}) {
  return {
    async github(endpoint, signal) {
      const resource = /\/(pulls|check-suites|check-runs|status)\?/.exec(endpoint)?.[1];
      if (!resource) throw new Error("Unsupported GitHub event read");
      const list = paginated[resource];
      const { stdout } = await runGitHub("/usr/bin/gh", [
        "api", "--hostname", "github.com", "--method", "GET", ...(list ? ["--paginate"] : []),
        "--jq", githubFields[resource], endpoint,
      ], options(signal));
      if (!list) return JSON.parse(stdout);
      const pages = stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      if (!pages.length || !pages.every(page => Array.isArray(page?.[list]))) throw new Error("Invalid GitHub page set");
      return { ...pages[0], [list]: pages.flatMap(page => page[list]) };
    },
    async unitNames(prefix, signal) {
      const { stdout } = await exec("/usr/bin/systemctl", ["--user", "--no-pager", "--all", "--plain",
        "--no-legend", "--full", "--type=service", "-o", "json", "list-units", "--", prefix + "*.service"],
      { ...options(signal), maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    },
    async units(names, signal) {
      if (!names.length || names.length > buildPageSize || !names.every(name => buildUnit.test(name)))
        throw new Error("Invalid unit page");
      const { stdout } = await exec("/usr/bin/systemctl", ["--user", "--no-pager", "--all", "--timestamp=unix", "show",
        "--property=Id,ActiveState,SubState,InvocationID,ExecMainCode,ExecMainStatus,Result,ExecMainExitTimestamp,ExecMainStartTimestampMonotonic,ExecMainExitTimestampMonotonic",
        "--", ...names], options(signal));
      return stdout;
    },
    async buildJournal(signal) {
      const { stdout } = await exec("/usr/bin/journalctl", ["--user", "--no-pager", "--since=-15min", "-n", "128",
        "-o", "json", "--output-fields=MESSAGE,_SYSTEMD_INVOCATION_ID,_SYSTEMD_USER_UNIT",
        "SYSLOG_IDENTIFIER=" + buildLogTag, "_UID=" + process.getuid()], options(signal));
      return stdout;
    },
  };
}
