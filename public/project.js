// GitHub operations use the paired browser's T3 permissions and the project's configured tracker.
import { rpc } from "./t3.js";
const prefix = "[Owner decision] ";
export async function ownerIssues() {
  const entries = [],
    errors = [],
    seen = new Set();
  let cursors;
  do {
    const page = await rpc("issues.list", {
      state: "open",
      query: '"[Owner decision]" in:title',
      limit: 100,
      ...(cursors ? { cursors } : {}),
    });
    entries.push(
      ...page.entries.filter(
        (i) => i.tracker === "github" && i.title.startsWith(prefix),
      ),
    );
    errors.push(
      ...page.errors.map((e) => e.message),
      ...page.trackers
        .filter((t) => !t.configured)
        .map((t) => t.detail || "Issue tracker unavailable."),
    );
    cursors = page.nextCursors;
    const key = JSON.stringify(cursors);
    if (cursors && Object.keys(cursors).length && seen.has(key))
      throw new Error("Issue tracker pagination did not advance.");
    seen.add(key);
  } while (cursors && Object.keys(cursors).length);
  return { entries, errors };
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
export async function issueDecision(issue) {
  const detail = await rpc("issues.detail", ref(issue));
  if (!detail.title.startsWith(prefix) || detail.state.category !== "open")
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
      question: issue.title.slice(prefix.length),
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
export async function projectWork(id, issuesAvailable = true) {
  const requests = [
    ...(issuesAvailable ? [["Issues", "issues.list"]] : []),
    ["Pull requests", "pullRequests.list"],
  ];
  return Promise.all(
    requests.map(async ([title, tag]) => {
      try {
        const page = await rpc(tag, {
          projectId: id,
          state: "open",
          limit: 25,
        });
        const unavailable = (page.trackers || page.providers || [])
          .filter((p) => !p.configured)
          .map((p) => p.detail || "Account unavailable.");
        return {
          title,
          entries: page.entries,
          errors: [...unavailable, ...page.errors.map((e) => e.message)],
        };
      } catch (e) {
        return { title, entries: [], errors: [e.message] };
      }
    }),
  );
}
