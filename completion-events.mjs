import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { approvalKinds, validApprovalRequestId } from "./public/native-approval.js";

const exec = promisify(execFile);
export const stuckApprovalMs = 180_000;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const prefixPattern = /^[A-Za-z0-9_-]{1,40}-$/;
const sha = /^[a-f0-9]{40}$/;
const invocation = /^(?!0{32})[a-f0-9]{32}$/;
const conclusions = new Set(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure"]);
const pageSize = 20;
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
    "Exit code/status " + event.code + "/" + event.status + " (" + event.result + ")",
    "User journal: journalctl --user _SYSTEMD_INVOCATION_ID=" + event.invocation,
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

export async function githubEvents({ project, repo }, { request, previousHead, setHead, offer, needsCi, takeCi, signal }) {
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
  return unavailable;
}

export function finishedBuilds(output, { project, prefix }) {
  const checked = [];
  for (const block of output.trim().split(/\n\n+/)) {
    const fields = Object.fromEntries(block.split("\n").filter(line => line.includes("=")).map(line => {
      const index = line.indexOf("=");
      return [line.slice(0, index), line.slice(index + 1)];
    }));
    const { Id, ActiveState, SubState, InvocationID, ExecMainCode, ExecMainStatus, Result } = fields;
    const start = Number(fields.ExecMainStartTimestampMonotonic), exit = Number(fields.ExecMainExitTimestampMonotonic);
    if (!Id?.startsWith(prefix) || !/^[A-Za-z0-9_@.-]{1,180}\.service$/.test(Id) ||
        !["inactive:dead", "failed:failed", "active:exited"].includes(ActiveState + ":" + SubState) ||
        !invocation.test(InvocationID ?? "") || !/^[123]$/.test(ExecMainCode ?? "") ||
        !/^\d{1,3}$/.test(ExecMainStatus ?? "") || !/^[a-z-]{1,32}$/.test(Result ?? "") ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(exit) || start <= 0 || exit < start) continue;
    checked.push({ kind: "build", project, unit: Id, invocation: InvocationID,
      code: ExecMainCode, status: ExecMainStatus, result: Result,
      key: noticeKey("build", Id, InvocationID) });
    if (checked.length >= pageSize) break;
  }
  return checked;
}

const options = signal => ({ encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 192 * 1024,
  signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", SYSTEMD_PAGER: "cat", LC_ALL: "C" } });

export function localEventReaders() {
  return {
    async github(endpoint, signal) {
      const { stdout } = await exec("/usr/bin/gh", ["api", "--hostname", "github.com", "--method", "GET", endpoint], options(signal));
      return JSON.parse(stdout);
    },
    async units(prefix, signal) {
      const { stdout } = await exec("/usr/bin/systemctl", ["--user", "--no-pager", "--all", "show",
        "--property=Id,ActiveState,SubState,InvocationID,ExecMainCode,ExecMainStatus,Result,ExecMainStartTimestampMonotonic,ExecMainExitTimestampMonotonic",
        "--", prefix + "*.service"], options(signal));
      return stdout;
    },
  };
}
