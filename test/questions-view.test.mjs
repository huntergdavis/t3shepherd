import assert from "node:assert/strict";
import { test } from "node:test";

class Element {
  children = [];

  constructor(tag, text = "") {
    this.tag = tag;
    this.textContent = text;
  }

  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }

  remove() {
    this.parent.children = this.parent.children.filter((child) => child !== this);
  }

  setAttribute() {}

  *descendants() {
    yield this;
    for (const child of this.children) yield* child.descendants();
  }
}

let viewNumber = 0;
async function mountQuestions(t) {
  const content = new Element("section");
  const elements = new Map([
    ["#content", content], ["#workspace", new Element("section")],
    ["nav", new Element("nav")], ["#notice", new Element("p")],
  ]);
  const events = new Map();
  const href = {
    origin: "http://desk.test",
    href: "http://desk.test/desk/#questions/project",
    hash: "#questions/project",
  };
  Object.assign(globalThis, {
    document: { querySelector: (s) => elements.get(s), createElement: (tag) => new Element(tag) },
    location: href,
    window: { addEventListener: (event, listener) => events.set(event, listener) },
  });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
    delete globalThis.window;
  });

  const text = (element = content) =>
    Array.from(element.descendants(), (node) => node.textContent).join(" ");
  await import("../public/app.js?fixture=" + ++viewNumber);
  return { content, refresh: events.get("hashchange"), text };
}

test("Questions shows a non-owner approval and distinguishes disabled Issues from empty", async (t) => {
  const createdAt = "2026-11-18T00:00:00Z";
  const approval = { id: "request", kind: "permission", status: "pending", createdAt };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: approval };
  let includeApproval = true;
  let failProjection = true;
  let notifyProjection;
  let pendingProjection;
  t.mock.method(globalThis, "fetch", async (route) => {
    if (route === "/desk/api/bootstrap") {
      return Response.json({
        paired: true,
        env: { orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles: [] },
        shell: {
          projects: [{ id: "project", title: "Project" }],
          threads: includeApproval ? [thread] : [],
        },
      });
    }
    assert.equal(route, "/api/orchestration/threads/worker");
    notifyProjection?.();
    await pendingProjection;
    if (failProjection) throw new Error("projection offline");
    return Response.json({ projection: { thread, runtimeRequests: [approval], turnItems: [] } });
  });
  const { content, refresh, text } = await mountQuestions(t);
  const started = new Promise((resolve) => { notifyProjection = resolve; });
  let finishProjection;
  pendingProjection = new Promise((resolve) => { finishProjection = resolve; });
  const render = refresh();
  await started;
  assert.match(text(), /Native T3 requests Loading/);
  assert.doesNotMatch(text(), /caught up/i);
  finishProjection();
  await render;
  assert.match(text(), /Native T3 requests Unavailable in part/);
  assert.match(text(), /GitHub decisions Unavailable/);
  assert.match(text(), /Reported needs Unavailable/);
  const approvalCard = [...content.descendants()].find((node) => node.tag === "article");
  assert.match(text(approvalCard), /Native approval/);
  assert.match(text(approvalCard), /Request not verified/);
  const retry = Array.from(content.descendants()).find((node) => node.textContent === "Retry Native T3 requests");
  failProjection = false;
  await retry.onclick();
  assert.match(text(), /Native T3 requests 1 unresolved/);
  assert.doesNotMatch(text(), /Request not verified/);
  const approvalLink = Array.from(content.descendants()).find((node) => node.textContent === "Review approval in T3");
  assert.equal(approvalLink.href, "#workspace/worker");

  includeApproval = false;
  await refresh();
  assert.match(text(), /Native T3 requests Confirmed empty/);
  assert.match(text(), /GitHub decisions Unavailable/);
  assert.doesNotMatch(text(), /caught up/i);
});

const createdAt = "2026-11-18T00:00:00Z";
function decisionIssue(number, title, body = "") {
  return {
    projectId: "project",
    tracker: "github",
    host: "github.com",
    scope: "owner/repo",
    key: String(number),
    displayKey: "#" + number,
    title: "[Owner decision] " + title,
    url: "https://github.com/owner/repo/issues/" + number,
    state: { category: "open" },
    author: { login: "tracker-author" },
    createdAt,
    body,
    states: [{ category: "closed", closeReason: "completed", name: "closed" }],
    comments: [],
    viewerPermissions: { comment: true, setState: true },
  };
}

async function mountDecisionIssues(
  t,
  issues,
  { failedDetail, listErrors = [], getDetail = (issue) => issue } = {},
) {
  const httpReads = [];
  t.mock.method(globalThis, "fetch", async (route) => {
    httpReads.push(route);
    if (route === "/desk/api/bootstrap") return Response.json({
      paired: true,
      env: { orchestrationProtocolVersion: 2, capabilities: { issues: true } },
      desk: { roles: [{ project: "project", role: "Coordinator", thread: "bound" }] },
      shell: { projects: [{ id: "project", title: "Project" }], threads: [] },
    });
    if (route === "/api/auth/websocket-ticket/rpc")
      return Response.json({ ticket: "fixture" });
    assert.equal(route, "/desk/api/decision/read");
    return Response.json({ answer: null });
  });

  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor() {
      queueMicrotask(() => this.onopen());
    }
    close() {}
    async send(message) {
      const { tag, payload } = JSON.parse(message);
      assert.equal(payload.projectId, "project");
      let exit;
      if (tag === "issues.list") {
        exit = { _tag: "Success", value: {
          entries: issues,
          trackers: [{ tracker: "github", configured: true }],
          errors: listErrors,
          nextCursors: {},
        } };
      } else {
        assert.equal(tag, "issues.detail");
        const issue = issues.find(({ key }) => key === payload.key);
        assert.ok(issue);
        const detail = issue.key === failedDetail ? null : await getDetail(issue);
        exit = detail ? { _tag: "Success", value: detail } : { _tag: "Failure" };
      }
      this.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit }) });
    }
  };
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const view = await mountQuestions(t);
  await view.refresh();
  return {
    ...view,
    httpReads,
    card: (title) => [...view.content.descendants()].find((node) =>
      node.tag === "article" && node.children.some((child) => child.tag === "h2" && child.textContent === title),
    ),
  };
}

const findControl = (card, label) =>
  [...card.descendants()].find((node) => node.tag === "button" && node.textContent === label);

test("the sole marked filing is actionable with zero native requests and zero other decision issues", async (t) => {
  // Under #21, zero decision issues means zero besides the filing itself.
  const filing = decisionIssue(1, "Owner input", "Please decide.\n<!-- t3shepherd-owner-need -->");
  const view = await mountDecisionIssues(t, [filing]);
  const card = view.card("Owner input");
  assert.ok(card);
  assert.match(view.text(), /Native T3 requests Confirmed empty/);
  assert.match(view.text(), /Reported needs 1 unresolved/);
  assert.match(view.text(card), /Filed on GitHub by tracker-author/);
  assert.doesNotMatch(view.text(card), /Coordinator filing by/);
  assert.doesNotMatch(view.text(), /caught up/i);
  const review = findControl(card, "Review decision");
  assert.ok(review && !review.hidden);
  await review.onclick();
  assert.ok(findControl(card, "Submit answer"));
  assert.ok(view.httpReads.includes("/desk/api/decision/read"));
});

test("a filing's own unavailable details retain its GitHub link and prevent caught up", async (t) => {
  const filing = decisionIssue(1, "Known filing", "<!-- t3shepherd-owner-need -->");
  const view = await mountDecisionIssues(t, [filing], { failedDetail: filing.key });
  const card = view.card("Known filing");
  assert.ok(card);
  assert.ok([...card.descendants()].some((node) => node.href === filing.url));
  assert.match(view.text(), /Reported needs Unavailable/);
  assert.doesNotMatch(view.text(), /Filed on GitHub by|caught up/i);
});

test("a linked target's unavailable details leave the filing's own decision action usable", async (t) => {
  const target = decisionIssue(2, "Linked target");
  const filing = decisionIssue(1, "Actionable filing",
    '<!-- t3shepherd-owner-need {"source":"github","host":"github.com","repository":"owner/repo","number":2} -->');
  const view = await mountDecisionIssues(t, [filing, target], { failedDetail: target.key });
  const card = view.card("Actionable filing");
  assert.ok(card);
  assert.match(view.text(), /Reported needs Unavailable in part/);
  assert.match(view.text(card), /Filed on GitHub by tracker-author/);
  assert.doesNotMatch(view.text(view.card("Linked target")), /Filed on GitHub by/);
  const review = findControl(card, "Review decision");
  assert.ok(review && !review.hidden);
  await review.onclick();
  assert.ok(findControl(card, "Submit answer"));
});

test("an older Reported needs success arriving after a newer GitHub decisions failure cannot hide the filing action", { timeout: 5000 }, async (t) => {
  const target = decisionIssue(2, "Linked target");
  const filing = decisionIssue(1, "Actionable filing",
    '<!-- t3shepherd-owner-need {"source":"github","host":"github.com","repository":"owner/repo","number":2} -->');
  const olderRequested = Promise.withResolvers();
  const olderResponse = Promise.withResolvers();
  const newerRequested = Promise.withResolvers();
  let phase = "initial";
  const view = await mountDecisionIssues(t, [filing, target], {
    listErrors: [{ message: "Partial tracker results" }],
    getDetail(issue) {
      if (issue.key !== target.key) return issue;
      if (phase === "older") {
        olderRequested.resolve();
        return olderResponse.promise;
      }
      if (phase === "newer") newerRequested.resolve();
      return null;
    },
  });

  phase = "older";
  const olderRetry = findControl(view.content, "Retry Reported needs").onclick();
  await olderRequested.promise;
  phase = "newer";
  const newerRetry = findControl(view.content, "Retry GitHub decisions").onclick();
  await newerRequested.promise;
  await newerRetry;
  assert.ok(view.card("Actionable filing"));

  olderResponse.resolve(target);
  await olderRetry;
  assert.match(view.text(), /Reported needs Unavailable in part/);
  assert.doesNotMatch(view.text(view.card("Linked target")), /Filed on GitHub by/);
  const card = view.card("Actionable filing");
  assert.ok(card);
  const review = findControl(card, "Review decision");
  assert.ok(review && !review.hidden);
  await review.onclick();
  assert.ok(findControl(card, "Submit answer"));
});
