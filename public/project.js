// GitHub operations use the paired browser's T3 permissions and the project's configured tracker.
import { questionSource, rpc } from "./t3.js";

const prefix = "[Owner decision] ";
// Scoped tracker identities are only used when a URL is unavailable.
export const issueIdentity = (entry) => typeof entry.url === "string" && entry.url
  ? JSON.stringify(["url", entry.url])
  : entry.key != null && entry.key !== "" ? JSON.stringify(["tracker", entry.projectId, entry.tracker, entry.host, entry.scope, entry.key]) : entry;
// A GitHub issue may be returned once per checkout of the same repository.
// Entries without a usable URL have no safe shared identity.
export function uniqueIssueEntries(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    if (typeof entry.url !== "string" || !entry.url) return true;
    if (seen.has(entry.url)) return false;
    seen.add(entry.url);
    return true;
  });
}
export async function ownerIssues(get = rpc) {
  const entries = [],
    errors = [],
    seen = new Set(),
    seenUrls = new Set();
  let cursors;
  do {
    let page;
    try {
      page = await get("issues.list", {
        state: "open",
        limit: 100,
        ...(cursors ? { cursors } : {}),
      });
    } catch (error) {
      errors.push(error?.message || "GitHub issue listing failed.");
      break;
    }
    for (const issue of page.entries) {
      if (issue.tracker !== "github" || !issue.title.startsWith(prefix)) continue;
      // The same issue may occur on multiple cursor pages. Preserve entries
      // without a usable URL rather than merging unrelated unknown identities.
      const identity = issueIdentity(issue);
      if (identity !== issue) {
        const association = JSON.stringify([issue.projectId, identity]);
        if (seenUrls.has(association)) continue;
        seenUrls.add(association);
      }
      entries.push(issue);
    }
    if (!page.trackers?.some((tracker) => tracker.tracker === "github" && tracker.configured))
      errors.push("GitHub issue tracker coverage unavailable.");
    errors.push(
      ...page.errors.map((e) => e.message),
      ...page.trackers
        .filter((t) => !t.configured)
        .map((t) => t.detail || "Issue tracker unavailable."),
    );
    cursors = page.nextCursors;
    const key = JSON.stringify(cursors);
    if (cursors && Object.keys(cursors).length && seen.has(key)) {
      errors.push("Issue tracker pagination did not advance.");
      break;
    }
    seen.add(key);
  } while (cursors && Object.keys(cursors).length);
  return { entries, errors };
}
// Query each project independently so one failed tracker cannot hide healthy rows
// or prevent another project's empty queue from being confirmed.
export async function decisionQuestions(projects, supportsIssues, get = rpc) {
  if (!supportsIssues)
    return questionSource([], ["This T3 environment does not expose Issues."]);
  const results = await Promise.all(projects.map(async (project) => {
    const entries = new Map();
    const errors = new Set();
    const seen = new Set();
    let cursors;
    try {
      do {
        const page = await get("issues.list", {
          projectId: project.id, state: "open", limit: 100,
          ...(cursors ? { cursors } : {}),
        });
        for (const entry of page.entries) {
          if (entry.projectId === project.id && entry.tracker === "github" &&
              entry.state.category === "open" && entry.title.startsWith(prefix)) {
            const identity = issueIdentity(entry);
            entries.set(identity === entry ? Symbol() : identity, entry);
          }
        }
        for (const error of page.errors)
          errors.add(project.title + ": " + error.message);
        const github = page.trackers.filter((tracker) => tracker.tracker === "github");
        if (!github.length && !page.errors.length)
          errors.add(project.title + ": T3 reported no GitHub issue tracker for this project.");
        for (const tracker of github.filter((t) => !t.configured))
          errors.add(project.title + ": " + (tracker.detail || "GitHub tracker unavailable."));
        cursors = page.nextCursors;
        const key = JSON.stringify(Object.entries(cursors || {}).sort());
        if (cursors && Object.keys(cursors).length && seen.has(key))
          throw new Error("Issue tracker pagination did not advance.");
        seen.add(key);
      } while (cursors && Object.keys(cursors).length);
    } catch (error) {
      errors.add(project.title + ": " + error.message);
    }
    return { project: project.id, entries: [...entries.values()], errors: [...errors] };
  }));
  return { ...questionSource(
    uniqueIssueEntries(results.flatMap(({ entries }) => entries)),
    results.flatMap(({ errors }) => errors),
  ), projectResults: results };
}

// The fallback is read-only. GitHub owns filing permissions, author, and time.
export async function coordinatorQuestions(decisions, get = rpc) {
  const results = await Promise.all(decisions.entries.map(async (issue) => {
    try {
      const detail = await get("issues.detail", ref(issue));
      if (!sameIssue(issue, detail))
        throw new Error("GitHub returned a different issue or project.");
      if (detail.state.category !== "open" || !detail.title.startsWith(prefix))
        return { stale: issue };
      const key = issueReference(issue);
      if (key && key !== issueReference(detail))
        throw new Error("GitHub returned a different issue reference.");
      return { verifiedIssueDetail: key, report: decisionIssueReport(issue, detail) };
    } catch (error) {
      return { error: issue.displayKey + ": " + error.message };
    }
  }));
  return {
    ...questionSource(
      results.flatMap(({ report }) => report ? [report] : []),
      [...decisions.errors, ...results.flatMap(({ error }) => error ? [error] : [])],
    ),
    stale: results.flatMap(({ stale }) => stale ? [stale] : []),
    verifiedIssueDetails: new Set(
      results.flatMap(({ verifiedIssueDetail }) => verifiedIssueDetail ? [verifiedIssueDetail] : []),
    ),
  };
}

export function ref(issue) {
  return {
    projectId: issue.projectId,
    tracker: issue.tracker,
    host: issue.host,
    scope: issue.scope,
    key: issue.key,
  };
}
export async function issueDecision(issue, get = rpc) {
  const detail = await get("issues.detail", ref(issue));
  if (!sameIssue(issue, detail) || !detail.title.startsWith(prefix) || detail.state.category !== "open")
    throw new Error("This decision has changed. Refresh Questions.");
  // Dedicated decision issues use the first paragraph for context and optional Markdown task-list choices.
  const choices = detail.body
    .split("\n")
    .filter((s) => /^- \[ \] .+/.test(s))
    .map((s) => s.slice(6).trim());
  return {
    detail,
    field: {
      id: "answer",
      question: detail.title.slice(prefix.length),
      options: choices.map((label) => ({ label })),
      allowCustomAnswer: true,
    },
  };
}
export function decisionMessage(text, issue) {
  return (
    "Owner decision for " + issue.displayKey + " (" + issue.url + ")\n\n" + text
  );
}
export async function projectWork(id, issuesAvailable = true, get = rpc, publish = () => {}, backlogRepository) {
  const requests = [
    ...(issuesAvailable ? [["Issues", "issues.list"]] : []),
    ["Pull requests", "pullRequests.list"],
  ];
  return Promise.all(
    requests.map(async ([title, tag]) => {
      const issueList = tag === "issues.list";
      let group;
      try {
        const page = await get(tag, {
          projectId: id,
          state: "open",
          limit: 25,
        });
        const missingTrackers = issueList && (!page.trackers?.length ||
          (backlogRepository && !hasBacklogCoverage(page, id, backlogRepository)))
          ? ["Issue tracker coverage unavailable."]
          : tag === "pullRequests.list" && !page.providers?.length
          ? ["Pull request provider coverage unavailable."] : [];
        const unavailable = (page.trackers || page.providers || [])
          .filter((p) => !p.configured)
          .map((p) => p.detail || "Account unavailable.");
        const scoped = page.entries.filter(entry => entry.projectId === id);
        const entries = issueList && backlogRepository ? scoped.filter(entry => matchesBacklog(entry, backlogRepository)) : scoped;
        const wrongTracker = entries.length !== scoped.length ? ["T3 reported issues from a different repository. Open GitHub Issues to view this project's tracker."] : [];
        group = {
          title,
          entries,
          errors: [...missingTrackers, ...unavailable, ...wrongTracker, ...(page.errors || []).map((e) => e.message)],
        };
      } catch (e) {
        group = { title, entries: [], errors: [e.message] };
      }
      publish(group);
      return group;
    }),
  );
}

function hasBacklogCoverage(page, projectId, repository) {
  const github = (page.trackers || []).filter(tracker => tracker.tracker === "github");
  if (!github.some(tracker => tracker.configured && tracker.host?.toLowerCase() === "github.com")) return false;
  const expected = repository.toLowerCase();
  return page.scopes?.some(scope =>
    scope.projectId === projectId && scope.tracker === "github" &&
    scope.scope?.toLowerCase() === expected &&
    (scope.host ? scope.host.toLowerCase() === "github.com" : github.length === 1)
  ) ?? false;
}

function matchesBacklog(entry, repository) {
  const prefix = ("https://github.com/" + repository + "/issues/").toLowerCase();
  const url = typeof entry.url === "string" ? entry.url.toLowerCase() : "";
  return url.startsWith(prefix) && /^[1-9]\d*$/.test(url.slice(prefix.length));
}

// Count each scoped issue once and reject partial, foreign or looping pages.
export async function projectIssueTotal(projectId, state, get = rpc, backlogRepository) {
  let cursors;
  const issues = new Set(), seen = new Set();
  do {
    const page = await get("issues.list", { projectId, state, limit: 100, ...(cursors ? { cursors } : {}) });
    if (page.errors?.length || !page.trackers?.length || page.trackers.some((tracker) => !tracker.configured) ||
      (backlogRepository && !hasBacklogCoverage(page, projectId, backlogRepository)))
      throw new Error("Issue totals unavailable");
    for (const entry of page.entries) {
      if (entry.projectId !== projectId || !entry.url || backlogRepository && !matchesBacklog(entry, backlogRepository))
        throw new Error("Unverified issue in totals");
      issues.add(entry.url);
    }
    cursors = page.nextCursors;
    const key = JSON.stringify(Object.entries(cursors || {}).sort());
    if (cursors && Object.keys(cursors).length && seen.has(key)) throw new Error("Issue pagination did not advance");
    seen.add(key);
  } while (cursors && Object.keys(cursors).length);
  return issues.size;
}

// The Coordinator fallback consumes read-only reports through this model.
export const loadingQuestions = (entries = []) => ({
  entries, errors: [], status: "loading",
});

export function caughtUp(sources) {
  return sources.every((source) => source.status === "empty");
}

function sameIssue(issue, detail) {
  return issue.key != null && issue.key !== "" && detail.key != null && detail.key !== "" &&
    issue.projectId === detail.projectId &&
    issue.tracker === detail.tracker &&
    issue.host?.toLowerCase() === detail.host?.toLowerCase() &&
    issue.scope?.toLowerCase() === detail.scope?.toLowerCase() &&
    issue.key === detail.key;
}

function issueReference(issue) {
  let url;
  try {
    url = new URL(issue.url);
  } catch {
    return null;
  }
  const match = url.pathname.match(/^\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/);
  if (
    issue.tracker !== "github" ||
    url.protocol !== "https:" ||
    url.username || url.password ||
    url.host.toLowerCase() !== issue.host?.toLowerCase() ||
    !match ||
    match[1].toLowerCase() !== issue.scope?.toLowerCase()
  ) return null;
  return githubKey(issue.projectId, url.host, match[1], match[2]);
}

const githubKey = (projectId, host, repository, number) =>
  JSON.stringify(["github", projectId, host.toLowerCase(), repository.toLowerCase(), String(number)]);
const nativeKey = (projectId, threadId, requestId) =>
  JSON.stringify(["native", projectId, threadId, requestId]);

function linkedReference(projectId, reference) {
  if (!reference || typeof reference !== "object") return null;
  if (
    reference.source === "native" &&
    reference.projectId === projectId &&
    typeof reference.threadId === "string" &&
    typeof reference.requestId === "string"
  ) return nativeKey(projectId, reference.threadId, reference.requestId);
  if (
    reference.source === "github" &&
    typeof reference.host === "string" &&
    typeof reference.repository === "string" &&
    Number.isSafeInteger(reference.number) &&
    reference.number > 0
  ) return githubKey(projectId, reference.host, reference.repository, reference.number);
  return null;
}

function decisionIssueReport(issue, detail) {
  const marker = detail.body.match(/^<!-- t3shepherd-owner-need(?: (.*))? -->$/m);
  if (!marker) return null;
  const key = issueReference(issue);
  if (
    !key ||
    key !== issueReference(detail) ||
    !detail.author?.login ||
    !Number.isFinite(Date.parse(detail.createdAt))
  ) {
    throw new Error("Reported need provenance unavailable.");
  }
  let reference = null;
  if (marker[1]) {
    try {
      reference = linkedReference(issue.projectId, JSON.parse(marker[1]));
    } catch {
      // The filing stays actionable as a decision issue.
    }
  }
  return {
    key,
    target: reference,
    actor: detail.author.login,
    projectId: issue.projectId,
    filedAt: detail.createdAt,
    url: issue.url,
    label: issue.displayKey,
  };
}

export function questionRows(native, issues, reports, verifiedIssueDetails) {
  const rows = new Map();
  for (const entry of native) {
    rows.set(nativeKey(entry.thread.projectId, entry.thread.id, entry.id), { entry, source: "native", reports: [] });
  }
  for (const [index, entry] of issues.entries()) {
    const key = issueReference(entry) ?? JSON.stringify(["issue", entry.projectId, entry.url,
      entry.host, entry.scope, entry.key != null && entry.key !== "" ? entry.key : index]);
    rows.set(key, { entry, source: "github", reports: [] });
  }
  const linkedFilings = new Set(reports.filter((report) => report.target).map((report) => report.key));
  for (const report of reports) {
    const filing = rows.get(report.key);
    if (!filing) continue;
    // Keep the filing actionable when its target is unavailable, or when
    // following a link would require interpreting another link.
    const target = !linkedFilings.has(report.target) && rows.get(report.target);
    const targetVerified = target?.source === "github"
      ? verifiedIssueDetails.has(report.target)
      : target && !target.entry.unverified;
    if (targetVerified) {
      target.reports.push(report);
      rows.delete(report.key);
    } else {
      filing.reports.push(report);
    }
  }
  return [...rows].map(([key, row]) => ({ key, ...row }));
}
