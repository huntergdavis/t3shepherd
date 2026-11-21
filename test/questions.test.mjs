import assert from "node:assert/strict";
import { test } from "node:test";
import {
  caughtUp, coordinatorQuestions, decisionQuestions, loadingQuestions, questionRows,
} from "../public/project.js";
import {
  DESK_FETCH_ABORT_MS, nativeQuestions, NATIVE_QUESTIONS_DEADLINE_MS, questionSource,
} from "../public/t3.js";

test("the native Questions backstop follows the desk fetch abort", () => {
  assert.ok(
    NATIVE_QUESTIONS_DEADLINE_MS > DESK_FETCH_ABORT_MS,
    "The native Questions backstop no longer follows the fetch abort.",
  );
});

const project = { id: "p", title: "Pilot" };
const createdAt = "2026-11-18T00:00:00Z";
function issue(number, projectId = "p") {
  return {
    projectId,
    tracker: "github",
    host: "github.com",
    scope: "owner/repo",
    key: String(number),
    displayKey: "#" + number,
    title: "[Owner decision] Same title",
    url: "https://github.com/owner/repo/issues/" + number,
    state: { category: "open" },
    author: { login: "filing-account" },
    createdAt,
  };
}
const marker = (reference) =>
  "<!-- t3shepherd-owner-need" + (reference ? " " + JSON.stringify(reference) : "") + " -->";
const thread = { id: "thread", projectId: "p", title: "Thread" };
const request = { thread, id: "request", approval: true, createdAt };
const nativeRef = { source: "native", projectId: "p", threadId: thread.id, requestId: request.id };

test("caught up requires three confirmed empty sources", () => {
  const empty = questionSource();
  assert.equal(caughtUp([empty, empty, empty]), true);
  for (const source of [loadingQuestions(), questionSource([], ["offline"]), questionSource([issue(1)])]) {
    assert.equal(caughtUp([empty, source, empty]), false);
  }
});

test("failed issue pages retain previously verified rows and scope reads", async () => {
  let calls = 0;
  const decisions = await decisionQuestions([project], true, async (tag, payload) => {
    assert.equal(tag, "issues.list");
    assert.equal(payload.projectId, project.id);
    if (calls++) throw new Error("second page offline");
    return {
      entries: [issue(1), issue(2, "other")],
      trackers: [{ tracker: "github", configured: true }],
      errors: [],
      nextCursors: { p: "2" },
    };
  });
  assert.deepEqual(decisions.entries, [issue(1)]);
  assert.equal(decisions.status, "unavailable");
  assert.match(decisions.errors[0], /second page offline/);
  const reports = await coordinatorQuestions(decisions, async () => ({ ...issue(1), body: marker() }));
  assert.equal(reports.status, "unavailable");
  assert.equal(reports.entries.length, 1);
});

test("shared repository decisions deduplicate globally without losing scoped results or unknown identities", async () => {
  const other = { id: "other", title: "Other" };
  const decisions = await decisionQuestions([project, other], true, async (_tag, payload) => {
    const shared = issue(1, payload.projectId);
    const unknown = { ...issue(2, payload.projectId), url: undefined };
    return { entries: [shared, unknown], trackers: [{ tracker: "github", configured: true }],
      errors: payload.projectId === "other" ? [{ message: "partial" }] : [], nextCursors: {} };
  });
  assert.equal(decisions.entries.length, 3);
  assert.deepEqual(decisions.projectResults.map((result) => result.entries.length), [2, 2]);
  assert.equal(decisions.status, "unavailable");
  assert.match(decisions.errors[0], /partial/);
});

test("a scoped GitHub tracker confirms empty, while an unconfigured tracker cannot", async () => {
  for (const configured of [true, false]) {
    const decisions = await decisionQuestions([project], true, async () => ({
      entries: [], errors: [], trackers: [{ tracker: "github", configured }], nextCursors: {},
    }));
    assert.equal(decisions.status, configured ? "empty" : "unavailable");
    assert.equal((await coordinatorQuestions(decisions)).status, decisions.status);
  }
});

test("a project with no GitHub tracker remains unavailable in both issue-backed sources", async () => {
  const decisions = await decisionQuestions([project], true, async () => ({
    entries: [], trackers: [], errors: [], nextCursors: {},
  }));
  assert.equal(decisions.status, "unavailable");
  assert.match(decisions.errors[0], /T3 reported no GitHub issue tracker/);
  const reports = await coordinatorQuestions(decisions);
  assert.equal(reports.status, "unavailable");
  assert.deepEqual(reports.errors, decisions.errors);
});

test("native source returns approvals and inputs and preserves partial results", async () => {
  const pending = { id: "request", kind: "command", status: "pending", createdAt };
  const threads = [
    { ...thread, pendingRuntimeRequest: pending },
    { ...thread, id: "offline", pendingRuntimeRequest: pending },
    { ...thread, id: "other", projectId: "other", pendingRuntimeRequest: pending },
  ];
  const queue = await nativeQuestions(threads, "p", async (tag, { threadId }) => {
    assert.equal(tag, "orchestration.getThreadProjection");
    assert.notEqual(threadId, "other");
    if (threadId === "offline") throw new Error("offline");
    return {
      thread, turnItems: [],
      runtimeRequests: [
        pending,
        { ...pending, id: "input", kind: "user_input", responseCapability: { type: "live" } },
        { ...pending, id: "closed", status: "resolved" },
      ],
    };
  });
  assert.equal(queue.status, "unavailable");
  assert.deepEqual(queue.verifiedThreads, [thread.id]);
  assert.deepEqual(queue.entries.map(({ id, approval, unverified }) => [id, approval, unverified]), [
    ["input", undefined, undefined], ["request", true, undefined], ["request", true, true],
  ]);
});

test("only verified references deduplicate within the same project", async () => {
  const issues = [issue(1), issue(2), issue(3), issue(4), issue(5), issue(6)];
  const bodies = [
    marker(nativeRef),
    "",
    marker({ source: "github", host: "GITHUB.COM", repository: "Owner/Repo", number: 2 }),
    marker({ ...nativeRef, projectId: "other" }),
    marker({ source: "github", host: "wrong.example", repository: "owner/repo", number: 2 }),
    marker(),
  ];
  const reports = await coordinatorQuestions(questionSource(issues), async (_tag, { key }) => ({
    ...issues[Number(key) - 1], body: bodies[Number(key) - 1],
  }));
  const rows = questionRows([request], issues, reports.entries, reports.verifiedIssueDetails);
  assert.deepEqual(rows.map(({ entry }) => entry.id ?? entry.key), ["request", "2", "4", "5", "6"]);
  assert.deepEqual(rows[0].reports.map(({ actor, projectId, filedAt, url }) => [actor, projectId, filedAt, url]), [
    ["filing-account", "p", createdAt, issues[0].url],
  ]);
  assert.equal(rows[1].reports[0].label, "#3");
  const unresolved = questionRows([{ ...request, unverified: true }], issues, reports.entries, reports.verifiedIssueDetails);
  assert.ok(unresolved.some(({ entry }) => entry.key === "1"));
});

test("wrong-source tracker details cannot supply attribution", async () => {
  const reports = await coordinatorQuestions(questionSource([issue(1)]), async () => ({
    ...issue(1, "other"), body: marker(nativeRef),
  }));
  assert.equal(reports.status, "unavailable");
  assert.deepEqual(reports.entries, []);
});

test("disabled Issues stays unavailable and cannot produce a caught-up queue", async () => {
  const decisions = await decisionQuestions([project], false, async () => {
    assert.fail("Issues capability is disabled");
  });
  const reports = await coordinatorQuestions(decisions);
  assert.equal(decisions.status, "unavailable");
  assert.equal(reports.status, "unavailable");
  assert.equal(caughtUp([questionSource(), decisions, reports]), false);
});


test("project issue totals follow pages, deduplicate, and reject incomplete or foreign data", async () => {
  const { projectIssueTotal } = await import("../public/project.js");
  const item = (url, projectId = "p") => ({ url, projectId });
  const page = (entries, extra = {}) => ({ entries, errors: [], trackers: [{ configured: true }], ...extra });
  let call = 0;
  assert.equal(await projectIssueTotal("p", "open", async () => ++call === 1
    ? page([item("one")], { nextCursors: { github: "next" } }) : page([item("one"), item("two")])), 2);
  await assert.rejects(projectIssueTotal("p", "open", async () => page([], { errors: [{ message: "offline" }] })));
  await assert.rejects(projectIssueTotal("p", "open", async () => page([item("foreign", "other")])));
  await assert.rejects(projectIssueTotal("p", "open", async () => page([], { nextCursors: { github: "same" } })));
});


test("global owner issue count marks an absent GitHub tracker as unavailable", async () => {
  const { ownerIssues } = await import("../public/project.js");
  const result = await ownerIssues(async () => ({ entries: [], errors: [], trackers: [], nextCursors: {} }));
  assert.match(result.errors.join(" "), /GitHub issue tracker coverage unavailable/);
});
