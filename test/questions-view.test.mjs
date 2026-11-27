import { longApprovalId } from "./fixtures/long-approval-id.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { setImmediate as settle } from "node:timers/promises";
import { DESK_FETCH_ABORT_MS, NATIVE_QUESTIONS_DEADLINE_MS, rpc } from "../public/t3.js";
import t3Answer from "./fixtures/t3-runtime-answer.json" with { type: "json" };
import { workspaceThreadPath } from "../public/workspace.js";
const decisionFingerprint = (issue) => "sha256:" + createHash("sha256").update(JSON.stringify([issue.title, issue.body])).digest("hex");

class Element {
  children = [];
  listeners = new Map();
  dataset = {};
  hidden = false;
  disabled = false;
  value = "";
  defaultValue = "";

  constructor(tag, text = "") {
    this.tag = tag;
    this.textContent = text;
    if (tag === "iframe") {
      // The fixture sets the live pathname independently of the src attribute.
      const frameLocation = { pathname: "blank", search: "", hash: "", get href() { return this.pathname.startsWith("/") ? "http://desk.test" + this.pathname + this.search + this.hash : "about:blank"; } };
      const frameWindow = { document: {}, location: frameLocation, navigation: { addEventListener() {} }, stop() { this.stopped = true; } };
      Object.defineProperty(this, "contentWindow", { get: () => this.parent ? frameWindow : null });
      this.srcAssignments = [];
      Object.defineProperty(this, "src", {
        get: () => this.srcAssignments.at(-1),
        set: (value) => this.srcAssignments.push(value),
      });
    }
    if (tag === "textarea") {
      // Browser value normalizes line endings. defaultValue keeps its assigned text.
      let value = "";
      Object.defineProperty(this, "value", {
        get: () => value,
        set: (next) => { value = next.replace(/\r\n?/g, "\n"); },
      });
    }
    if (tag === "input") {
      let value = "";
      Object.defineProperty(this, "value", {
        get: () => value,
        set: (next) => { value = this.type === "text" ? next.replace(/[\r\n]/g, "") : next; },
      });
    }
  }

  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }

  get parentNode() { return this.parent?.children.includes(this) ? this.parent : null; }
  get nextSibling() { return this.parentNode?.children[this.parent.children.indexOf(this) + 1] ?? null; }

  insertBefore(child, anchor) {
    if (child.parentNode) {
      if (document.activeElement && child.contains(document.activeElement)) document.activeElement = null;
      child.remove();
    }
    child.parent = this;
    const index = anchor === null ? this.children.length : this.children.indexOf(anchor);
    assert.ok(index >= 0, "insertion anchor must belong to the container");
    this.children.splice(index, 0, child);
  }

  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }

  remove() {
    this.parent.children = this.parent.children.filter((child) => child !== this);
  }

  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name] ?? null; }
  removeAttribute(name) { delete this[name]; }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(callback);
  }
  emit(type) { for (const callback of this.listeners.get(type) || []) callback(); }

  matches(selector) {
    return selector.split(", ").some((kind) =>
      kind === "button:disabled" ? this.tag === "button" && this.disabled :
      kind === "[data-question-thread]" ? this.dataset.questionThread !== undefined :
      kind === "[data-native-response]" ? this.dataset.nativeResponse !== undefined :
      kind === "[data-decision-response]" ? this.dataset.decisionResponse !== undefined :
      kind === "[data-decision-verification]" ? this.dataset.decisionVerification !== undefined :
      kind === "[data-native-verification]" ? this.dataset.nativeVerification !== undefined :
      kind.startsWith("#") ? this.id === kind.slice(1) : this.tag === kind,
    );
  }

  contains(node) { return [...this.descendants()].includes(node); }
  querySelectorAll(selector) {
    return [...this.descendants()].slice(1).filter((node) => node.matches(selector));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  *descendants() {
    yield this;
    for (const child of this.children) yield* child.descendants();
  }
}

let viewNumber = 0;
test("RPC checks authority again when the websocket opens", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "fixture" }));
  const previousSocket = globalThis.WebSocket, previousLocation = globalThis.location;
  let socket, allowed = true;
  globalThis.location = { href: "http://desk.test/", protocol: "http:" };
  globalThis.WebSocket = class { constructor() { socket = this; this.sent = []; } send(frame) { this.sent.push(frame); } close() {} };
  t.after(() => { globalThis.WebSocket = previousSocket; globalThis.location = previousLocation; });
  const result = rpc("issues.comment", {}, () => { if (!allowed) throw new Error("stale"); });
  await settle();
  allowed = false;
  socket.onopen();
  await assert.rejects(result, /stale/);
  assert.deepEqual(socket.sent, []);
});
// The native socket fixture exposes the same projection data as the
// synthetic HTTP mocks below, with the production RPC result shape.
async function projectionExit({ payload }) {
  try {
    const response = await fetch("/api/orchestration/threads/" + encodeURIComponent(payload.threadId), {
      signal: AbortSignal.timeout(DESK_FETCH_ABORT_MS),
    });
    if (!response.ok) throw new Error("projection unavailable");
    const { projection } = await response.json();
    // Legacy fixtures specify a runtime request and omit its default T3 card.
    for (const request of projection.runtimeRequests || []) {
      if (request.kind !== "permission" || request.responseCapability?.type !== "live") continue;
      if (request.nodeId || projection.turnItems.some(item => item.type === "approval_request" && item.requestId === request.id)) continue;
      request.nodeId = request.id + "-node";
      projection.turnItems.push({
        id: request.id + "-card", type: "approval_request", requestId: request.id,
        threadId: projection.thread.id, nodeId: request.nodeId, requestKind: request.kind,
        status: "waiting", updatedAt: request.createdAt, prompt: "Fixture approval",
      });
    }
    return { _tag: "Success", value: projection };
  } catch (error) {
    return { _tag: "Failure", cause: [{ _tag: "Fail", error: {
      _tag: "OrchestrationV2GetThreadProjectionError", message: error.message,
    } }] };
  }
}

function installProjectionSocket(t) {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    async send(message) {
      const frame = JSON.parse(message);
      if (frame.tag === "orchestration.subscribeShell") return;
      const exit = frame.tag === "server.getConfig"
        ? { _tag: "Success", value: { environment: { environmentId: "fixture" } } }
        : await projectionExit(frame);
      this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: frame.id, exit }) });
    }
    close() {}
  };
  t.after(() => { globalThis.WebSocket = originalSocket; });
}

async function mountQuestions(t, hash = "#questions/project", strip = false, visibilityState = "visible") {
  const content = new Element("section");
  const workspace = new Element("section");
  const notice = new Element("p");
  const elements = new Map([
    ["#content", content], ["#workspace", workspace],
    ["nav", new Element("nav")], ["#notice", notice],
  ]);
  if (strip) {
    for (const id of ["desk-strip", "desk-host", "desk-providers", "desk-projects", "desk-play", "panels-popover"])
      elements.set("#" + id, new Element("section"));
    const hostMetrics = new Element("div");
    elements.set("#host-detail-metrics", hostMetrics);
    elements.get("#desk-host").append(hostMetrics);
    for (const key of ["host", "providers", "projects", "play", "panels"]) {
      elements.set("#" + key + "-toggle", new Element("button"));
      elements.set("#" + key + "-check", new Element("input"));
    }
  }
  const events = new Map();
  const href = {
    origin: "http://desk.test",
    href: "http://desk.test/desk/" + hash,
    hash,
  };
  Object.assign(globalThis, {
    document: { querySelector: (s) => elements.get(s), createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: (text) => new Element("text", text),
      visibilityState, addEventListener: (event, listener) => events.set(event, listener) },
    location: href,
    window: { addEventListener: (event, listener) => events.set(event, listener) },
  });
  const oldHistory = globalThis.history;
  if (strip) globalThis.history = { replaceState(_state, _title, hash) { href.hash = hash; } };
  t.after(() => {
    events.get("pagehide")?.();
    if (strip) globalThis.history = oldHistory;
    delete globalThis.document;
    delete globalThis.location;
    delete globalThis.window;
  });

  const text = (element = content) =>
    Array.from(element.descendants(), (node) => node.textContent).join(" ");
  await import("../public/app.js?fixture=" + ++viewNumber);
  return { content, workspace, notice, elements, nav: elements.get("nav"), refresh: events.get("hashchange"), text, href, events };
}

test("Questions shows a non-owner approval and distinguishes disabled Issues from empty", async (t) => {
  const createdAt = "2026-11-18T00:00:00Z";
  const approval = { id: "request", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: approval };
  let includeApproval = true;
  let failProjection = true;
  let notifyProjection;
  let pendingProjection;
  t.mock.method(globalThis, "fetch", async (route) => {
    if (route === "/desk/api/bootstrap") {
      return Response.json({
        paired: true,
        env: { environmentId: "fixture", orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles: [] },
        shell: {
          projects: [{ id: "project", title: "Project" }],
          threads: includeApproval ? [thread] : [],
        },
      });
    }
    if (route === "/api/auth/websocket-ticket/rpc") return Response.json({ ticket: "fixture" });
    assert.equal(route, "/api/orchestration/threads/worker");
    notifyProjection?.();
    await pendingProjection;
    if (failProjection) throw new Error("projection offline");
    return Response.json({ projection: { thread, runtimeRequests: [approval], turnItems: [] } });
  });
  installProjectionSocket(t);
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
    commentCount: 0,
    commentsCursor: null,
    writable: true,
    viewerPermissions: { comment: true, setState: true },
  };
}

async function mountDecisionIssues(
  t,
  issues,
  {
    failedDetail, listErrors = [], listFailure, getDetail = (issue) => issue,
    threads = [], getProjection, handleRpc, handleAnswerApi, holdBootstrap, holdTicket, otherOffline = false, route = "#questions/project",
  } = {},
) {
  const httpReads = [];
  t.mock.method(globalThis, "fetch", async (route, options) => {
    httpReads.push(route);
    if (route === "/desk/api/bootstrap") { if (holdBootstrap) await holdBootstrap(); return Response.json({
      paired: true,
      env: { environmentId: "fixture", orchestrationProtocolVersion: 2, capabilities: { issues: true } },
      desk: { roles: [{ project: "project", role: "Coordinator", thread: "bound" }] },
      shell: { projects: [{ id: "project", title: "Project" }, ...(otherOffline ? [{ id: "other", title: "Other" }] : [])], threads: [...threads, { id: "bound", projectId: "project", title: "Coordinator" }] },
    }); }
    if (getProjection && route === "/api/orchestration/threads/" + threads[0]?.id) {
      const projection = await getProjection();
      return projection instanceof Response ? projection : Response.json({ projection });
    }
    if (handleAnswerApi && route.startsWith("/desk/api/decision/"))
      return handleAnswerApi(route, JSON.parse(options.body));
    if (route === "/api/auth/websocket-ticket/rpc") {
      if (holdTicket) await holdTicket();
      return Response.json({ ticket: "fixture" });
    }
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
      const { tag, payload, id } = JSON.parse(message);
      let exit;
      if (tag === "orchestration.subscribeShell") return;
      if (tag === "server.getConfig") {
        exit = { _tag: "Success", value: { environment: { environmentId: "fixture" } } };
      } else if (tag === "orchestration.getThreadProjection") {
        exit = await projectionExit({ payload });
      } else if (tag === "issues.list") {
        assert.ok(payload.projectId === undefined || payload.projectId === "project" || (otherOffline && payload.projectId === "other"));
        exit = listFailure?.() ?? { _tag: "Success", value: {
          entries: payload.projectId === "other" ? [] : issues,
          trackers: [{ tracker: "github", configured: true }],
          errors: payload.projectId === "other" ? [{ message: "offline" }] : listErrors,
          nextCursors: {},
        } };
      } else if (tag === "issues.detail") {
        assert.equal(payload.projectId, "project");
        const issue = issues.find(({ key }) => key === payload.key);
        assert.ok(issue);
        const detail = issue.key === failedDetail ? null : await getDetail(issue);
        exit = detail ? { _tag: "Success", value: detail } : { _tag: "Failure" };
      } else {
        exit = await handleRpc(tag, payload);
      }
      this.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: id, exit }) });
    }
  };
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const view = await mountQuestions(t, route);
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

test("Questions shows the issue-list failure in both sources and Retry Reported needs reloads the list", async (t) => {
  let offline = true;
  let lists = 0;
  const view = await mountDecisionIssues(t, [], {
    listFailure() {
      lists++;
      if (offline) return {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: {
          _tag: "IssueOperationError",
          operation: "listProjects",
          detail: "Project tracker temporarily unavailable",
          cause: "Private diagnostic fixture",
        } }],
      };
    },
  });
  assert.match(view.text(), /GitHub decisions Unavailable.*Project tracker temporarily unavailable/);
  assert.match(view.text(), /Reported needs Unavailable.*Project tracker temporarily unavailable/);
  assert.doesNotMatch(view.text(), /Private diagnostic fixture|You're caught up/);

  const before = lists;
  offline = false;
  await findControl(view.content, "Retry Reported needs").onclick();
  assert.equal(lists, before + 1);
  assert.match(view.text(), /GitHub decisions Confirmed empty/);
  assert.match(view.text(), /Reported needs Confirmed empty/);
  assert.match(view.text(), /You're caught up/);
});

test("global Questions badge includes native requests and loaded GitHub decisions", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: request };
  const view = await mountDecisionIssues(t, [decisionIssue(1, "Decision")], {
    route: "#questions", threads: [thread],
    getProjection: () => ({ thread, runtimeRequests: [request], turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] }),
  });
  assert.match(badgeText(view), /Questions \(2\)/, view.text());
});

test("global Questions badge includes known GitHub decisions during partial native failure", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: request };
  let fail = false;
  const view = await mountDecisionIssues(t, [decisionIssue(1, "Decision")], {
    route: "#questions", threads: [thread],
    getProjection: () => { if (fail) throw new Error("projection offline"); return { thread, runtimeRequests: [request], turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] }; },
  });
  assert.match(badgeText(view), /Questions \(2\)/);
  fail = true;
  await findControl(view.content, "Refresh Questions").onclick();
  assert.match(badgeText(view), /Questions \(2\+\)/);
});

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

async function mountNativeAnswer(t, responseCapability, answerReply, holdTicket) {
  const { requestId, threadId } = t3Answer.request.payload;
  const request = {
    id: requestId, kind: "user_input", status: "pending", createdAt, responseCapability,
  };
  const thread = { id: threadId, projectId: "project", title: "Worker", pendingRuntimeRequest: request };
  const commands = [];
  const view = await mountDecisionIssues(t, [], {
    holdTicket,
    threads: [thread],
    getProjection: () => ({
      thread,
      runtimeRequests: [request],
      turnItems: [{
        type: "user_input_request",
        requestId: request.id,
        questions: [{ id: "question", question: "Proceed?" }],
      }],
    }),
    handleRpc(tag, payload) {
      commands.push({ tag, payload });
      return answerReply;
    },
  });
  const answer = [...view.content.descendants()].find((node) => node.tag === "input");
  if (answer) answer.value = "Yes";
  return { ...view, commands };
}

test("native answer is not sent if its ticket arrives after boundary invalidation", async (t) => {
  const held = Promise.withResolvers(), requested = Promise.withResolvers();
  let hold = false;
  const view = await mountNativeAnswer(t, { type: "message" }, { _tag: "Success", value: { sequence: 1 } }, () => {
    if (hold) { requested.resolve(); return held.promise; }
  });
  hold = true;
  const submission = findControl(view.content, "Submit answer").onclick();
  await requested.promise;
  hold = false;
  await view.refresh();
  held.resolve();
  await submission;
  assert.deepEqual(view.commands, []);
  assert.doesNotMatch(view.notice.textContent, /Answer submitted/);
});

test("a stale native answer receipt does not update the new view", async (t) => {
  const receipt = Promise.withResolvers();
  const view = await mountNativeAnswer(t, { type: "message" }, receipt.promise);
  const submission = findControl(view.content, "Submit answer").onclick();
  await settle();
  assert.equal(view.commands.length, 1);
  await view.refresh();
  receipt.resolve({ _tag: "Success", value: { sequence: 1 } });
  await submission;
  assert.doesNotMatch(view.notice.textContent, /Answer submitted/);
});

for (const responseCapability of [
  { type: "live", providerSessionId: "provider-session" },
  { type: "message" },
]) {
  test(`Questions sends a schema-valid ${responseCapability.type} answer and removes the confirmed row`, async (t) => {
    const response = Promise.withResolvers();
    const view = await mountNativeAnswer(t, responseCapability, response.promise);
    const submission = findControl(view.content, "Submit answer").onclick();
    assert.doesNotMatch(view.notice.textContent, /Answer submitted/);
    response.resolve(t3Answer.reply.exit);
    await submission;

    // The installed websocket RPC uses OrchestrationV2Command. The
    // provider effect generated by the server has a different schema.
    const [{ tag, payload }] = view.commands;
    assert.equal(view.commands.length, 1);
    assert.equal(tag, t3Answer.request.tag);
    assert.match(payload.commandId, /^[\da-f-]{36}$/i);
    assert.deepEqual(payload, {
      ...t3Answer.request.payload, commandId: payload.commandId,
    });
    assert.match(view.notice.textContent, /Answer submitted/);
    assert.match(view.text(), /Native T3 requests Confirmed empty/);
    assert.doesNotMatch(view.text(), /Proceed\?/);
  });
}

test("Questions shows the native dispatch rejection and keeps the answer row", async (t) => {
  const view = await mountNativeAnswer(t, { type: "live", providerSessionId: "provider-session" }, {
    _tag: "Failure",
    cause: [{
      _tag: "Fail",
      error: {
        _tag: "OrchestrationV2DispatchCommandError",
        message: "Provider session was not found.",
      },
    }],
  });
  const submit = findControl(view.content, "Submit answer");
  await submit.onclick();
  assert.match(decisionError(view.content), /Provider session was not found/);
  assert.doesNotMatch(view.notice.textContent, /Answer submitted/);
  assert.match(view.text(), /Proceed\?/);
  assert.equal(submit.disabled, false);
});

test("Questions keeps the answer row if T3 returns no dispatch sequence", async (t) => {
  const view = await mountNativeAnswer(t, { type: "live", providerSessionId: "provider-session" }, {
    _tag: "Success", value: {},
  });
  await findControl(view.content, "Submit answer").onclick();
  assert.match(decisionError(view.content), /missing or invalid dispatch sequence/);
  assert.doesNotMatch(view.notice.textContent, /Answer submitted/);
  assert.match(view.text(), /Proceed\?/);
});

async function mountDecisionAnswer(t, { failRelease, failComment, answerMismatch, holdClaim, holdStart, holdBootstrap, holdComment, holdDispatch, holdTicket, persistClaims, otherOffline, route, issueBody = "" } = {}) {
  const issue = { ...decisionIssue(1, "Decision answer"), viewer: "owner" };
  issue.body = issueBody;
  const issues = [issue];
  const writes = [];
  const claims = [];
  const claimContents = [];
  const listErrors = [];
  let saved, savedContent, claimVersion = 0, deliveryStarted = false, markerSeen = false, evidencePending = false;
  const view = await mountDecisionIssues(t, issues, {
    listErrors,
    otherOffline,
    holdBootstrap,
    holdTicket,
    route,
    async handleAnswerApi(route, payload) {
      if (route.endsWith("/read")) {
        return Response.json({ answer: answerMismatch && claims.length ? "Saved answer" : saved ?? null, content: answerMismatch && claims.length ? decisionFingerprint(issue) : savedContent ?? null, markerSeen: markerSeen || evidencePending });
      }
      if (route.endsWith("/claim")) {
        claims.push(payload.answer);
        claimContents.push(payload.content);
        if (holdClaim) await holdClaim;
        if (persistClaims) { saved = payload.answer; savedContent = payload.content; }
        if (answerMismatch && claims.length === 1) {
          issue.comments.push({
            author: { login: issue.viewer },
            body: "<!-- t3shepard-owner-answer -->\nSaved answer",
          });
          issue.commentCount = issue.comments.length;
          return Response.json(
            { error: "An answer has already been recorded. Refresh Questions to see it." },
            { status: 409 },
          );
        }
        const previousVersion = claimVersion++, priorStarted = deliveryStarted, priorPending = evidencePending;
        markerSeen ||= payload.markerObserved;
        evidencePending = true;
        return Response.json({ lease: "fixture-lease", priorStarted, priorPending, previousVersion, claimVersion, markerSeen });
      }
      if (route.endsWith("/observe")) { markerSeen = true; evidencePending = false; return Response.json({ observed: true }); }
      if (route.endsWith("/clear-uncertainty")) { evidencePending = false; return Response.json({ cleared: true }); }
      if (route.endsWith("/start")) { if (holdStart) await holdStart; deliveryStarted = true; return Response.json({ started: true }); }
      assert.equal(route, "/desk/api/decision/release");
      if (failRelease) throw new Error("Release connection lost");
      return Response.json({ released: true });
    },
    async handleRpc(tag, payload) {
      writes.push(tag);
      if (tag === "issues.comment" && !failComment) {
        issue.comments.push({ author: { login: issue.viewer }, body: payload.body });
        issue.commentCount = issue.comments.length;
      }
      if (holdComment && tag === "issues.comment") await holdComment;
      if (holdDispatch && tag === "orchestration.dispatchCommand") await holdDispatch;
      if (failComment && tag === "issues.comment")
        return { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "Comment rejected" } }] };
      return { _tag: "Success", value: { sequence: 42 } };
    },
  });
  await findControl(view.content, "Review decision").onclick();
  const textarea = [...view.content.descendants()].find((node) => node.tag === "textarea");
  textarea.value = "Current answer";
  return { ...view, claims, claimContents, writes, textarea, issues, issue, listErrors };
}

for (const [stage, ticketNumber, sent] of [["comment", 4, []], ["dispatch", 6, ["issues.comment"]], ["close", 8, ["issues.comment", "orchestration.dispatchCommand"]]]) {
  test(`GitHub decision ${stage} is not sent after a delayed ticket crosses boundary invalidation`, async (t) => {
    const held = Promise.withResolvers(), requested = Promise.withResolvers();
    let active = false, count = 0;
    const view = await mountDecisionAnswer(t, { holdTicket: () => {
      if (active && ++count === ticketNumber) { requested.resolve(); return held.promise; }
    } });
    active = true;
    const submission = findControl(view.content, "Submit answer").onclick();
    await requested.promise;
    active = false;
    await view.refresh();
    held.resolve();
    await submission;
    assert.deepEqual(view.writes, sent);
    assert.doesNotMatch(view.notice.textContent, /Decision recorded and sent/);
  });
}

test("an in-flight GitHub decision stops before writes when the environment must be revalidated", async (t) => {
  const held = Promise.withResolvers();
  const view = await mountDecisionAnswer(t, { holdClaim: held.promise });
  const submit = findControl(view.content, "Submit answer");
  const pending = submit.onclick();
  await settle();
  await view.refresh();
  held.resolve();
  await pending;
  assert.deepEqual(view.claims, ["Current answer"]);
  assert.deepEqual(view.writes, []);
  assert.equal(view.httpReads.includes("/desk/api/decision/release"), false);
});

test("a saved decision read held across verification leaves review retryable", async (t) => {
  const read = Promise.withResolvers(), bootstrap = Promise.withResolvers();
  let holdRead = false, holdBootstrap = false;
  const view = await mountDecisionIssues(t, [decisionIssue(1, "Saved decision")], {
    holdBootstrap: () => holdBootstrap ? bootstrap.promise : undefined,
    async handleAnswerApi() { if (holdRead) await read.promise; const issue = decisionIssue(1, "Saved decision"); return Response.json({ answer: "Saved", content: decisionFingerprint(issue) }); },
  });
  holdRead = true;
  const review = findControl(view.content, "Review decision");
  const opening = review.onclick();
  await settle();
  holdBootstrap = true;
  const refresh = view.refresh();
  await settle();
  read.resolve();
  await opening;
  assert.equal(findControl(view.content, "Finish handoff"), undefined);
  assert.ok(findControl(view.content, "Review decision"));
  holdRead = false;
  holdBootstrap = false;
  bootstrap.resolve();
  await refresh;
  await findControl(view.content, "Review decision").onclick();
  assert.ok(findControl(view.content, "Finish handoff"));
});

test("a claim receipt arriving during boundary verification does not alter the draft", async (t) => {
  const claim = Promise.withResolvers(), bootstrap = Promise.withResolvers();
  let hold = false;
  const view = await mountDecisionAnswer(t, { holdClaim: claim.promise, holdBootstrap: () => hold ? bootstrap.promise : undefined, persistClaims: true });
  const submit = findControl(view.content, "Submit answer");
  const pending = submit.onclick();
  await settle();
  hold = true;
  const refresh = view.refresh();
  await settle();
  claim.resolve();
  await pending;
  assert.equal(view.textarea.value, "Current answer");
  assert.notEqual(view.textarea.readOnly, true);
  assert.equal(submit.textContent, "Submit answer");
  assert.deepEqual(view.writes, []);
  hold = false;
  bootstrap.resolve();
  await refresh;
  await findControl(view.content, "Review decision").onclick();
  assert.match(view.text(), /cannot be safely matched/i);
  assert.equal(findControl(view.content, "Finish handoff"), undefined);
});

test("GitHub decision controls fail closed while a boundary read is pending", async (t) => {
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountDecisionAnswer(t, { holdBootstrap: () => hold ? held.promise : undefined });
  const submit = findControl(view.content, "Submit answer");
  hold = true;
  const refresh = view.refresh();
  await settle();
  assert.equal(submit.disabled, true);
  await submit.onclick();
  assert.deepEqual(view.claims, []);
  assert.deepEqual(view.writes, []);
  hold = false;
  held.resolve();
  await refresh;
});

test("a boundary change after the GitHub comment prevents the remaining handoff", async (t) => {
  const held = Promise.withResolvers();
  const view = await mountDecisionAnswer(t, { holdComment: held.promise });
  const pending = findControl(view.content, "Submit answer").onclick();
  await settle();
  assert.deepEqual(view.writes, ["issues.comment"]);
  await view.refresh();
  held.resolve();
  await pending;
  assert.deepEqual(view.writes, ["issues.comment"]);
});

test("pagehide invalidates a decision before an in-flight comment completes", async (t) => {
  const held = Promise.withResolvers();
  const view = await mountDecisionAnswer(t, { holdComment: held.promise });
  const pending = findControl(view.content, "Submit answer").onclick();
  await settle();
  assert.deepEqual(view.writes, ["issues.comment"]);
  view.events.get("pagehide")();
  held.resolve();
  await pending;
  assert.deepEqual(view.writes, ["issues.comment"]);
  assert.doesNotMatch(view.notice.textContent, /Decision recorded and sent/);
});

function decisionError(card) {
  return [...card.descendants()].find((node) => node.role === "alert")?.textContent;
}

test("a confirmed GitHub decision disappears even if releasing its lease rejects", async (t) => {
  const view = await mountDecisionAnswer(t, { failRelease: true });
  await findControl(view.content, "Submit answer").onclick();
  assert.ok(view.httpReads.includes("/desk/api/decision/release"));
  assert.deepEqual(view.writes, ["issues.comment", "orchestration.dispatchCommand", "issues.setState"]);
  assert.equal(view.card("Decision answer"), undefined);
  assert.match(view.notice.textContent, /Decision recorded and sent/);
});

test("global Questions badge updates when a decision is completed", async (t) => {
  const view = await mountDecisionAnswer(t, { route: "#questions" });
  assert.match(badgeText(view), /Questions \(1\)/);
  await findControl(view.content, "Submit answer").onclick();
  assert.match(badgeText(view), /Questions \(0\)/);
});

test("a verified GitHub absence retires the completion filter so a later reopen appears", async (t) => {
  const view = await mountDecisionAnswer(t, { route: "#questions" });
  await findControl(view.content, "Submit answer").onclick();
  view.issues.splice(0);
  view.listErrors.push({ message: "partial tracker" });
  await findControl(view.content, "Refresh Questions").onclick();
  view.issues.push(view.issue);
  view.listErrors.splice(0);
  await findControl(view.content, "Refresh Questions").onclick();
  assert.doesNotMatch(badgeText(view), /Questions \(1\)/);
  view.issues.splice(0);
  await findControl(view.content, "Refresh Questions").onclick();
  assert.match(badgeText(view), /Questions \(0\)/);
  view.issues.push(view.issue);
  await findControl(view.content, "Refresh Questions").onclick();
  assert.match(badgeText(view), /Questions \(1\)/);
  assert.ok(view.card("Decision answer"));
});

test("a rejected GitHub comment keeps the decision row with a persistent error", async (t) => {
  const view = await mountDecisionAnswer(t, { failComment: true });
  await findControl(view.content, "Submit answer").onclick();
  assert.ok(view.httpReads.includes("/desk/api/decision/release"));
  assert.deepEqual(view.writes, ["issues.comment"]);
  assert.doesNotMatch(view.notice.textContent, /Decision recorded and sent/);
  const card = view.card("Decision answer");
  assert.ok(card);
  assert.match(decisionError(card), /T3 declined the request/);
  assert.ok(findControl(card, "Finish handoff"));
});

test("an answer-mismatch 409 reveals the saved decision and lets the owner finish handoff", async (t) => {
  const view = await mountDecisionAnswer(t, { answerMismatch: true });
  await findControl(view.content, "Submit answer").onclick();
  const card = view.card("Decision answer");
  assert.ok(card);
  assert.equal(view.textarea.value, "Saved answer");
  assert.equal(view.textarea.readOnly, true);
  assert.match(decisionError(card), /Finish handoff/);
  assert.deepEqual(view.writes, []);
  assert.doesNotMatch(view.notice.textContent, /Decision recorded and sent/);

  await findControl(card, "Finish handoff").onclick();
  assert.deepEqual(view.claims, ["Current answer", "Saved answer"]);
  assert.deepEqual(view.writes, ["orchestration.dispatchCommand", "issues.setState"]);
  assert.equal(view.card("Decision answer"), undefined);
  assert.match(view.notice.textContent, /Decision recorded and sent/);
});

test("Questions keeps the captured T3 validation failure visible on the pending answer card", async (t) => {
  const view = await mountNativeAnswer(
    t,
    { type: "live", providerSessionId: "provider-session" },
    t3Answer.invalidReply.exit,
  );
  const submit = findControl(view.content, "Submit answer");
  await submit.onclick();
  const card = [...view.content.descendants()].find((node) => node.tag === "article");
  assert.match(decisionError(card), /T3 declined the request/);
  assert.doesNotMatch(view.notice.textContent, /Answer submitted/);
  assert.match(view.text(), /Native T3 requests 1 unresolved/);
  assert.equal(findControl(card, "Submit answer"), submit);
  assert.equal(submit.disabled, false);
});

test("a not_resumable question with fields offers no inputs or submit control", async (t) => {
  const view = await mountNativeAnswer(t, { type: "not_resumable", reason: "Session ended" });
  const card = [...view.content.descendants()].find((node) => node.tag === "article");
  assert.ok(card);
  assert.match(view.text(card), /Open the request in T3/);
  assert.ok([...card.descendants()].some((node) => node.textContent === "Open thread"));
  assert.equal([...card.descendants()].filter((node) => node.tag === "input").length, 0);
  assert.equal(findControl(card, "Submit answer"), undefined);
  assert.equal(view.commands.length, 0);
});

for (const newerSucceeds of [false, true]) {
  const name = newerSucceeds
    ? "an older native failure arriving after a newer success cannot hide the answer form"
    : "an older native success arriving after a newer failure cannot restore the answer form";
  test(name, { timeout: 5000 }, async (t) => {
    const request = {
      id: "request", kind: "user_input", status: "pending", createdAt,
      responseCapability: { type: "live", providerSessionId: "fixture-provider-session" },
    };
    const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: request };
    const success = () => Response.json({
      projection: {
        thread,
        runtimeRequests: [request],
        turnItems: [{
          type: "user_input_request",
          requestId: request.id,
          questions: [{ id: "question", question: "Proceed?" }],
        }],
      },
    });
    const failure = () => Response.json({ error: "Projection unavailable" }, { status: 503 });
    const olderRequested = Promise.withResolvers();
    const olderResponse = Promise.withResolvers();
    const newerRequested = Promise.withResolvers();
    const newerResponse = Promise.withResolvers();
    const listErrors = [{ message: "Partial tracker results" }];
    let phase = "initial";
    const view = await mountDecisionIssues(t, [], {
      threads: [thread],
      listErrors,
      getProjection() {
        if (phase === "older") {
          olderRequested.resolve();
          return olderResponse.promise;
        }
        if (phase === "newer") {
          newerRequested.resolve();
          return newerResponse.promise;
        }
        return failure();
      },
    });

    // Capture the handler to drive two same-view loads without a route refresh.
    const retryNative = findControl(view.content, "Retry Native T3 requests").onclick;
    phase = "older";
    const olderRetry = retryNative();
    await olderRequested.promise;
    phase = "newer";
    const newerRetry = retryNative();
    await newerRequested.promise;

    listErrors.length = 0;
    await findControl(view.content, "Retry GitHub decisions").onclick();
    assert.match(view.text(), /Native T3 requests Loading/);
    assert.match(view.text(), /GitHub decisions Confirmed empty/);

    function assertNewestNativeResult() {
      if (newerSucceeds) {
        assert.match(view.text(), /Native T3 requests 1 unresolved/);
        assert.ok(findControl(view.content, "Submit answer"));
      } else {
        assert.match(view.text(), /Native T3 requests Unavailable in part/);
        assert.match(view.text(), /Request not verified/);
        assert.equal(findControl(view.content, "Submit answer"), undefined);
      }
    }

    newerResponse.resolve(newerSucceeds ? success() : failure());
    await newerRetry;
    assertNewestNativeResult();
    olderResponse.resolve(newerSucceeds ? failure() : success());
    await olderRetry;
    assertNewestNativeResult();
  });
}

test("an older Reported needs failure arriving after a newer GitHub decisions success cannot undo deduplication", { timeout: 5000 }, async (t) => {
  const target = decisionIssue(2, "Linked target");
  const filing = decisionIssue(1, "Actionable filing",
    '<!-- t3shepherd-owner-need {"source":"github","host":"github.com","repository":"owner/repo","number":2} -->');
  const olderRequested = Promise.withResolvers();
  const olderResponse = Promise.withResolvers();
  const newerRequested = Promise.withResolvers();
  const listErrors = [{ message: "Partial tracker results" }];
  let phase = "initial";
  const view = await mountDecisionIssues(t, [filing, target], {
    listErrors,
    getDetail(issue) {
      if (issue.key !== target.key) return issue;
      if (phase === "older") {
        olderRequested.resolve();
        return olderResponse.promise;
      }
      if (phase === "newer") {
        newerRequested.resolve();
        return target;
      }
      return null;
    },
  });

  phase = "older";
  const olderRetry = findControl(view.content, "Retry Reported needs").onclick();
  await olderRequested.promise;

  phase = "newer";
  listErrors.length = 0;
  const newerRetry = findControl(view.content, "Retry GitHub decisions").onclick();
  await newerRequested.promise;
  await newerRetry;

  function assertVerifiedTarget() {
    assert.match(view.text(), /Reported needs 1 unresolved/);
    assert.equal(view.card("Actionable filing"), undefined);
    const card = view.card("Linked target");
    assert.match(view.text(card), /Filed on GitHub by tracker-author/);
    const review = findControl(card, "Review decision");
    assert.ok(review && !review.hidden);
  }

  assertVerifiedTarget();
  olderResponse.resolve(null);
  await olderRetry;
  assertVerifiedTarget();
});

// The orchestrator answers the shell's pullRequests.list. A mount that leaves the
// request unanswered keeps its socket open past the end of the test.
function pullRequestsExit(request) {
  if (request.tag === "server.getConfig") return {
    _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value: { environment: { environmentId: "fixture" }, providers: [] } },
  };
  if (request.tag !== "pullRequests.list") return null;
  return {
    _tag: "Exit",
    requestId: request.id,
    exit: { _tag: "Success", value: { entries: [], errors: [], providers: [{ configured: true }] } },
  };
}

// The Questions tab and badge are retired. The settled global count is still published as a non-visible attribute on
// the nav element (it decides each thread's "Answer questions" link), and these tests observe it in the old text form.
const badgeText = (view) => view.nav.dataset.questionsCount === undefined ? "" : "Questions (" + view.nav.dataset.questionsCount + ")";
// One teardown guard for every shell-bearing mount (mountShellList, mountInbox):
// navigate away, then prove that no socket outlives the test and that no RPC starts
// after a fake timer tick. #45 fixed one mount and the class came back through
// another, so the guard is written once and used by all of them.
function guardRpcTeardown(t, { getView, sockets, activity }) {
  t.after(async () => {
    const view = getView();
    if (!view) return;
    view.href.hash = "#play";
    await view.refresh();
    // Let the next page's navigation badge finish its native read.
    await settle();
    const stopped = activity();
    const openSockets = sockets.filter((socket) => !socket.closed).length;
    t.mock.timers.tick(30000);
    await settle();
    assert.equal(openSockets, 0, "Fixture sockets must close without waiting for a timeout");
    assert.deepEqual(activity(), stopped, "Shell and project RPC activity must stop before DOM teardown");
  });
}

async function mountShellList(t, route, recall, { roles = [], unbound = false, history = [], getWork, getGlobalWork, failGlobalPage, getScopedPage, getScopedDetail, scopedDecisionPartial = false, pendingRequest, providers = [], readProviderConfig, getGoUsage, getCodexBalance, getGeminiStatus, getProjection, workspaceUsage = null, holdBootstrap, getStatus, extraProjects = [], captureBoundaryAtStart = false, secondWorker = false, secondProject = "project", decisionFixture, getDecisionThreads, getDecisionReservation, getDecisionClaim, onDecisionObserve, getDecisionDispatchReceipt, holdDecisionClaim, holdDecisionStart, holdDecisionWrite, modelSelection, holdCreate, holdTicket, holdSocketOpen, trackRoles, holdRole, strip, issuesEnabled, orderProjects = projects => projects, initialVisibility, initialOnly = false, identities, onRefresh, holdRefresh, threadFields, extraThreads = [], hostMonitor, disk, archivedThreads = [], roleHistory, projectionFor, getDecisions, getAntigravityQuota } = {}) {
  t.mock.timers.enable({ apis: getStatus ? ["setTimeout", "setInterval"] : ["setTimeout"] });
  const sockets = [];
  let reads = 0, decisionVersion = 0, decisionStarted = false, decisionMarkerSeen = false, decisionPending = false;
  let view;
  const activity = () => [reads, sockets.length, ...sockets.map((socket) => socket.sent.length)];
  guardRpcTeardown(t, { getView: () => view, sockets, activity });
  const project = {
    id: "project", title: "Fixture project", workspaceRoot: "/workspace/fixture-root",
    repositoryIdentity: { name: "fixture-repo" }, workspaceUsage, defaultModelSelection: modelSelection,
  };
  const thread = {
    id: "worker", projectId: project.id, title: "Fixture thread",
    updatedAt: createdAt, status: "idle", ...(pendingRequest ? { pendingRuntimeRequest: pendingRequest } : {}), ...threadFields,
  };
  let sequence = 1;
  let environmentId = "fixture";
  let paired = true;
  const approvalRequests = [];
  const roleAssignments = [];
  let archived = false, secondCleared = false;
  t.mock.method(globalThis, "fetch", async (path, options) => {
    reads++;
    if (path.startsWith("/desk/api/memory/") && recall) {
      const result = await recall(path, JSON.parse(options.body), options.signal);
      return result instanceof Response ? result : Response.json(result);
    }
    if (path === "/api/auth/websocket-ticket/rpc") {
      if (holdTicket) {
        const override = await holdTicket(options?.signal);
        if (override instanceof Response) return override;
      }
      return Response.json({ ticket: "fixture" });
    }
    if ((path === "/desk/api/status" || path === "/desk/api/status?panel=host") && getStatus) return getStatus(options?.signal);
    if (path === "/desk/api/decisions") return getDecisions ? getDecisions(options) : Response.json({ environmentId, optInError: null, projects: [], unknownOptIns: [] });
    if (path === "/desk/api/codex-credit-balance")
      return getCodexBalance ? getCodexBalance(options?.signal) : Response.json({ environmentId, usage: { state: "not-configured" } });
    if (path === "/desk/api/gemini-status")
      return getGeminiStatus ? getGeminiStatus(options?.signal)
        : Response.json({ environmentId, usage: { key: { state: "not-configured" }, cli: { state: "not-configured" } } });
    if (path === "/desk/api/antigravity-quota")
      return getAntigravityQuota?.() ?? Response.json({ environmentId, usage: { state: "not-configured" } });
    if (path === "/desk/api/opencode-go-usage")
      return getGoUsage ? getGoUsage(options?.signal) : Response.json({ environmentId, usage: {} });
    if (path === "/desk/api/decision/read" && decisionFixture) return Response.json(getDecisionReservation?.() ?? { answer: null });
    if (path === "/desk/api/decision/claim" && decisionFixture) { if (holdDecisionClaim) await (typeof holdDecisionClaim === "function" ? holdDecisionClaim() : holdDecisionClaim); const input = JSON.parse(options.body), previousVersion = decisionVersion++, priorStarted = decisionStarted || Boolean(getDecisionReservation?.()?.deliveryStarted), priorPending = decisionPending; decisionMarkerSeen ||= input.markerObserved; decisionPending = true; return Response.json(getDecisionClaim?.(input) ?? { lease: "fixture", priorStarted, priorPending, previousVersion, claimVersion: decisionVersion, markerSeen: decisionMarkerSeen }); }
    if (path === "/desk/api/decision/observe" && decisionFixture) { onDecisionObserve?.(); decisionMarkerSeen = true; decisionPending = false; return Response.json({ observed: true }); }
    if (path === "/desk/api/decision/clear-uncertainty" && decisionFixture) { decisionPending = false; return Response.json({ cleared: true }); }
    if (path === "/desk/api/decision/start" && decisionFixture) { if (holdDecisionStart) await holdDecisionStart(); decisionStarted = true; return Response.json({ started: true }); }
    if (path === "/desk/api/decision/release" && decisionFixture) return Response.json({ released: true });
    if (path === "/desk/api/role" && (holdCreate || trackRoles)) {
      const payload = JSON.parse(options.body);
      roleAssignments.push(payload);
      if (holdRole) await holdRole();
      if (!payload.ifVacant || !roles.some((r) => r.project === payload.project && r.role.toLowerCase() === payload.role.toLowerCase()))
        roles.push({ project: payload.project, role: payload.role, thread: payload.thread });
      return Response.json({ saved: true });
    }
    if (path === "/desk/api/approval") { approvalRequests.push(JSON.parse(options.body)); return Response.json({ sequence: 1 }); }
    if (secondWorker && path === "/api/orchestration/threads/worker2" && thread.pendingRuntimeRequest) {
      const projection = { thread: { ...thread, id: "worker2", projectId: secondProject }, runtimeRequests: [thread.pendingRuntimeRequest], turnItems: [] };
      return getProjection ? getProjection(projection) : Response.json({ projection });
    }
    const projectionMatch = path.match(/^\/api\/orchestration\/threads\/([^/]+)$/);
    if (projectionMatch && projectionFor) { const custom = projectionFor(decodeURIComponent(projectionMatch[1])); if (custom) return custom; }
    if (path === "/api/orchestration/threads/worker") {
      const projection = { thread, runtimeRequests: thread.pendingRuntimeRequest ? [thread.pendingRuntimeRequest] : [], turnItems: [] };
      return getProjection ? getProjection(projection) : Response.json({ projection });
    }
    assert.equal(path, "/desk/api/bootstrap");
    if (options?.method === "POST" && JSON.parse(options.body ?? "{}").refresh === true) {
      onRefresh?.();
      const override = holdRefresh ? await holdRefresh(options?.signal) : undefined;
      if (override instanceof Response) return override;
      return Response.json({ refreshed: true, env: { environmentId } });
    }
    const startingEnvironment = environmentId;
    if (holdBootstrap) {
      const override = await holdBootstrap(options?.signal);
      if (override instanceof Response) return override;
    }
    const archivedAt = archived ? createdAt : null;
    return Response.json({
      paired,
      env: { environmentId: captureBoundaryAtStart ? startingEnvironment : environmentId, orchestrationProtocolVersion: 2, capabilities: { issues: issuesEnabled?.() ?? Boolean(getWork) } },
      desk: { roles, ...(roleHistory ? { roleHistory } : {}), host: { name: "fixture", load: 0, free: 1, total: 1, history, ...(disk ? { disk } : {}), ...(hostMonitor ? { monitor: hostMonitor } : {}) },
        ...(identities ? { identities: typeof identities === "function" ? identities() : identities, identitiesCheckedAt: "2026-11-21T12:00:00.000Z", identitiesError: null } : {}) },
      shell: {
        snapshotSequence: sequence,
        ...(archivedThreads.length ? { archivedThreads } : {}),
        projects: orderProjects([
          { ...project, archivedAt },
          ...extraProjects,
          ...(getWork ? [{ id: "other", title: "Other project" }] : []),
        ]),
        threads: [{ ...thread, archivedAt, projectId: unbound ? "removed" : thread.projectId }, ...extraThreads, ...(secondWorker ? [{ ...thread, id: "worker2", projectId: secondProject, pendingRuntimeRequest: secondCleared ? null : thread.pendingRuntimeRequest }] : []),
          ...(getDecisionThreads ? getDecisionThreads() : decisionFixture ? roles.filter((r) => r.thread && r.thread !== "worker" && (!secondWorker || r.thread !== "worker2")).map((r) => ({ id: r.thread, projectId: r.project, title: "Coordinator" })) : [])],
      },
    });
  });
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    sent = [];
    constructor() {
      sockets.push(this);
      const gate = holdSocketOpen?.();
      if (gate) gate.then(() => this.onopen?.());
      else queueMicrotask(() => this.onopen?.());
    }
    send(message) {
      const request = JSON.parse(message);
      this.sent.push(request);
      if (request.tag === "server.getConfig") {
        const value = readProviderConfig ? readProviderConfig() : { environment: { environmentId }, providers };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value } }) }));
        return;
      }
      if (request.tag === "orchestration.getThreadProjection") {
        projectionExit(request).then((exit) => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }) }));
        return;
      }
      if (request.tag === "orchestration.dispatchCommand" && request.payload.type === "thread.create" && holdCreate) {
        Promise.resolve(holdCreate()).then(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value: { sequence: 1 } } }) }));
        return;
      }
      if (request.tag === "issues.detail" && decisionFixture) {
        Promise.resolve(getScopedDetail?.(request.payload) ?? decisionFixture).then((value) =>
          this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value } }) }));
        return;
      }
      if (decisionFixture && ["issues.comment", "issues.setState", "orchestration.dispatchCommand"].includes(request.tag)) {
        Promise.resolve().then(async () => {
          if (request.tag === "issues.comment") {
            const current = await (getScopedDetail?.(request.payload) ?? decisionFixture);
            current.comments.push({ author: { login: current.viewer }, body: request.payload.body });
            current.commentCount = current.comments.length;
          }
          await holdDecisionWrite?.(request);
          this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value: request.tag === "orchestration.dispatchCommand" && getDecisionDispatchReceipt ? getDecisionDispatchReceipt() : { sequence: 1 } } }) });
        });
        return;
      }
      if (request.tag === "issues.list" && !request.payload.projectId && failGlobalPage?.(request.payload)) {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id,
          exit: { _tag: "Failure", cause: [] } }) }));
        return;
      }
      const work = getWork && ["issues.list", "pullRequests.list"].includes(request.tag);
      if (work) {
        const page = request.payload.projectId && request.tag === "issues.list" && request.payload.limit === 100
          ? getScopedPage?.(request.payload) ?? { entries: request.payload.projectId === "project" && decisionFixture && !decisionFixture.omitFromList ? [decisionFixture] : [], errors: scopedDecisionPartial ? [{ message: "scoped tracker unavailable" }] : [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} }
          : request.payload.projectId
          ? getWork(request.tag, request.payload.projectId, environmentId)
          : getGlobalWork?.(environmentId, request) ?? { entries: [], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} };
        Promise.resolve(page).then((value) => this.onmessage?.({
          data: JSON.stringify({
            _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value },
          }),
        }));
      } else {
        const reply = pullRequestsExit(request);
        if (reply) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(reply) }));
      }
    }
    close() { this.closed = true; }
  };
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  view = await mountQuestions(t, route, strip, initialVisibility);
  if (!initialOnly) await view.refresh();
  await settle();
  return {
    ...view,
    sockets,
    approvalRequests,
    roleAssignments,
    switchEnvironment(id) { environmentId = id; },
    clearSecond() { secondCleared = true; },
    moveProject(id) { project.id = thread.projectId = id; },
    replaceWorker(id) { thread.id = id; },
    updateWorker(fields) { Object.assign(thread, fields); },
    updateProject(fields) { Object.assign(project, fields); },
    setPending(request) { thread.pendingRuntimeRequest = request; },
    setPaired(value) { paired = value; },
    advance(next, isArchived) { sequence = next; archived = isArchived; },
    emit(item) {
      sockets.findLast((socket) => socket.sent.some((item) => item.tag === "orchestration.subscribeShell"))?.onmessage?.({
        data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [item] }),
      });
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

for (const { name, pathname, thread, assignments } of [
  {
    name: "the matching live thread is resumed without assigning iframe src",
    pathname: "/fixture/current", thread: "current", assignments: [],
  },
  {
    name: "workspace navigation assigns iframe src once and a committed document is left alone",
    pathname: "/fixture/current", thread: "old", assignments: ["/fixture/old"],
  },
  {
    name: "the trailing-slash resume does not assign iframe src",
    pathname: "/fixture/current/", thread: "current", assignments: [],
  },
]) {
  test(name, async (t) => {
    const view = await mountShellList(t, "#workspace/old");
    const frame = view.workspace.querySelector("iframe");
    assert.deepEqual(frame.srcAssignments, ["/fixture/old"]);
    frame.contentWindow.location.pathname = pathname;
    // The document committed; a real frame fires load, which settles the initial pending destination.
    frame.emit("load");

    view.href.hash = "#workspace/" + thread;
    await view.refresh();

    assert.equal(view.workspace.querySelector("iframe"), frame);
    assert.deepEqual(frame.srcAssignments.slice(1), assignments);
  });
}

test("Projects removes archived rows on a shell advance and restores them after reconnect", async (t) => {
  const view = await mountShellList(t, "#projects");
  assert.match(view.text(), /Fixture project.*1 threads/);
  view.advance(2, true);
  view.emit({
    kind: "snapshot", snapshot: { snapshotSequence: 2 },
    resolvedRepositoryIdentityRoots: ["/fixture"],
  });
  await view.tick(500);
  assert.match(view.text(), /No active T3 projects/);
  assert.doesNotMatch(view.text(), /Fixture project/);
  const shellSocket = view.sockets.find((socket) => socket.sent[0]?.tag === "orchestration.subscribeShell");
  assert.ok(shellSocket);
  assert.deepEqual(shellSocket.sent[1], { _tag: "Ack", requestId: "1" });

  shellSocket.onclose();
  view.advance(3, false);
  await view.tick(1000);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 3 } });
  await view.tick(500);
  assert.match(view.text(), /Fixture project.*1 threads/);

  view.href.hash = "#workspace";
  await view.refresh();
  const frame = view.workspace.querySelector("iframe");
  assert.ok(frame);
  assert.ok(view.sockets.at(-1).closed);
  view.href.hash = "#projects";
  await view.refresh();
  await settle();
  view.advance(4, true);
  view.emit({ kind: "project.updated", sequence: 4 });
  await view.tick(500);
  assert.match(view.text(), /No active T3 projects/);
  assert.equal(view.workspace.querySelector("iframe"), frame);
  view.href.hash = "#workspace";
  await view.refresh();
  assert.equal(view.workspace.querySelector("iframe"), frame);
  assert.equal(frame.src, "/");
});

test("nested decision completion invalidates older issue counts and preserves other projects", async (t) => {
  const old = Promise.withResolvers();
  const issue = decisionIssue(1, "Closed decision");
  const other = { ...decisionIssue(2, "Other decision"), projectId: "other" };
  let lists = 0;
  const view = await mountShellList(t, "#projects/project", undefined, {
    roles: [{ project: "project", role: "Coordinator", thread: "original" }], decisionFixture: issue,
    getWork: (tag, project) => projectWorkPage(project, tag),
    getGlobalWork: () => ++lists === 1 ? old.promise : { entries: [issue, other], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} },
  });
  await findControl(view.content, "Review decision").onclick();
  view.content.querySelector("textarea").value = "yes";
  await findControl(view.content, "Submit answer").onclick();
  await settle(); await settle();
  old.resolve({ entries: [issue], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
  await settle(); await settle();
  view.href.hash = "#play";
  await view.refresh(); await settle();
  assert.match(badgeText(view), /Questions \(1\)/);
});

test("a new shell summary cannot resurrect a completed request still present in a stale projection", async (t) => {
  const q = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const q2 = { ...q, id: "q2" };
  let requests = [q];
  let fail = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: q, decisionFixture: { ...decisionIssue(1, "Unused"), omitFromList: true },
    getProjection: (projection) => { if (fail) throw new Error("projection unavailable"); return Response.json({ projection: { ...projection, runtimeRequests: requests, turnItems: requests.map((request) => ({ type: "user_input_request", requestId: request.id, questions: [{ id: "answer", question: request.id === "q" ? "Question one?" : "Question two?" }] })) } }); },
  });
  view.content.querySelectorAll("input").find((field) => field.placeholder === "Your answer").value = "yes";
  await findControl(view.content, "Submit answer").onclick();
  requests = [q, q2]; view.setPending(q2);
  view.content.querySelectorAll("input").find((field) => field.placeholder === "Role, e.g. Coordinator").value = "dirty";
  view.advance(2, false); view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500); await settle(); await settle();
  assert.match(view.text(), /Question two\?/);
  assert.doesNotMatch(view.text(), /Question one\?/);
  assert.doesNotMatch(badgeText(view), /Questions \(2/);
  fail = true;
  await findControl(view.content, "Refresh Questions").onclick();
  fail = false;
  await findControl(view.content, "Refresh Questions").onclick();
  assert.doesNotMatch(view.text(), /Question one\?/);
  requests = [q2];
  await findControl(view.content, "Refresh Questions").onclick();
  requests = [q, q2];
  await findControl(view.content, "Refresh Questions").onclick();
  assert.match(view.text(), /Question one\?/);
});

test("nested native answer removes its request from the global badge", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, decisionFixture: { ...decisionIssue(1, "Unused"), omitFromList: true },
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
  });
  const draft = view.content.querySelectorAll("input").find((field) => field.placeholder === "Your answer");
  draft.value = "yes";
  assert.match(badgeText(view), /Questions \(1\+\)/);
  await findControl(view.content, "Submit answer").onclick();
  await settle(); await settle();
  assert.doesNotMatch(badgeText(view), /Questions \(1/);
  assert.match(badgeText(view), /Questions \(…\)/);
});

test("an initial stale count cannot become exact during an unverified boundary", async (t) => {
  const projection = Promise.withResolvers(), bootstrap = Promise.withResolvers();
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, holdBootstrap: () => hold ? bootstrap.promise : undefined,
    getProjection: (value) => projection.promise.then(() => Response.json({ projection: { ...value, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } })),
  });
  hold = true;
  view.switchEnvironment("B"); view.setPending(null);
  const refresh = view.refresh();
  await settle();
  projection.resolve();
  await settle(); await settle();
  assert.match(badgeText(view), /Questions \(…\)/);
  hold = false; bootstrap.resolve();
  await refresh; await settle();
  assert.doesNotMatch(badgeText(view), /Questions \(1/);
});

test("older Projects issue results cannot replace newer global Questions counts", async (t) => {
  const held = Promise.withResolvers();
  const issue = decisionIssue(1, "Current decision");
  const view = await mountShellList(t, "#projects/project", undefined, {
    decisionFixture: issue,
    getWork: (tag, project) => projectWorkPage(project, tag),
    getGlobalWork: () => held.promise,
  });
  view.href.hash = "#questions";
  await view.refresh();
  assert.match(badgeText(view), /Questions \(1\)/);
  held.resolve({ entries: [], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
  await settle(); await settle();
  view.href.hash = "#play";
  await view.refresh();
  await settle();
  assert.match(badgeText(view), /Questions \(1\)/);
});

test("a lazily opened project uses the latest verified pending request", async (t) => {
  const request = { id: "new-q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  let reads = 0;
  const view = await mountShellList(t, "#projects", undefined, {
    extraProjects: [{ id: "other", title: "Other project" }],
    getProjection: (projection) => { reads++; return Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "new-q", questions: [{ id: "answer", question: "New question?" }] }] } }); },
  });
  const sections = view.content.querySelectorAll("details");
  const project = sections.find((section) => section.dataset.dashboardKey === "project:project");
  const other = sections.find((section) => section.dataset.dashboardKey === "project:other");
  const dirty = new Element("input"); dirty.value = "other draft"; other.append(dirty);
  view.setPending(request);
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  await settle(); await settle();
  project.open = true;
  project.emit("toggle");
  await settle(); await settle(); await settle();
  assert.ok(reads >= 1);
  assert.match(view.text(project), /New question\?/);
  await findControl(project, "Refresh Questions").onclick();
  assert.match(view.text(project), /New question\?/);
  assert.match(badgeText(view), /Questions \(1\+\)/);
});

test("question retry keeps new pending requests from the latest verified shell", async (t) => {
  const request = { id: "new-q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const view = await mountShellList(t, "#projects/project", undefined, {
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "new-q", questions: [{ id: "answer", question: "New question?" }] }] } }),
  });
  const roleDraft = view.content.querySelectorAll("input").find((field) => field.placeholder === "Role, e.g. Coordinator");
  roleDraft.value = "retain";
  view.setPending(request);
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  await settle(); await settle();
  const draft = view.content.querySelectorAll("input").find((field) => field.placeholder === "Your answer");
  assert.ok(draft);
  draft.value = "keep answer";
  await findControl(view.content, "Refresh Questions").onclick();
  await settle();
  assert.match(view.text(), /New question\?/);
  assert.equal(draft.value, "keep answer");
  assert.ok(view.content.querySelectorAll("input").includes(draft));
});

test("accepted unpair stops project status polling", async (t) => {
  let statusReads = 0;
  const view = await mountShellList(t, "#projects/project", undefined, {
    getStatus: () => { statusReads++; return Response.json({ environmentId: "fixture", roles: [], host: { name: "fixture", history: [] }, workspaceUsage: {} }); },
  });
  await view.tick(15000);
  assert.equal(statusReads, 1);
  view.setPaired(false);
  await view.refresh();
  const stopped = statusReads;
  await view.tick(30000);
  assert.equal(statusReads, stopped);
});

test("manual role assignment fails closed during shell invalidation", async (t) => {
  const view = await mountShellList(t, "#projects/project", undefined, { trackRoles: true });
  const role = view.content.querySelectorAll("input").find((field) => field.placeholder === "Role, e.g. Coordinator");
  const select = view.content.querySelector("select");
  role.value = "Coordinator";
  select.value = "worker";
  const assign = findControl(view.content, "Assign role");
  view.switchEnvironment("B");
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  assert.equal(assign.disabled, true);
  await assign.onclick();
  assert.deepEqual(view.roleAssignments, []);
});

test("manual role assignment works when verified and does not refresh after a stale receipt", async (t) => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    trackRoles: true, holdRole: () => { started.resolve(); return held.promise; },
  });
  view.content.querySelectorAll("input").find((field) => field.placeholder === "Role, e.g. Coordinator").value = "Coordinator";
  view.content.querySelector("select").value = "worker";
  const assign = findControl(view.content, "Assign role").onclick();
  await started.promise;
  assert.deepEqual(view.roleAssignments, [{ project: "project", role: "Coordinator", thread: "worker", expectedEnvironmentId: "fixture" }]);
  view.href.hash = "#play";
  await view.refresh();
  const heading = view.content.querySelector("h1");
  held.resolve();
  await assign;
  assert.equal(view.content.querySelector("h1"), heading);
  assert.equal(heading.textContent, "Play");
});

for (const failure of [false, true]) {
  for (const doubleHide of [false, true]) {
    test(`hidden superseded direct ${failure ? "failure" : "success"} cannot restart monitoring after ${doubleHide ? "two hides" : "one hide"}`, async (t) => {
      const first = Promise.withResolvers(), second = Promise.withResolvers();
      let holds = [];
      const view = await mountShellList(t, "#projects/project", undefined, { holdBootstrap: () => holds.shift()?.promise });
      holds = doubleHide ? [first, second] : [first];
      const direct = view.refresh();
      await settle();
      view.events.get("pagehide")({ persisted: true });
      if (doubleHide) {
        view.events.get("pageshow")({ persisted: true });
        await settle();
        view.events.get("pagehide")({ persisted: true });
      }
      const subscriptions = () => view.sockets.filter((socket) => socket.sent.some((item) => item.tag === "orchestration.subscribeShell")).length;
      const before = subscriptions();
      if (failure) first.reject(new Error("stale direct read")); else first.resolve();
      if (doubleHide) second.resolve();
      await direct;
      await settle(); await settle();
      assert.equal(subscriptions(), before);
      view.events.get("pageshow")({ persisted: true });
      await settle(); await settle(); await settle();
      assert.equal(subscriptions(), before + 1);
      assert.match(view.text(), /Fixture project/);
    });
  }
}

for (const failures of [1, 2]) test(`a persisted restore with ${failures} failed reads retains route recovery`, async (t) => {
  const directHold = Promise.withResolvers(), restoreHold = Promise.withResolvers();
  let holds = [], failNext = 0;
  const view = await mountShellList(t, "#projects/project", undefined, { holdBootstrap: () => {
    if (holds.length) return holds.shift().promise;
    if (failNext) { failNext--; throw new Error("fixture 503"); }
  } });
  holds = [directHold, restoreHold];
  view.href.hash = "#questions/project";
  const direct = view.refresh();
  await settle();
  view.events.get("pagehide")({ persisted: true });
  view.events.get("pageshow")({ persisted: true });
  await settle();
  view.events.get("pagehide")({ persisted: true });
  directHold.resolve(); restoreHold.resolve();
  await direct;
  await settle(); await settle();
  failNext = failures;
  view.events.get("pageshow")({ persisted: true });
  await settle(); await settle(); await settle();
  if (failures === 2) {
    assert.equal(view.content.querySelector("h1").textContent, "Desk unavailable");
    await findControl(view.content, "Refresh").onclick();
  }
  assert.equal(view.content.querySelector("h1").textContent, "Questions");
});

test("a second pagehide cancels an older persisted restore continuation", async (t) => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    holdBootstrap: () => { if (hold) { started.resolve(); return held.promise; } },
  });
  view.events.get("pagehide")({ persisted: true });
  hold = true;
  view.events.get("pageshow")({ persisted: true });
  await started.promise;
  view.events.get("pagehide")({ persisted: true });
  const socketsBefore = view.sockets.length;
  hold = false;
  held.resolve();
  await settle(); await settle();
  assert.equal(view.sockets.length, socketsBefore);
  view.events.get("pageshow")({ persisted: true });
  await settle(); await settle(); await settle();
  assert.equal(view.sockets.length, socketsBefore + 1);
});

test("a detached team setup handler cannot start work in a replacement environment", async (t) => {
  const roles = ["VP", "Coordinator", "Writer", "Reviewer 1", "Reviewer 2"]
    .map((role) => ({ project: "project", role, thread: "existing-" + role }));
  const view = await mountShellList(t, "#projects/project", undefined, {
    roles, modelSelection: { model: "fixture", providerInstanceId: "fixture" }, holdCreate: () => {},
  });
  const oldSetup = findControl(view.content, "Set up missing team roles");
  view.switchEnvironment("B");
  await view.refresh();
  const before = view.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "thread.create").length;
  await oldSetup.onclick();
  assert.deepEqual(view.roleAssignments, []);
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "thread.create").length, before);
});

test("team setup reports a paused same-environment create rather than silently stopping", async (t) => {
  const roles = ["VP", "Coordinator", "Writer", "Reviewer 1", "Reviewer 2"]
    .map((role) => ({ project: "project", role, thread: "existing-" + role }));
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    roles, modelSelection: { model: "fixture", providerInstanceId: "fixture" },
    holdCreate: () => { started.resolve(); return held.promise; },
  });
  const pending = findControl(view.content, "Set up missing team roles").onclick();
  await started.promise;
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  held.resolve();
  await pending;
  assert.deepEqual(view.roleAssignments, []);
  assert.match(view.notice.textContent, /Team setup paused.*review and retry/);
});

for (const delayed of ["ticket", "receipt"]) {
  test(`team setup cannot cross environments while its create ${delayed} is pending`, async (t) => {
    const roles = ["VP", "Coordinator", "Writer", "Reviewer 1", "Reviewer 2"]
      .map((role) => ({ project: "project", role, thread: "existing-" + role }));
    const held = Promise.withResolvers(), started = Promise.withResolvers();
    let hold = false;
    const view = await mountShellList(t, "#projects/project", undefined, {
      roles, modelSelection: { model: "fixture", providerInstanceId: "fixture" },
      holdCreate: () => { if (delayed === "receipt" && hold) { started.resolve(); return held.promise; } },
      holdTicket: () => { if (delayed === "ticket" && hold) { started.resolve(); return held.promise; } },
    });
    hold = true;
    const setup = findControl(view.content, "Set up missing team roles").onclick();
    await started.promise;
    hold = false;
    view.switchEnvironment("B");
    await view.refresh();
    held.resolve();
    await setup;
    assert.deepEqual(view.roleAssignments, []);
    const creates = view.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "thread.create");
    assert.equal(creates.length, delayed === "ticket" ? 0 : 1);
    assert.doesNotMatch(view.notice.textContent, /Environment or team setup changed/);
  });
}

test("persisted page restore retains a compatible native answer draft", async (t) => {
  const held = Promise.withResolvers();
  let hold = false;
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, holdBootstrap: () => hold ? held.promise : undefined,
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?", multiSelect: true, allowCustomAnswer: true, options: [{ label: "First", value: "first" }] }] }] } }),
  });
  const choice = view.content.querySelectorAll("input").find((input) => input.type === "checkbox");
  const draft = view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer");
  choice.checked = true;
  draft.value = "keep this";
  view.events.get("pagehide")({ persisted: true });
  hold = true;
  view.events.get("pageshow")({ persisted: true });
  await settle();
  assert.equal(findControl(view.content, "Submit answer").disabled, true);
  hold = false;
  held.resolve();
  await settle(); await settle(); await settle();
  assert.equal(view.content.querySelectorAll("input").includes(choice), true);
  assert.equal(choice.checked, true);
  assert.equal(draft.value, "keep this");
  assert.equal(findControl(view.content, "Submit answer").disabled, false);
});

for (const vacant of ["Coordinator", "Researcher"]) {
  test(`team setup preserves a concurrently assigned ${vacant} while creation waits`, async (t) => {
    const roles = ["VP", "Coordinator", "Researcher", "Writer", "Reviewer 1", "Reviewer 2"]
      .filter((role) => role !== vacant).map((role) => ({ project: "project", role, thread: "existing-" + role }));
    const held = Promise.withResolvers(), started = Promise.withResolvers();
    const view = await mountShellList(t, "#projects/project", undefined, {
      roles, modelSelection: { model: "fixture", providerInstanceId: "fixture" },
      holdCreate: () => { started.resolve(); return held.promise; },
    });
    const setup = findControl(view.content, "Set up missing team roles").onclick();
    await started.promise;
    roles.push({ project: "project", role: vacant, thread: "replacement" });
    held.resolve();
    await setup;
    assert.deepEqual(view.roleAssignments.map(({ role, ifVacant }) => ({ role, ifVacant })), [{ role: vacant, ifVacant: true }]);
    assert.deepEqual(roles.filter((r) => r.role === vacant).map((r) => r.thread), ["replacement"]);
  });
}

for (const route of ["#projects/project", "#questions/project", "#questions"]) {
  test(`${route} keeps decisions disabled on status 502 until a successful boundary read`, async (t) => {
    const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
    const bootstrap = Promise.withResolvers();
    let hold = false;
    const view = await mountShellList(t, route, undefined, {
      roles, decisionFixture: decisionIssue(1, "Unavailable decision"),
      getStatus: () => Response.json({ error: "Unavailable" }, { status: 502 }),
      holdBootstrap: () => hold ? bootstrap.promise : undefined,
      getWork: (tag, project) => projectWorkPage(project, tag),
    });
    await settle();
    await findControl(view.content, "Review decision").onclick();
    const draft = view.content.querySelector("textarea");
    draft.value = "keep draft";
    const submit = findControl(view.content, "Submit answer");
    hold = true;
    await view.tick(15000);
    await settle();
    assert.equal(submit.disabled, true);
    await submit.onclick();
    assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => ["issues.comment", "issues.setState", "orchestration.dispatchCommand"].includes(item.tag)).length, 0);
    assert.equal(draft.value, "keep draft");
    hold = false;
    bootstrap.resolve();
    await settle();
    await settle();
  });
}

for (const route of ["#questions/project", "#questions"]) {
  for (const inFlight of [false, true]) {
    test(`${route} revalidates Coordinator changes ${inFlight ? "during" : "before"} a decision`, async (t) => {
      const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
      const status = Promise.withResolvers(), claim = Promise.withResolvers();
      const view = await mountShellList(t, route, undefined, {
        roles, decisionFixture: decisionIssue(1, "Question decision"), getStatus: () => status.promise,
        holdDecisionClaim: inFlight ? claim.promise : undefined,
        getWork: (tag, project) => projectWorkPage(project, tag),
      });
      await settle();
      await findControl(view.content, "Review decision").onclick();
      const draft = view.content.querySelector("textarea");
      draft.value = "keep draft";
      const submit = findControl(view.content, "Submit answer");
      const pending = inFlight ? submit.onclick() : null;
      await settle();
      await view.tick(15000);
      roles.splice(0, roles.length, { project: "project", role: "Coordinator", thread: "replacement" });
      status.resolve(Response.json({ environmentId: "fixture", roles, host: { name: "fixture", history: [] }, workspaceUsage: {} }));
      await settle();
      assert.equal(submit.disabled, true);
      assert.equal(draft.value, "keep draft");
      if (inFlight) { claim.resolve(); await pending; } else await submit.onclick();
      assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => ["issues.comment", "issues.setState", "orchestration.dispatchCommand"].includes(item.tag)).length, 0);
      await settle();
      await settle();
      await view.tick(1);
    });
  }
}

test("Projects updates role links after an equal-sequence status binding change", async (t) => {
  const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
  const status = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, { roles, getStatus: () => status.promise });
  const links = () => [...view.content.descendants()].filter((node) => node.tag === "a").map((node) => node.href);
  assert.ok(links().includes("#workspace/original"));
  await view.tick(15000);
  roles.splice(0, roles.length, { project: "project", role: "Coordinator", thread: "replacement" });
  status.resolve(Response.json({ environmentId: "fixture", roles, host: { name: "fixture", history: [] }, workspaceUsage: {} }));
  await settle();
  await view.tick(500);
  await settle();
  assert.ok(links().includes("#workspace/replacement"));
  assert.ok(!links().includes("#workspace/original"));
});

for (const inFlight of [false, true]) {
  test(`status-only Coordinator reassignment blocks ${inFlight ? "an in-flight" : "a new"} decision`, async (t) => {
    const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
    const status = Promise.withResolvers(), claim = Promise.withResolvers();
    const issue = decisionIssue(1, "Status decision");
    const view = await mountShellList(t, "#projects/project", undefined, {
      roles, decisionFixture: issue, getStatus: () => status.promise,
      holdDecisionClaim: inFlight ? claim.promise : undefined,
      getWork: (tag, project) => projectWorkPage(project, tag),
    });
    await settle();
    await findControl(view.content, "Review decision").onclick();
    const text = view.content.querySelector("textarea");
    text.value = "unsent draft";
    const submit = findControl(view.content, "Submit answer");
    const pending = inFlight ? submit.onclick() : null;
    await settle();
    await view.tick(15000);
    roles.splice(0, roles.length, { project: "project", role: "Coordinator", thread: "replacement" });
    status.resolve(Response.json({ environmentId: "fixture", roles, host: { name: "fixture", history: [] }, workspaceUsage: {} }));
    await settle();
    assert.equal(submit.disabled, true);
    assert.equal(text.value, "unsent draft");
    if (inFlight) { claim.resolve(); await pending; } else await submit.onclick();
    assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => ["issues.comment", "issues.setState", "orchestration.dispatchCommand"].includes(item.tag)).length, 0);
  });
}

test("an older status cannot overturn a newer Coordinator bootstrap", async (t) => {
  const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
  const status = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    roles, decisionFixture: decisionIssue(1, "Ordered decision"), getStatus: () => status.promise,
    getWork: (tag, project) => projectWorkPage(project, tag),
  });
  await settle();
  await findControl(view.content, "Review decision").onclick();
  const draft = view.content.querySelector("textarea");
  draft.value = "draft";
  const submit = findControl(view.content, "Submit answer");
  await view.tick(15000);
  roles.splice(0, roles.length, { project: "project", role: "Coordinator", thread: "replacement" });
  await findControl(view.content, "Refresh").onclick();
  await settle();
  assert.equal(submit.disabled, true);
  status.resolve(Response.json({ environmentId: "fixture", roles: [{ project: "project", role: "Coordinator", thread: "original" }], host: { name: "fixture", history: [] }, workspaceUsage: {} }));
  await settle();
  assert.equal(submit.disabled, true);
  assert.equal(draft.value, "draft");
});

for (const replacement of [null, "new-coordinator"]) {
  test(`a dirty decision is disabled when its Coordinator is ${replacement ? "replaced" : "removed"}`, async (t) => {
    const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
    const issue = decisionIssue(1, "Binding decision");
    const view = await mountShellList(t, "#projects/project", undefined, {
      roles, decisionFixture: issue,
      getWork: (tag, project) => projectWorkPage(project, tag),
    });
    await settle();
    await findControl(view.content, "Review decision").onclick();
    const text = view.content.querySelector("textarea");
    text.value = "unsent draft";
    const submit = findControl(view.content, "Submit answer");
    roles.splice(0, roles.length, ...(replacement ? [{ project: "project", role: "Coordinator", thread: replacement }] : []));
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    assert.equal(text.value, "unsent draft");
    assert.equal(submit.disabled, true);
    await submit.onclick();
    assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => ["issues.comment", "issues.setState", "orchestration.dispatchCommand"].includes(item.tag)).length, 0);
  });
}

test("Projects pauses shell updates for a selected unsent checkbox after focus leaves", async (t) => {
  const view = await mountShellList(t, "#projects");
  const choice = new Element("input");
  choice.type = "checkbox";
  choice.value = "yes";
  choice.defaultValue = "yes";
  choice.defaultChecked = false;
  choice.checked = true;
  view.content.append(choice);
  view.advance(2, true);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.match(view.text(), /Fixture project/);
  const force = findControl(view.content, "Refresh and discard unsent edits");
  assert.ok(force && !force.parent.hidden);
});

test("manual Refresh keeps a choice made while its bootstrap read is pending", async (t) => {
  const pending = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects", undefined, { holdBootstrap: () => hold ? pending.promise : undefined });
  const choice = new Element("input");
  Object.assign(choice, { type: "checkbox", checked: false, defaultChecked: false });
  view.content.append(choice);
  hold = true;
  const refresh = findControl(view.content, "Refresh").onclick();
  await settle();
  choice.checked = true;
  hold = false;
  pending.resolve();
  await refresh;
  assert.ok(view.content.querySelectorAll("input").includes(choice));
  assert.equal(choice.checked, true);
  assert.equal(findControl(view.content, "Refresh and discard unsent edits").parent.hidden, false);
});

test("manual Refresh applies an environment switch even if the user edits during its pending read", async (t) => {
  const pending = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects", undefined, { holdBootstrap: () => hold ? pending.promise : undefined });
  const choice = new Element("input");
  Object.assign(choice, { type: "checkbox", checked: false, defaultChecked: false });
  view.content.append(choice);
  hold = true;
  const refresh = findControl(view.content, "Refresh").onclick();
  await settle();
  choice.checked = true;
  view.switchEnvironment("new-env");
  hold = false;
  pending.resolve();
  await refresh;
  assert.equal(view.content.querySelectorAll("input").includes(choice), false);
});

test("shell update checks an environment change even when a choice is already dirty", async (t) => {
  const view = await mountShellList(t, "#projects");
  const choice = new Element("input");
  Object.assign(choice, { type: "checkbox", checked: true, defaultChecked: false });
  view.content.append(choice);
  view.switchEnvironment("new-env");
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.equal(view.content.querySelectorAll("input").includes(choice), false);
});

test("manual Projects Refresh preserves an unsent choice and exposes explicit discard", async (t) => {
  const view = await mountShellList(t, "#projects");
  const choice = new Element("input");
  Object.assign(choice, { type: "checkbox", checked: true, defaultChecked: false });
  view.content.append(choice);
  await findControl(view.content, "Refresh").onclick();
  assert.ok(view.content.querySelectorAll("input").includes(choice));
  assert.equal(choice.checked, true);
  assert.equal(findControl(view.content, "Refresh and discard unsent edits").parent.hidden, false);
});

for (const route of ["", "#workspace", "#projects/project", "#providers", "#questions/project"]) test(
  `first ${route || "default Workspace"} bootstrap resumes once after a hidden persisted restore`,
  async t => {
    const first = Promise.withResolvers(), resume = Promise.withResolvers();
    let reads = 0, originalSignal;
    const v = await mountShellList(t, route, undefined, {
      strip: true, initialOnly: true,
      holdBootstrap(signal) {
        if (++reads === 1) { originalSignal = signal; return first.promise; }
        if (reads === 2) return resume.promise;
      },
    });
    try {
      assert.equal(reads, 1);
      v.events.get("pagehide")({ persisted: true });
      document.visibilityState = "hidden";
      v.events.get("visibilitychange")();
      first.resolve();
      await settle();
      v.events.get("pageshow")({ persisted: true });
      await v.tick(500);
      assert.equal(reads, 1);
      assert.equal(v.workspace.querySelector("iframe"), null);
      document.visibilityState = "visible";
      v.events.get("visibilitychange")();
      v.events.get("visibilitychange")();
      v.events.get("pageshow")({ persisted: true });
      await v.tick(500);
      assert.equal(reads, 2);
      assert.equal(originalSignal.aborted, true);
      resume.resolve();
      await settle();
      await v.tick(0);
      await v.tick(4000);
      assert.equal(reads, 2);
      const frame = v.workspace.querySelector("iframe");
      assert.ok(frame);
      assert.equal(frame.srcAssignments.length, 1);
      if (/^#(projects|questions)/.test(route)) {
        assert.equal(v.elements.get("#desk-projects").hidden, false);
        assert.match(v.text(v.elements.get("#desk-projects")), /Fixture project/);
        // A browser can deliver the initial open toggle after mounting the group.
        v.elements.get("#desk-projects").querySelector("details").emit("toggle");
        await v.tick(0);
        assert.equal(reads, 2);
      } else if (route === "#providers") {
        assert.equal(v.elements.get("#desk-providers").hidden, false);
      }
    } finally {
      first.resolve();
      resume.resolve();
      for (const key of ["projects", "providers"])
        if (!v.elements.get("#desk-" + key).hidden) v.elements.get("#" + key + "-toggle").onclick();
      await settle();
    }
  },
);

for (const start of ["#projects", "#play", "#inbox"])
for (const lateDenial of [false, true]) test(
  `Inbox navigation resumes once after a hidden persisted restore from ${start === "#inbox" ? "Play visited from Inbox" : start} (late ${lateDenial ? "denial" : "success"})`,
  async t => {
    const held = Promise.withResolvers();
    let reads = 0, hold = false, originalSignal, navigation;
    const v = await mountShellList(t, start, undefined, {
      strip: true,
      holdBootstrap(signal) {
        reads++;
        if (hold) { hold = false; originalSignal = signal; return held.promise; }
      },
    });
    try {
      if (start === "#inbox") {
        v.href.hash = "#play";
        await v.refresh();
      }
      await v.tick(0);
      const frame = v.workspace.querySelector("iframe");
      assert.ok(frame);
      const before = reads;
      v.href.hash = "#inbox";
      hold = true;
      navigation = v.refresh();
      await settle();
      assert.equal(reads, before + 1);
      v.events.get("pagehide")({ persisted: true });
      document.visibilityState = "hidden";
      v.events.get("visibilitychange")();
      held.resolve(lateDenial ? Response.json({ error: "Canceled navigation" }, { status: 403 }) : undefined);
      await navigation;
      await settle();
      v.events.get("pageshow")({ persisted: true });
      await v.tick(500);
      assert.equal(reads, before + 1);
      assert.equal(v.content.querySelector("ol"), null);
      assert.doesNotMatch(v.text(), /Owner desk access required/);
      document.visibilityState = "visible";
      v.events.get("visibilitychange")();
      await settle();
      await v.tick(500);
      await v.tick(4000);
      assert.equal(reads, before + 2);
      assert.equal(originalSignal.aborted, true);
      assert.equal(v.content.hidden, false);
      assert.equal(v.content.querySelector("h1").textContent, "Inbox");
      assert.match(v.text(v.content.querySelector("ol")), /Fixture thread/);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
    } finally {
      held.resolve();
      await navigation;
      const panel = v.elements.get("#desk-projects");
      if (!panel.hidden) v.elements.get("#projects-toggle").onclick();
    }
  },
);

test("legacy Projects resumes status polling after a hidden persisted restore", async t => {
  let statusReads = 0;
  const v = await mountShellList(t, "#projects/project", null, {
    getStatus() {
      statusReads++;
      return Response.json({ environmentId: "fixture", roles: [], host: { name: "fixture", history: [] } });
    },
  });
  await v.tick(15000);
  assert.equal(statusReads, 1);
  const draft = v.content.querySelector("input");
  draft.value = "Keep role draft";
  document.activeElement = draft;
  v.events.get("pagehide")({ persisted: true });
  document.visibilityState = "hidden";
  v.events.get("visibilitychange")();
  v.events.get("pageshow")({ persisted: true });
  await v.tick(15000);
  assert.equal(statusReads, 1);
  document.visibilityState = "visible";
  v.events.get("visibilitychange")();
  await v.tick(500);
  await v.tick(15000);
  assert.equal(statusReads, 2);
  assert.equal(v.content.querySelector("input"), draft);
  assert.equal(draft.value, "Keep role draft");
  assert.equal(document.activeElement, draft);
  document.activeElement = null;
});

test("legacy Questions does not retry status failures while hidden", async t => {
  let statusReads = 0, bootstraps = 0;
  const v = await mountShellList(t, "#questions/project", null, {
    holdBootstrap() { bootstraps++; },
    getStatus() { statusReads++; return Response.json({ error: "Fixture status failure" }, { status: 503 }); },
  });
  document.visibilityState = "hidden";
  v.events.get("visibilitychange")();
  const before = bootstraps;
  await v.tick(15000);
  assert.equal(statusReads, 0);
  assert.equal(bootstraps, before);
  document.visibilityState = "visible";
  v.events.get("visibilitychange")();
  await v.tick(500);
  assert.equal(bootstraps, before + 1);
  await v.tick(15000);
  assert.equal(statusReads, 1);
  assert.equal(bootstraps, before + 2);
});

for (const scenario of [
  "initially hidden", "late success", "late denial", "late denial after return",
  "persisted late success", "persisted late denial", "persisted late denial after return",
]) test(
  `first Inbox bootstrap stays suspended while hidden: ${scenario}`,
  async t => {
    const first = Promise.withResolvers(), resumed = Promise.withResolvers();
    const initiallyHidden = scenario === "initially hidden";
    const persisted = scenario.startsWith("persisted");
    const afterReturn = scenario.endsWith("after return");
    const denial = scenario.includes("denial");
    let reads = 0, firstSignal;
    const v = await mountShellList(t, "#inbox", undefined, {
      strip: true, initialOnly: true, initialVisibility: initiallyHidden ? "hidden" : "visible",
      holdBootstrap(signal) {
        reads++;
        if (!initiallyHidden && reads === 1) { firstSignal = signal; return first.promise; }
        if (reads === (initiallyHidden ? 1 : 2)) return resumed.promise;
      },
    });
    const visibility = state => {
      document.visibilityState = state;
      v.events.get("visibilitychange")();
    };
    const late = () => denial ? Response.json({ error: "Late initial denial" }, { status: 403 }) : undefined;
    try {
      assert.equal(reads, initiallyHidden ? 0 : 1);
      if (!initiallyHidden) {
        if (persisted) v.events.get("pagehide")({ persisted: true });
        visibility("hidden");
        if (!afterReturn) first.resolve(late());
      }
      await v.tick(500);
      await v.tick(4000);
      assert.equal(reads, initiallyHidden ? 0 : 1);
      assert.equal(v.content.querySelector("ol"), null);
      assert.equal(v.workspace.querySelector("iframe"), null);
      assert.doesNotMatch(v.text(), /Owner desk access required|Enter a pairing code/);
      if (persisted) {
        v.events.get("pageshow")({ persisted: true });
        await v.tick(500);
        assert.equal(reads, 1);
        assert.equal(v.content.querySelector("ol"), null);
      }
      if (!initiallyHidden) assert.equal(firstSignal.aborted, true);
      v.updateWorker({ title: "Freshly verified worker" });
      visibility("visible");
      visibility("visible");
      v.events.get("pageshow")({ persisted: true });
      await v.tick(500);
      assert.equal(reads, initiallyHidden ? 1 : 2);
      assert.equal(v.workspace.querySelector("iframe"), null);
      resumed.resolve();
      await settle();
      await settle();
      assert.match(v.text(v.content.querySelector("ol")), /Freshly verified worker/);
      const frame = v.workspace.querySelector("iframe");
      assert.ok(frame);
      if (afterReturn) first.resolve(late());
      await v.tick(4000);
      assert.equal(reads, initiallyHidden ? 1 : 2);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
      assert.doesNotMatch(v.text(), /Owner desk access required|Enter a pairing code/);
    } finally {
      first.resolve();
      resumed.resolve();
      await settle();
    }
  },
);

for (const scenario of ["hidden event", "queued timer", "in-flight denial while hidden", "in-flight denial after return", "focused draft", "same-sequence draft", "equal-sequence switch", "equal-sequence unpair"]) test(
  `Inbox suspends shell work while hidden and revalidates on return: ${scenario}`,
  async t => {
    const held = Promise.withResolvers();
    let bootstraps = 0, holdNext = false, readSignal;
    const v = await mountShellList(t, "#inbox", undefined, {
      strip: true,
      holdBootstrap(signal) {
        bootstraps++;
        if (holdNext) { holdNext = false; readSignal = signal; return held.promise; }
      },
    });
    const show = visible => {
      document.visibilityState = visible ? "visible" : "hidden";
      v.events.get("visibilitychange")();
    };
    const draft = v.content.querySelector("textarea"), frame = v.workspace.querySelector("iframe");
    const stream = v.sockets.find(s => s.sent.some(r => r.tag === "orchestration.subscribeShell"));
    const inboxName = () => v.content.querySelector("ol").querySelector("strong").textContent;
    try {
      assert.ok(stream && frame);
      const hasDraft = ["focused draft", "same-sequence draft", "equal-sequence switch", "equal-sequence unpair"].includes(scenario);
      if (hasDraft) {
        draft.value = "Keep this Inbox draft";
        document.activeElement = draft;
      }
      const beforeHide = bootstraps;
      const inFlight = scenario.startsWith("in-flight");
      if (scenario === "queued timer" || inFlight) {
        holdNext = inFlight;
        v.emit({ kind: "thread.updated", sequence: 2 });
        if (holdNext) {
          await v.tick(500);
          assert.equal(bootstraps, beforeHide + 1);
          assert.equal(readSignal.aborted, false);
        }
      }
      show(false);
      if (inFlight) assert.equal(readSignal.aborted, true);
      if (scenario === "in-flight denial while hidden") {
        held.resolve(Response.json({ error: "Late hidden denial" }, { status: 403 }));
      }
      if (!scenario.includes("sequence")) v.advance(2, false);
      if (scenario !== "same-sequence draft") v.updateWorker({ title: "Renamed while hidden" });
      if (scenario === "equal-sequence switch") v.switchEnvironment("other-environment");
      if (scenario === "equal-sequence unpair") v.setPaired(false);
      v.emit({ kind: "thread.updated", sequence: 2 });
      const whileHidden = bootstraps;
      await v.tick(500);
      await v.tick(4000);
      assert.equal(bootstraps, whileHidden);
      assert.equal(stream.closed, true);
      assert.equal(inboxName(), "Fixture thread");
      assert.equal(v.workspace.querySelector("iframe"), frame);
      show(true);
      await v.tick(500);
      await settle();
      assert.equal(bootstraps, whileHidden + 1);
      if (scenario === "in-flight denial after return") {
        held.resolve(Response.json({ error: "Late hidden denial" }, { status: 403 }));
        await settle();
        assert.doesNotMatch(v.text(), /Owner desk access required/);
      }
      if (scenario === "equal-sequence unpair") {
        assert.equal(v.workspace.querySelector("iframe"), null);
        assert.match(v.text(), /Enter a pairing code/);
      } else if (scenario === "equal-sequence switch") {
        assert.equal(inboxName(), "Renamed while hidden");
        assert.notEqual(v.content.querySelector("textarea"), draft);
        assert.notEqual(v.workspace.querySelector("iframe"), frame);
        assert.ok(v.workspace.querySelector("iframe"));
      } else {
        if (scenario.endsWith("draft")) {
          assert.equal(v.content.querySelector("textarea"), draft);
          assert.equal(draft.value, "Keep this Inbox draft");
          assert.equal(document.activeElement, draft);
          const pause = findControl(v.content, "Refresh and discard unsent edits").parent;
          assert.equal(pause.hidden, scenario === "same-sequence draft");
          if (scenario === "focused draft") {
            assert.equal(inboxName(), "Fixture thread");
            draft.value = "";
            document.activeElement = null;
            v.events.get("input")();
            await v.tick(500);
          }
        }
        assert.equal(inboxName(), scenario === "same-sequence draft" ? "Fixture thread" : "Renamed while hidden");
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
      }
      const settledReads = bootstraps;
      await v.tick(4000);
      assert.equal(bootstraps, settledReads);
    } finally {
      held.resolve();
      document.activeElement = null;
    }
  },
);

test("Inbox shows that updates are paused while a draft is kept and applies them after it is cleared", async (t) => {
  const view = await mountShellList(t, "#inbox");
  const draft = view.content.querySelector("textarea");
  assert.ok(draft);
  draft.value = "Unsent draft";
  view.advance(2, true);
  view.emit({ kind: "thread.removed", sequence: 2, location: "active" });
  await view.tick(500);
  assert.equal(view.content.querySelector("textarea"), draft);
  assert.equal(draft.value, "Unsent draft");
  assert.match(view.text(), /Fixture thread/);
  const force = findControl(view.content, "Refresh and discard unsent edits");
  assert.ok(force && !force.parent.hidden);
  assert.match(view.text(force.parent), /Updates paused/);
  assert.equal(findControl(view.content, "Refresh").hidden, true);

  draft.value = "";
  view.events.get("input")?.();
  await view.tick(500);
  assert.match(view.text(), /There are no threads yet/);
  assert.doesNotMatch(view.text(), /Fixture thread/);
  assert.equal(findControl(view.content, "Refresh and discard unsent edits").parent.hidden, true);
  view.href.hash = "#workspace";
  await view.refresh();
});


test("the Inbox force-refresh control discards the draft as labelled and applies the update", async (t) => {
  const view = await mountShellList(t, "#inbox");
  const draft = view.content.querySelector("textarea");
  draft.value = "Unsent draft";
  view.advance(2, true);
  view.emit({ kind: "thread.removed", sequence: 2, location: "active" });
  await view.tick(500);
  const force = findControl(view.content, "Refresh and discard unsent edits");
  assert.ok(force && !force.parent.hidden);
  assert.equal(view.content.querySelector("textarea"), draft);
  await force.onclick();
  assert.equal(view.content.querySelector("textarea"), null);
  assert.match(view.text(), /There are no threads yet/);
  assert.equal(findControl(view.content, "Refresh and discard unsent edits").parent.hidden, true);
  view.href.hash = "#workspace";
  await view.refresh();
});

test("the stylesheet keeps hidden elements hidden despite component display rules", () => {
  const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(css, /(?:^|})\s*\[hidden\]\s*\{[^}]*\bdisplay:\s*none\s*!important\s*;/);
});

async function mountNativeTimeout(t, fetchProjection) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const approval = { id: "request", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: approval };
  const started = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (route, options) => {
    if (route === "/desk/api/bootstrap") {
      return Response.json({
        paired: true,
        env: { environmentId: "fixture", orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles: [] },
        shell: { projects: [{ id: "project", title: "Project" }], threads: [thread] },
      });
    }
    if (route === "/api/auth/websocket-ticket/rpc") return Response.json({ ticket: "fixture" });
    assert.equal(route, "/api/orchestration/threads/worker");
    started.resolve();
    return fetchProjection(options.signal, { thread, runtimeRequests: [approval], turnItems: [] });
  });
  installProjectionSocket(t);
  const view = await mountQuestions(t);
  const rendering = view.refresh();
  await started.promise;
  await settle();
  return { ...view, rendering };
}

function nativeRetry(view) {
  const retry = findControl(view.content, "Retry Native T3 requests");
  assert.ok(retry);
  assert.equal(retry.hidden, false);
  assert.equal(retry.disabled, false);
  return retry;
}

function mockFetchAbort(t) {
  const abortBounds = new Set();
  t.mock.method(AbortSignal, "timeout", (ms) => {
    abortBounds.add(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("fetch aborted", "TimeoutError")), ms);
    return controller.signal;
  });
  const abortProjection = (signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return { abortBounds, abortProjection };
}

test("a hung native Questions load shows a timeout and Retry restores the approval row", async (t) => {
  const { abortBounds } = mockFetchAbort(t);
  const hungProjection = new Promise(() => {});
  const signals = [];
  let retrySucceeds = false;
  const view = await mountNativeTimeout(t, (signal, projection) => {
    signals.push(signal);
    return retrySucceeds ? Response.json({ projection }) : hungProjection;
  });
  assert.match(view.text(), /Native T3 requests Loading/);
  assert.deepEqual(abortBounds, new Set([DESK_FETCH_ABORT_MS]), "Desk fetch abort call-site bound");
  t.mock.timers.tick(DESK_FETCH_ABORT_MS);
  await settle();
  assert.ok(signals.length > 0 && signals.every((signal) => signal.aborted));
  assert.match(view.text(), /Native T3 requests Loading/);
  t.mock.timers.tick(NATIVE_QUESTIONS_DEADLINE_MS - DESK_FETCH_ABORT_MS);
  await settle();

  assert.match(view.text(), /Native T3 requests Unavailable/);
  assert.ok(view.text().includes(`Native T3 requests timed out after ${NATIVE_QUESTIONS_DEADLINE_MS / 1000} seconds.`));
  assert.doesNotMatch(view.text(), /Native T3 requests Loading/);
  await view.rendering;
  const retry = nativeRetry(view);
  retrySucceeds = true;
  await retry.onclick();
  assert.match(view.text(), /Native T3 requests 1 unresolved/);
  assert.match(view.text(), /Native approval/);
  assert.doesNotMatch(view.text(), /timed out/);
});

test("a fetch abort shows the thread error and keeps the unverified pending approval", async (t) => {
  const { abortBounds, abortProjection } = mockFetchAbort(t);
  const view = await mountNativeTimeout(t, abortProjection);
  assert.deepEqual(abortBounds, new Set([DESK_FETCH_ABORT_MS]), "Desk fetch abort call-site bound");
  t.mock.timers.tick(DESK_FETCH_ABORT_MS);
  await settle();

  assert.match(view.text(), /Native T3 requests Unavailable in part · 1 known/);
  assert.match(view.text(), /Worker: fetch aborted/);
  assert.match(view.text(), /Native approval/);
  assert.match(view.text(), /Request not verified/);
  assert.doesNotMatch(view.text(), /Native T3 requests timed out/);
  nativeRetry(view);
  await view.rendering;
});

test("a hung native Retry keeps the known approval and shows a partial timeout", async (t) => {
  const { abortBounds, abortProjection } = mockFetchAbort(t);
  const hungProjection = new Promise(() => {});
  let hang = false;
  const view = await mountNativeTimeout(t, (signal) =>
    hang ? hungProjection : abortProjection(signal),
  );
  assert.deepEqual(abortBounds, new Set([DESK_FETCH_ABORT_MS]), "Desk fetch abort call-site bound");
  t.mock.timers.tick(DESK_FETCH_ABORT_MS);
  await settle();
  assert.match(view.text(), /Native approval/);

  hang = true;
  const retry = nativeRetry(view).onclick();
  await settle();
  assert.match(view.text(), /Native T3 requests Loading/);
  t.mock.timers.tick(NATIVE_QUESTIONS_DEADLINE_MS);
  await settle();
  assert.match(view.text(), /Native T3 requests Unavailable in part · 1 known/);
  assert.ok(view.text().includes(`Native T3 requests timed out after ${NATIVE_QUESTIONS_DEADLINE_MS / 1000} seconds.`));
  assert.match(view.text(), /Native approval/);
  assert.match(view.text(), /Request not verified/);
  nativeRetry(view);
  await retry;
});

test("Projects resolves deferred coordinator input in the navigation without blocking the dashboard", async (t) => {
  const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const roles = [{ project: "project", role: "Coordinator", thread: "worker" }];
  const view = await mountShellList(t, "#projects", undefined, { roles, pendingRequest });
  await settle();
  assert.match(view.text(), /Fixture project/);
  assert.match(badgeText(view), /Questions \(1\+\)/);
});

test("Questions route resolves a deferred native request count", async (t) => {
  const pendingRequest = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const view = await mountShellList(t, "#questions/project", undefined, { pendingRequest });
  await settle();
  assert.match(badgeText(view), /Questions \(1\+\)/);
});

test("Projects badge includes unbound worker requests and marks failed verification as partial", async (t) => {
  const pendingRequest = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const view = await mountShellList(t, "#projects", undefined, {
    pendingRequest, getProjection: async () => { throw new Error("offline"); },
  });
  await settle();
  assert.match(badgeText(view), /Questions \(1\+\)/);
});

test("provider cards identify reported window scope and absent credits and windows", async (t) => {
  const providers = [{ instanceId: "codex", displayName: "Codex account", driver: "codex", usageLimits: {
    checkedAt: "2026-11-20T00:00:00Z", windows: [{ kind: "weekly", label: "Weekly", usedPercent: 12, modelIds: ["m1"] }],
  } }];
  const view = await mountShellList(t, "#projects", undefined, { providers });
  await settle();
  assert.doesNotMatch(view.text(), /Usage is reported for this provider account or instance; project attribution is unavailable/);
  assert.match(view.text(), /Reset credits not reported/);
  assert.match(view.text(), /Weekly: 12% used · models: m1/);
  assert.match(view.text(), /Hourly usage not reported/);
  assert.match(view.text(), /Monthly usage not reported/);
});

test("Gemini shows only reported T3 Antigravity Gemini quota and never a guessed prepaid balance", async t => {
  const checkedAt = "2026-11-26T00:00:00Z";
  const gemini = { id: "gemini-argon-weekly", label: "Gemini Argon · Weekly", usedPercent: 0,
    resetsAt: "2026-11-30T00:00:00Z" };
  let reported = true;
  const providers = () => [
    { instanceId: "antigravity", driver: "antigravity", displayName: "Fixture Antigravity", usageLimits: {
      checkedAt, ...(reported ? {} : { unavailable: { reason: "probeFailed" } }),
      windows: [gemini, { id: "3p-weekly", label: "Claude & GPT shared", usedPercent: 37 }],
    } },
    { instanceId: "disabled", driver: "antigravity", enabled: false, usageLimits: {
      checkedAt, windows: [{ ...gemini, label: "Disabled quota" }],
    } },
    { instanceId: "gemini-proxy", driver: "opencode", usageLimits: {
      checkedAt, windows: [{ ...gemini, label: "OpenCode Gemini quota" }],
    } },
  ];
  const view = await mountShellList(t, "#inbox", undefined, {
    strip: true,
    readProviderConfig: () => ({ environment: { environmentId: "fixture" }, providers: providers() }),
  });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const grid = view.elements.get("#desk-providers").children[0];
    assert.deepEqual([...grid.querySelectorAll("h3")].map(node => node.textContent),
      ["Claude", "Codex", "OpenCode Go", "Gemini"]);
    const card = [...grid.querySelectorAll("article")].at(-1);
    assert.match(view.text(card), /Open Google AI Studio/);
    assert.doesNotMatch(view.text(card), /\$\s?\d|Prepaid credit balance unavailable/);
    assert.match(view.text(card), /T3 Antigravity quota · Fixture Antigravity/);
    assert.match(view.text(card), /Gemini Argon · Weekly: 0% used · resets/);
    assert.match(view.text(card), /Last checked/);
    assert.doesNotMatch(view.text(card), /Claude & GPT shared|OpenCode Gemini quota|Disabled quota/);
    reported = false;
    await view.tick(60_000);
    assert.match(view.text(card), /T3 Antigravity reports no Gemini quota/);
    assert.doesNotMatch(view.text(card), /0% used|Last checked/);
  } finally {
    toggle.onclick();
  }
});

test("Gemini shows the live key state and the Gemini CLI's recorded usage", async t => {
  const usage = (requests, total) => ({ requests, input: total - 30, output: 10, cached: 400, thoughts: 20, total });
  let status = {
    key: { state: "working", serviceTier: "standard", checkedAt: "2026-11-26T16:35:30.899Z" },
    cli: { state: "recorded", day: usage(13, 224921), week: usage(40, 1224921), all: usage(40, 1224921),
      models: [{ model: "gemini-3.8-flash", ...usage(40, 1224921) }], lastActivityAt: "2026-11-26T15:30:50.394Z" },
  };
  const providers = [{ instanceId: "antigravity", driver: "antigravity", displayName: "Antigravity", enabled: true,
    auth: { status: "authenticated", type: "gemini-api-key" },
    usageLimits: { checkedAt: "2026-11-26T16:26:16.195Z", windows: [], unavailable: { reason: "unsupported" } } }];
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers,
    getGeminiStatus: () => Response.json({ environmentId: "fixture", usage: status }) });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    await settle();
    const card = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")].at(-1);
    const text = view.text(card);
    assert.match(text, /API key: working · standard tier · checked /);
    assert.doesNotMatch(text, /Usage recorded by the Gemini CLI on this host/);
    assert.match(text, new RegExp("Gemini CLI · Last 24 hours: " + (224921).toLocaleString() + " tokens · 13 requests"));
    assert.match(text, new RegExp("Gemini CLI · Last 7 days: " + (1224921).toLocaleString() + " tokens · 40 requests"));
    assert.match(text, /gemini-3\.8-flash: .* tokens · 40 requests \(7 days\)/);
    assert.match(text, /T3 Antigravity is signed in with a Gemini API key; T3 reports no quota for that sign-in/);
    assert.doesNotMatch(text, /unavailable|Partial|billed|\$\s?\d/);
    status = { key: { state: "out-of-credit", checkedAt: "2026-11-26T17:00:00Z" }, cli: { state: "unavailable" } };
    // A signed-out API-key instance, or one whose quota read failed, gets no sign-in claim.
    providers[0].auth = { status: "unauthenticated", type: "gemini-api-key" };
    await view.tick(60_000);
    await settle();
    assert.match(view.text(card), /API key: out of prepaid credit \(Google returned 402\)/);
    assert.match(view.text(card), /Gemini CLI usage unavailable: the desk could not read the configured CLI home/);
    assert.match(view.text(card), /T3 Antigravity reports no Gemini quota/);
    assert.doesNotMatch(view.text(card), /is signed in with a Gemini API key|No Gemini CLI requests recorded yet/);
    status = { key: { state: "working", checkedAt: "2026-11-26T17:05:00Z" },
      cli: { state: "recorded", partial: true, day: usage(0, 30), week: usage(2, 500), all: usage(2, 500), models: [], lastActivityAt: null } };
    providers[0].auth = { status: "authenticated", type: "gemini-api-key" };
    providers[0].usageLimits = { checkedAt: "2026-11-26T16:26:16.195Z", windows: [], unavailable: { reason: "probeFailed" } };
    await view.tick(60_000);
    await settle();
    assert.match(view.text(card), /Partial: some session logs were skipped or cut short, so these are minimums/);
    assert.match(view.text(card), /T3 Antigravity reports no Gemini quota/);
    assert.doesNotMatch(view.text(card), /is signed in with a Gemini API key/);
    status = { key: { state: "working" }, cli: { state: "recorded", partial: true, day: usage(0, 30), week: usage(0, 30), all: { ...usage(0, 30), requests: 0 }, models: [] } };
    await view.tick(60_000);
    await settle();
    assert.match(view.text(card), /No requests found in the logs that were read/);
    assert.doesNotMatch(view.text(card), /No Gemini CLI requests recorded yet/);
  } finally {
    toggle.onclick();
  }
});

test("Codex instances proven to be one signed-in account show as a single Codex entry", async t => {
  const usageLimits = { checkedAt: "2026-11-26T16:27:55Z", windows: [{ id: "primary", kind: "weekly", label: "Weekly", usedPercent: 100 }],
    resetCredits: { availableCount: 1 } };
  const account = { continuation: { groupKey: "codex:home:/fixture/.codex" }, enabled: true,
    auth: { status: "authenticated", type: "chatgpt", email: "owner@example.test", workspaceId: "w1" }, usageLimits };
  const noIdentity = { ...account, auth: { status: "authenticated", type: "chatgpt" } };
  const providers = [
    { instanceId: "pilot-codex-recall", driver: "codex", displayName: "Codex with Sheep Recall", ...account },
    { instanceId: "codex", driver: "codex", displayName: "Codex", ...account },
    { instanceId: "codex-other", driver: "codex", displayName: "Other Codex account", ...account,
      auth: { ...account.auth, email: "second@example.test" } },
    // Same group and sign-in type but no account identity: no evidence, so both stay.
    { instanceId: "codex-anon-a", driver: "codex", displayName: "Unidentified A", ...noIdentity },
    { instanceId: "codex-anon-b", driver: "codex", displayName: "Unidentified B", ...noIdentity },
    // Grouping is Codex-only: identical Claude entries are left alone.
    { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", ...account },
    { instanceId: "claude-second", driver: "claudeAgent", displayName: "Claude second", ...account },
  ];
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const cards = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")];
    const names = card => [...card.querySelectorAll("strong")].map(node => node.textContent);
    assert.deepEqual(names(cards[1]), ["Codex", "Other Codex account", "Unidentified A", "Unidentified B"]);
    assert.doesNotMatch(view.text(cards[1]), /Codex with Sheep Recall/);
    assert.equal(view.text(cards[1]).match(/1 reset credits/g).length, 4);
    assert.deepEqual(names(cards[0]), ["Claude", "Claude second"]);
  } finally {
    toggle.onclick();
  }
});

test("matched Codex accounts whose usage snapshots differ keep both rows", async t => {
  const auth = { status: "authenticated", type: "chatgpt", email: "owner@example.test", workspaceId: "w1" };
  const base = { driver: "codex", continuation: { groupKey: "codex:home:/fixture/.codex" }, enabled: true, auth };
  const week = usedPercent => ({ id: "primary", kind: "weekly", label: "Weekly", usedPercent });
  const providers = [
    // Both snapshots succeed but disagree: the built-in one lacks reset credits and a window.
    { ...base, instanceId: "codex", displayName: "Codex", usageLimits: { checkedAt: "2026-11-26T16:27:55Z", windows: [week(40)] } },
    { ...base, instanceId: "pilot-codex-recall", displayName: "Codex with Sheep Recall", usageLimits: { checkedAt: "2026-11-26T16:20:00Z",
      windows: [week(40), { id: "five_hour", kind: "session", label: "Session", usedPercent: 9 }], resetCredits: { availableCount: 2 } } },
    // Same data as the built-in apart from the check time: this one merges into it.
    { ...base, instanceId: "codex-copy", displayName: "Codex copy", usageLimits: { checkedAt: "2026-11-26T16:00:00Z", windows: [week(40)] } },
  ];
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const card = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")][1];
    assert.deepEqual([...card.querySelectorAll("strong")].map(node => node.textContent), ["Codex", "Codex with Sheep Recall"]);
    assert.match(view.text(card), /2 reset credits/);
    assert.match(view.text(card), /Session: 9% used/);
    assert.equal(view.text(card).match(/Weekly: 40% used/g).length, 2);
  } finally {
    toggle.onclick();
  }
});

test("a Codex snapshot marked unavailable that still carries data is never discarded", async t => {
  const auth = { status: "authenticated", type: "chatgpt", email: "owner@example.test", workspaceId: "w1" };
  const base = { driver: "codex", continuation: { groupKey: "codex:home:/fixture/.codex" }, enabled: true, auth };
  const week = usedPercent => ({ id: "primary", kind: "weekly", label: "Weekly", usedPercent });
  const stale = { checkedAt: "2026-11-26T16:20:00Z", unavailable: { reason: "probeFailed", message: "last read failed" },
    windows: [week(61)], resetCredits: { availableCount: 5 } };
  const providers = [
    // The built-in read succeeded with different figures; the other is marked unavailable but
    // still carries a window and reset credits, so both rows stay.
    { ...base, instanceId: "codex", displayName: "Codex", usageLimits: { checkedAt: "2026-11-26T16:27:55Z", windows: [week(40)] } },
    { ...base, instanceId: "pilot-codex-recall", displayName: "Codex with Sheep Recall", usageLimits: stale },
    // An entry with no usage snapshot merges; an empty unavailable snapshot differs, so it keeps its row.
    { ...base, instanceId: "codex-none", displayName: "Codex none" },
    { ...base, instanceId: "codex-empty", displayName: "Codex empty", usageLimits: { checkedAt: "2026-11-26T16:00:00Z", windows: [], unavailable: { reason: "unsupported" } } },
  ];
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const card = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")][1];
    assert.deepEqual([...card.querySelectorAll("strong")].map(node => node.textContent), ["Codex", "Codex with Sheep Recall", "Codex empty"]);
    assert.match(view.text(card), /unsupported/);
    assert.match(view.text(card), /Weekly: 40% used/);
    assert.match(view.text(card), /Weekly: 61% used/);
    assert.match(view.text(card), /5 reset credits/);
    assert.match(view.text(card), /last read failed/);
  } finally {
    toggle.onclick();
  }
});

test("a failed empty Codex snapshot and an unavailable one that carries data both stay", async t => {
  const auth = { status: "authenticated", type: "chatgpt", email: "owner@example.test", workspaceId: "w1" };
  const base = { driver: "codex", continuation: { groupKey: "codex:home:/fixture/.codex" }, enabled: true, auth };
  const providers = [
    { ...base, instanceId: "codex", displayName: "Codex", usageLimits: { checkedAt: "2026-11-26T16:27:55Z", windows: [], unavailable: { reason: "probeFailed" } } },
    { ...base, instanceId: "pilot-codex-recall", displayName: "Codex with Sheep Recall", usageLimits: { checkedAt: "2026-11-26T16:20:00Z",
      unavailable: { reason: "probeFailed" }, windows: [{ id: "primary", kind: "weekly", label: "Weekly", usedPercent: 61 }], resetCredits: { availableCount: 5 } } },
  ];
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const card = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")][1];
    assert.deepEqual([...card.querySelectorAll("strong")].map(node => node.textContent), ["Codex", "Codex with Sheep Recall"]);
    assert.match(view.text(card), /Weekly: 61% used/);
    assert.match(view.text(card), /5 reset credits/);
  } finally {
    toggle.onclick();
  }
});

test("a successful empty Codex snapshot keeps its freshness beside a failed empty one", async t => {
  const auth = { status: "authenticated", type: "chatgpt", email: "owner@example.test", workspaceId: "w1" };
  const base = { driver: "codex", continuation: { groupKey: "codex:home:/fixture/.codex" }, enabled: true, auth };
  const providers = [
    { ...base, instanceId: "codex", displayName: "Codex", usageLimits: { checkedAt: "2026-11-26T16:00:00Z", windows: [], unavailable: { reason: "probeFailed", message: "first failure" } } },
    { ...base, instanceId: "pilot-codex-recall", displayName: "Codex with Sheep Recall", usageLimits: { checkedAt: "2026-11-26T16:30:00Z", windows: [] } },
    { ...base, instanceId: "codex-third", displayName: "Codex third", usageLimits: { checkedAt: "2026-11-26T16:10:00Z", windows: [], unavailable: { reason: "timeout", message: "second failure" } } },
    // Identical to the successful read apart from an older check time: merges, and the newer time shows.
    { ...base, instanceId: "codex-older", displayName: "Codex older", usageLimits: { checkedAt: "2026-11-26T15:00:00Z", windows: [] } },
  ];
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const card = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")][1];
    assert.deepEqual([...card.querySelectorAll("strong")].map(node => node.textContent), ["Codex", "Codex with Sheep Recall", "Codex third"]);
    const text = view.text(card);
    assert.match(text, /Checked 2026-11-26T16:00:00Z · first failure/);
    assert.match(text, /Checked 2026-11-26T16:30:00Z(?! ·)/);
    assert.match(text, /Checked 2026-11-26T16:10:00Z · second failure/);
    assert.doesNotMatch(text, /15:00:00Z/);
  } finally {
    toggle.onclick();
  }
});

for (const [label, builtinUsage] of [["none", undefined],
  ["an unavailable read", { checkedAt: "2026-11-26T16:27:55Z", windows: [], unavailable: { reason: "probeFailed" } }]]) {
  test("a grouped Codex account keeps the instance that reports usage when the built-in has " + label, async t => {
    const auth = { status: "authenticated", type: "chatgpt", email: "owner@example.test", workspaceId: "w1" };
    const base = { driver: "codex", continuation: { groupKey: "codex:home:/fixture/.codex" }, enabled: true, auth };
    const reported = { checkedAt: "2026-11-26T16:27:55Z", windows: [{ id: "primary", kind: "weekly", label: "Weekly", usedPercent: 42 }],
      resetCredits: { availableCount: 3 } };
    const providers = [
      { ...base, instanceId: "codex", displayName: "Codex", ...(builtinUsage ? { usageLimits: builtinUsage } : {}) },
      { ...base, instanceId: "pilot-codex-recall", displayName: "Codex with Sheep Recall", usageLimits: reported },
    ];
    const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
    const toggle = view.elements.get("#providers-toggle");
    toggle.onclick();
    try {
      await view.tick(0);
      const card = [...view.elements.get("#desk-providers").children[0].querySelectorAll("article")][1];
      assert.match(view.text(card), /3 reset credits/);
      assert.match(view.text(card), /Weekly: 42% used/);
      assert.deepEqual([...card.querySelectorAll("strong")].map(node => node.textContent),
        builtinUsage ? ["Codex", "Codex with Sheep Recall"] : ["Codex with Sheep Recall"]);
      if (builtinUsage) assert.match(view.text(card), /probeFailed/);
    } finally {
      toggle.onclick();
    }
  });
}

test("Gemini distinguishes same-name Antigravity quota by instance", async t => {
  const checkedAt = "2026-11-26T00:00:00Z";
  const providers = [["antigravity-personal", 0], ["antigravity-work", 75]].map(([instanceId, usedPercent]) => ({
    instanceId, driver: "antigravity", displayName: "Antigravity", enabled: true, usageLimits: {
      checkedAt, windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPercent }],
    },
  }));
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, providers });
  const toggle = view.elements.get("#providers-toggle");
  toggle.onclick();
  try {
    await view.tick(0);
    const grid = view.elements.get("#desk-providers").children[0];
    const card = [...grid.querySelectorAll("article")].at(-1);
    const stamp = "Last checked " + new Date(checkedAt).toLocaleString();
    assert.deepEqual([...card.children].map(node => node.textContent), [
      "Gemini", "API key check not configured on this desk.", "Gemini CLI usage not configured on this desk.",
      "Open Google AI Studio",
      "T3 Antigravity quota · Antigravity (instance: antigravity-personal)",
      "Gemini · Weekly: 0% used", stamp,
      "T3 Antigravity quota · Antigravity (instance: antigravity-work)",
      "Gemini · Weekly: 75% used", stamp,
    ]);
  } finally {
    toggle.onclick();
  }
});

test("Codex balance expires between polls without losing reset credits and windows", async t => {
  const providers = [{ instanceId: "pilot-codex-recall", displayName: "Codex", driver: "codex", usageLimits: {
    checkedAt: "2026-11-20T00:00:00Z", resetCredits: { availableCount: 3 },
    windows: [{ kind: "weekly", label: "Weekly", usedPercent: 12 }],
  }}];
  const start = Date.now(), observedAt = new Date(start - 59_000).toISOString();
  const validUntil = new Date(start + 1000).toISOString();
  t.mock.method(Date, "now", () => start);
  let balanceReads = 0;
  const view = await mountShellList(t, "#projects", undefined, {
    providers, getCodexBalance: () => {
      balanceReads++;
      return Response.json({ environmentId: "fixture", usage: { state: "balance", balance: "0", observedAt, validUntil } });
    },
  });
  t.mock.timers.tick(0);
  await settle();
  assert.match(view.text(), /Codex credit balance: 0 credits · observed/);
  assert.doesNotMatch(view.text(), /Source: Codex app-server · desk host account for pilot-codex-recall/);
  assert.match(view.text(), /3 reset credits/);
  assert.match(view.text(), /Weekly: 12% used/);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(balanceReads, 1);
  assert.match(view.text(), /Codex credit balance: Stale · refresh needed/);
  assert.doesNotMatch(view.text(), /Codex credit balance: 0 credits/);
  assert.match(view.text(), /3 reset credits/);
});

test("Codex balance goes stale when its deadline crosses the first render", async t => {
  const start = Date.now(), observedAt = new Date(start - 59_999).toISOString();
  const validUntil = new Date(start + 1).toISOString();
  let balanceReads = 0, crossed = false;
  t.mock.method(Date, "now", () => {
    if (crossed) return start + 1;
    if (balanceReads && new Error().stack.includes("codexBalanceText")) crossed = true;
    return start;
  });
  const view = await mountShellList(t, "#projects", undefined, {
    providers: [{ instanceId: "pilot-codex-recall", driver: "codex", usageLimits: {
      checkedAt: observedAt, resetCredits: { availableCount: 3 },
      windows: [{ kind: "weekly", label: "Weekly", usedPercent: 12 }],
    }}],
    getCodexBalance: () => {
      balanceReads++;
      return Response.json({ environmentId: "fixture", usage: {
        state: "balance", balance: "700.25", observedAt, validUntil,
      } });
    },
  });
  t.mock.timers.tick(0);
  await settle();
  assert.ok(crossed, "the renderer reached the last millisecond of validity");
  assert.equal(balanceReads, 1);
  assert.match(view.text(), /3 reset credits/);
  assert.match(view.text(), /Weekly: 12% used/);
  assert.doesNotMatch(view.text(), /700\.25 credits/);
  assert.match(view.text(), /Codex credit balance: Stale · refresh needed/);
});

for (const configEnvironment of ["foreign", undefined]) {
  test(`Projects withholds provider data from a ${configEnvironment ? "different" : "missing"} environment`, async (t) => {
    const view = await mountShellList(t, "#projects/project", undefined, {
      readProviderConfig: () => ({
        environment: { environmentId: configEnvironment },
        providers: [{ instanceId: "codex", displayName: "Another account" }],
      }),
    });
    await settle();
    assert.doesNotMatch(view.text(), /Another account|Loading provider usage/);
    assert.match(view.text(), /Credits and usage limits unavailable/);
  });
}

for (const route of ["#questions/project", "#projects/project"]) {
  test(`${route} cannot publish a foreign native projection or count through a delayed ticket`, async (t) => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
    let hold = false, currentLabel = "Current environment prompt";
    const view = await mountShellList(t, route, undefined, {
      pendingRequest,
      getProjection: (projection) => Response.json({ projection: {
        ...projection,
        turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: currentLabel }] }],
      } }),
      holdTicket: () => {
        if (hold) { started.resolve(); return release.promise; }
      },
    });
    assert.match(view.text(), /Current environment prompt/);
    const projections = () => view.sockets.flatMap(socket => socket.sent)
      .filter(frame => frame.tag === "orchestration.getThreadProjection").length;
    const before = projections();
    hold = true;
    const refresh = findControl(view.content, "Refresh Questions").onclick();
    await Promise.race([started.promise, refresh]);
    currentLabel = "Foreign environment prompt";
    view.switchEnvironment("B");
    hold = false;
    release.resolve();
    await refresh;
    assert.equal(projections(), before);
    assert.doesNotMatch(view.text(), /Foreign environment prompt/);
    assert.match(view.text(), /Native T3 requests Unavailable/);
    assert.match(badgeText(view), /Questions \(1\+\)/);
    const stale = findControl(view.content, "Submit answer");
    assert.ok(!stale || stale.disabled);

    await view.refresh();
    await settle();
    assert.match(view.text(), /Foreign environment prompt/);
    assert.ok(projections() > before);
  });
}

test("global Questions replaces a draft on a verified thread project move", async (t) => {
  const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const view = await mountShellList(t, "#questions", undefined, {
    pendingRequest,
    getProjection: (projection) => Response.json({ projection: {
      ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }],
    } }),
  });
  const field = () => view.content.querySelectorAll("input").find(input => input.placeholder === "Your answer");
  const old = field(), oldSubmit = findControl(view.content, "Submit answer");
  old.value = "Old project draft";
  view.moveProject("replacement");
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.notEqual(field(), old);
  assert.equal(field().value, "");
  await oldSubmit.onclick();
  assert.ok(!view.sockets.flatMap(socket => socket.sent).some(frame => frame.payload?.type === "runtime-request.respond"));
});

test("Projects refuses foreign work and count sockets after tickets outlive the rendered environment", async (t) => {
  const gate = Promise.withResolvers();
  let held = true;
  const view = await mountShellList(t, "#projects/project", undefined, {
    holdTicket: () => held ? gate.promise : undefined,
    getWork: (tag, id, environment) => projectWorkPage(id, environment + " " + tag),
    getScopedPage: ({ projectId, state }) => projectWorkPage(projectId, state + " issue"),
    getGlobalWork: (environment) => ({
      entries: environment === "B" ? [decisionIssue(54, "Wrong environment decision")] : [],
      errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {},
    }),
  });
  view.switchEnvironment("B");
  held = false;
  gate.resolve();
  await settle();
  assert.doesNotMatch(view.text(), /B issues\.list|B pullRequests\.list|Wrong environment decision|\d+ open · \d+ closed/);
  assert.match(view.text(), /T3 environment changed or could not be verified/);
  assert.match(view.text(), /Open and closed issue totals unavailable/);
  assert.ok(!view.sockets.flatMap(socket => socket.sent).some(frame =>
    ["issues.list", "issues.detail", "pullRequests.list"].includes(frame.tag)));

  // An accepted bootstrap for B (with the same project ID and sequence)
  // starts fresh bound reads and allows B's own work to appear.
  await view.refresh();
  await settle();
  assert.match(view.text(), /B issues\.list/);
  assert.match(view.text(), /B pullRequests\.list/);
  assert.match(view.text(), /1 open · 1 closed/);
});

test("Projects never accepts a later count page from a different environment", async (t) => {
  const gate = Promise.withResolvers();
  let holdNext = false, observed = false;
  let view;
  const pendingView = mountShellList(t, "#projects/project", undefined, {
    holdTicket: () => {
      if (!holdNext) return;
      holdNext = false;
      observed = true;
      return gate.promise;
    },
    getWork: (tag, id) => projectWorkPage(id, tag),
    getGlobalWork: () => ({ entries: [], errors: [], trackers: [{ tracker: "github", configured: true }] }),
    getScopedPage: (payload) => {
      const page = { entries: [], errors: [], trackers: [{ tracker: "github", configured: true }] };
      if (payload.projectId !== "project" || payload.state !== "closed" || payload.cursors) return page;
      holdNext = true;
      return { ...page, nextCursors: { "fixture-repo": "second" } };
    },
  });
  view = await pendingView;
  assert.equal(observed, true);
  view.switchEnvironment("B");
  gate.resolve();
  await settle();
  assert.match(view.text(), /Open and closed issue totals unavailable/);
  assert.ok(!view.sockets.flatMap(socket => socket.sent).some(frame => frame.payload?.cursors?.["fixture-repo"] === "second"));
});

test("generic OpenCode exposes only its Go-specific windows in the Go card", async (t) => {
  const providers = [{ instanceId: "opencode", driver: "opencode", usageLimits: {
    checkedAt: "2026-11-20T00:00:00Z", windows: [
      { id: "go_weekly", kind: "weekly", label: "Go weekly", usedPercent: 43, providerIds: ["opencode-go"] },
      { id: "other", kind: "monthly", label: "Other", usedPercent: 9 },
    ],
  } }];
  const view = await mountShellList(t, "#projects", undefined, { providers });
  await settle();
  assert.match(view.text(), /Go weekly: 43% used · providers: opencode-go/);
  assert.doesNotMatch(view.text(), /Other: 9%/);
});

test("direct refresh cannot commit a bootstrap superseded by a shell signal before debounce", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, captureBoundaryAtStart: true, holdBootstrap: () => hold ? held.promise : undefined,
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
  });
  const submit = findControl(view.content, "Submit answer");
  const draft = view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer");
  draft.value = "keep";
  hold = true;
  const direct = view.refresh();
  await settle();
  assert.equal(submit.disabled, true, "direct boundary read disables the visible action");
  view.switchEnvironment("B");
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  hold = false;
  held.resolve();
  await direct;
  await settle();
  await submit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
  await view.tick(500);
  await settle();
  assert.equal(view.content.querySelectorAll("input").includes(draft), false, "successor boundary installs B");
});

test("a superseded route change renders the requested route after an equal-sequence snapshot", async (t) => {
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects", undefined, { holdBootstrap: () => hold ? held.promise : undefined });
  hold = true;
  view.href.hash = "#inbox";
  const direct = view.refresh();
  await settle();
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  hold = false;
  held.resolve();
  await direct;
  await view.tick(500);
  assert.match(view.text(), /Inbox/);
  assert.equal(view.content.querySelector("h1").textContent, "Inbox");
});

test("a superseded explicit discard completes after an equal-sequence snapshot", async (t) => {
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects", undefined, { holdBootstrap: () => hold ? held.promise : undefined });
  const choice = new Element("input");
  Object.assign(choice, { type: "checkbox", checked: true, defaultChecked: false });
  view.content.append(choice);
  hold = true;
  const direct = findControl(view.content, "Refresh and discard unsent edits").onclick();
  await settle();
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  hold = false;
  held.resolve();
  await direct;
  await view.tick(500);
  assert.equal(view.content.querySelectorAll("input").includes(choice), false);
});

test("a superseded direct bootstrap failure cannot replace the newer shell reconciliation", async (t) => {
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects", undefined, { holdBootstrap: () => hold ? held.promise : undefined });
  hold = true;
  const direct = view.refresh();
  await settle();
  view.switchEnvironment("B");
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  hold = false;
  held.reject(new Error("old request failed"));
  await direct;
  assert.doesNotMatch(view.text(), /Desk unavailable/);
  await view.tick(500);
  await settle();
  assert.match(view.text(), /Fixture project/);
});

test("missing or whitespace-only environment identity cannot render actionable controls", async (t) => {
  const request = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const view = await mountShellList(t, "#projects/project", undefined, { pendingRequest: request });
  const old = findControl(view.content, "Approve this request");
  view.switchEnvironment("  ");
  await view.refresh();
  assert.match(view.text(), /environment identity is unavailable/i);
  await old.onclick();
  assert.equal(view.approvalRequests.length, 0);
});

for (const code of [401, 403, 503]) {
  test(`latest status ${code} invalidates authority and schedules reconciliation`, async (t) => {
    const request = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
    const status = Promise.withResolvers();
    const view = await mountShellList(t, "#projects/project", undefined, { pendingRequest: request, getStatus: () => status.promise });
    const approve = findControl(view.content, "Approve this request");
    await view.tick(15000);
    status.resolve(Response.json({ error: "boundary unavailable" }, { status: code }));
    await settle();
    assert.equal(approve.disabled, true);
    assert.match(view.text(), /Environment not verified/);
    await approve.onclick();
    assert.equal(view.approvalRequests.length, 0);
    view.switchEnvironment("B");
    await view.tick(500);
    await settle();
    assert.equal(view.content.querySelectorAll("button").includes(approve), false);
  });
}

test("older failing status cannot invalidate a newer valid status", async (t) => {
  const request = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const queue = [first, second];
  const view = await mountShellList(t, "#projects/project", undefined, { pendingRequest: request, getStatus: () => queue.shift().promise });
  const approve = findControl(view.content, "Approve this request");
  await view.tick(15000);
  await view.tick(15000);
  second.resolve(Response.json({ environmentId: "fixture", roles: [], host: { name: "fixture", history: [] }, workspaceUsage: {} }));
  await settle();
  first.resolve(Response.json({ error: "old" }, { status: 401 }));
  await settle();
  assert.equal(approve.disabled, false);
});

test("a removed request card handler cannot revive when the same schema returns", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  let question = "Before?";
  const view = await mountShellList(t, "#projects/project", undefined, { pendingRequest: request,
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question }] }] } }),
  });
  const old = findControl(view.content, "Submit answer");
  view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer").value = "yes";
  question = "After?";
  await findControl(view.content, "Refresh Questions").onclick();
  question = "Before?";
  await findControl(view.content, "Refresh Questions").onclick();
  assert.notEqual(findControl(view.content, "Submit answer"), old);
  await old.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
});

test("shell invalidation supersedes a held boundary read before debounce and stays fail-closed", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, captureBoundaryAtStart: true,
    holdBootstrap: () => hold ? held.promise : undefined,
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
  });
  const submit = findControl(view.content, "Submit answer");
  const draft = view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer");
  draft.value = "keep";
  hold = true;
  const older = findControl(view.content, "Refresh").onclick();
  await settle();
  view.switchEnvironment("B");
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  assert.equal(submit.disabled, true);
  hold = false;
  held.resolve();
  await older;
  await settle();
  assert.equal(submit.disabled, true, "older finally cannot reauthorize before the new read begins");
  assert.equal(draft.value, "keep");
  await submit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
  await view.tick(500);
  await settle();
  assert.equal(view.content.querySelectorAll("input").includes(draft), false, "new B boundary replaces A controls");
});

test("a current foreign-environment status invalidates answers and schedules a boundary read", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const status = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, getStatus: () => status.promise,
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
  });
  const submit = findControl(view.content, "Submit answer");
  const draft = view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer");
  draft.value = "keep";
  view.switchEnvironment("B");
  await view.tick(15000);
  status.resolve(Response.json({ environmentId: "B", host: {}, workspaceUsage: {} }));
  await settle();
  assert.equal(submit.disabled, true);
  await submit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
  await view.tick(500);
  await settle();
  assert.equal(view.content.querySelectorAll("input").includes(draft), false);
});

test("failed boundary remains unverified through question retry and shell invalidation, then same-env recovery preserves draft", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  let fail = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, holdBootstrap: () => { if (fail) throw new Error("bootstrap offline"); },
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
  });
  const submit = findControl(view.content, "Submit answer");
  const draft = view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer");
  draft.value = "keep this";
  fail = true;
  await findControl(view.content, "Refresh").onclick();
  assert.equal(submit.disabled, true);
  await findControl(view.content, "Refresh Questions").onclick();
  assert.equal(submit.disabled, true);
  await submit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  await findControl(view.content, "Refresh Questions").onclick();
  assert.equal(submit.disabled, true);
  assert.equal(draft.value, "keep this");
  fail = false;
  await findControl(view.content, "Retry environment check").onclick();
  await settle();
  assert.equal(submit.disabled, false);
  assert.equal(draft.value, "keep this");
});

test("failed boundary followed by unpair or different environment cannot revive old handler", async (t) => {
  for (const change of ["unpair", "environment"]) {
    await t.test(change, async (t) => {
      const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
      let fail = false;
      const view = await mountShellList(t, "#projects/project", undefined, {
        pendingRequest: request, holdBootstrap: () => { if (fail) throw new Error("offline"); },
        getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
      });
      const oldSubmit = findControl(view.content, "Submit answer");
      view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer").value = "yes";
      fail = true;
      await findControl(view.content, "Refresh").onclick();
      await findControl(view.content, "Refresh Questions").onclick();
      assert.equal(oldSubmit.disabled, true);
      fail = false;
      if (change === "unpair") view.setPaired(false); else view.switchEnvironment("new-env");
      await findControl(view.content, "Retry environment check").onclick();
      await oldSubmit.onclick();
      assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
    });
  }
});

for (const order of ["old-first", "new-first"]) {
  test(`overlapping boundaries accept only newest snapshot (${order})`, async (t) => {
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    const holds = [first, second];
    let holding = false;
    let started = 0;
    const view = await mountShellList(t, "#projects/project", undefined, {
      holdBootstrap: () => holding ? (started++, holds.shift().promise) : undefined,
      getWork: (tag, id, env) => projectWorkPage(id, env + (tag === "issues.list" ? " issue" : " PR")),
    });
    const draft = new Element("input");
    Object.assign(draft, { type: "text", value: "draft", defaultValue: "" });
    view.content.append(draft);
    holding = true;
    const old = findControl(view.content, "Refresh").onclick();
    await settle();
    view.advance(2, false);
    view.emit({ kind: "thread.updated", sequence: 2 });
    await view.tick(500);
    assert.equal(started, 2);
    if (order === "old-first") {
      view.switchEnvironment("B"); first.resolve(); await old; await settle();
      assert.ok(view.content.querySelectorAll("input").includes(draft));
      view.switchEnvironment("C"); second.resolve(); await settle();
      assert.match(view.text(), /C issue.*C PR/);
      assert.equal(view.content.querySelectorAll("input").includes(draft), false);
    } else {
      second.resolve(); await settle();
      assert.ok(view.content.querySelectorAll("input").includes(draft));
      view.switchEnvironment("B"); first.resolve(); await old; await settle();
      assert.ok(view.content.querySelectorAll("input").includes(draft));
      assert.doesNotMatch(view.text(), /B issue|B PR/);
    }
  });
}

for (const capability of [undefined, { type: "not_resumable" }]) {
  test(`permission requires an actionable response capability: ${capability?.type || "missing"}`, async (t) => {
    const request = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: capability };
    const view = await mountShellList(t, "#projects/project", undefined, { pendingRequest: request });
    assert.equal(findControl(view.content, "Approve this request"), undefined);
    assert.equal(findControl(view.content, "Deny this request"), undefined);
    assert.match(view.text(), /Review approval in T3/);
    assert.equal(view.approvalRequests.length, 0);
  });
}

test("permission losing its capability cannot dispatch from a retained approval button", async (t) => {
  const request = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const held = Promise.withResolvers();
  let delay = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, getProjection: (projection) => delay ? held.promise : Response.json({ projection }),
  });
  const approve = findControl(view.content, "Approve this request");
  delay = true;
  const retry = findControl(view.content, "Refresh Questions").onclick();
  await settle();
  assert.equal(approve.disabled, true);
  held.resolve(Response.json({ projection: { thread: { id: "worker", projectId: "project" }, runtimeRequests: [{ ...request, responseCapability: { type: "not_resumable" } }], turnItems: [] } }));
  await retry;
  assert.equal(findControl(view.content, "Approve this request"), undefined);
  await approve.onclick();
  assert.equal(view.approvalRequests.length, 0);
});

test("a detached prior-environment answer handler cannot dispatch after replacement", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  let revoked = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, getProjection: (projection) => Response.json({ projection: {
      ...projection, runtimeRequests: [revoked ? { ...request, responseCapability: undefined } : request],
      turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }],
    } }),
  });
  const oldSubmit = findControl(view.content, "Submit answer");
  view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer").value = "yes";
  revoked = true;
  view.switchEnvironment("new-env");
  await view.refresh();
  await settle();
  await oldSubmit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
});

test("dirty native answer is invalidated immediately on shell change and keeps its draft when capability is revoked", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  let revoked = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, getProjection: (projection) => Response.json({ projection: {
      ...projection, runtimeRequests: [revoked ? { ...request, responseCapability: undefined } : request],
      turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }],
    } }),
  });
  const submit = findControl(view.content, "Submit answer");
  const draft = view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer");
  draft.value = "keep me";
  revoked = true;
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  assert.equal(submit.disabled, true);
  await view.tick(500);
  await settle();
  assert.equal(submit.disabled, true);
  assert.equal(draft.value, "keep me");
  await submit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
});

test("manual refresh disables old answer while a boundary read is pending", async (t) => {
  const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const held = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: request, holdBootstrap: () => hold ? held.promise : undefined,
    getProjection: (projection) => Response.json({ projection: { ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }] } }),
  });
  const submit = findControl(view.content, "Submit answer");
  view.content.querySelectorAll("input").find((input) => input.placeholder === "Your answer").value = "yes";
  hold = true;
  const refresh = findControl(view.content, "Refresh").onclick();
  await settle();
  assert.equal(submit.disabled, true);
  await submit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((frame) => frame.tag === "orchestration.dispatchCommand").length, 0);
  view.switchEnvironment("new-env");
  hold = false;
  held.resolve();
  await refresh;
});

test("a pending request that loses its response capability cannot dispatch from its old form", async (t) => {
  const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const held = Promise.withResolvers();
  let delay = false;
  const turnItems = [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }];
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest, getProjection: (projection) => delay ? held.promise : Response.json({ projection: { ...projection, turnItems } }),
  });
  const oldSubmit = findControl(view.content, "Submit answer");
  assert.ok(oldSubmit);
  delay = true;
  const retry = findControl(view.content, "Refresh Questions").onclick();
  await settle();
  assert.equal(oldSubmit.disabled, true);
  held.resolve(Response.json({ projection: { thread: { id: "worker", projectId: "project" }, runtimeRequests: [{ ...pendingRequest, responseCapability: undefined }], turnItems } }));
  await retry;
  assert.equal(findControl(view.content, "Submit answer"), oldSubmit);
  assert.equal(oldSubmit.disabled, true);
  assert.match(view.text(), /Answer in T3; your draft is preserved here/);
  await oldSubmit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((request) => request.tag === "orchestration.dispatchCommand").length, 0);
});

test("a changed field schema discards incompatible drafts, retains unchanged fields and cannot send the old form", async (t) => {
  const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const held = Promise.withResolvers();
  let delay = false;
  const original = [{ id: "same", question: "Same?" }, { id: "changed", question: "Before?" }];
  const updated = [original[0], { id: "changed", question: "After?" }];
  const projection = (thread, fields) => ({ thread, runtimeRequests: [pendingRequest], turnItems: [{ type: "user_input_request", requestId: "q", questions: fields }] });
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest, getProjection: (initial) => delay ? held.promise : Response.json({ projection: projection(initial.thread, original) }),
  });
  const oldSubmit = findControl(view.content, "Submit answer");
  const drafts = view.content.querySelectorAll("input").filter((input) => input.placeholder === "Your answer");
  drafts[0].value = "compatible";
  drafts[1].value = "obsolete";
  delay = true;
  const retry = findControl(view.content, "Refresh Questions").onclick();
  await settle();
  held.resolve(Response.json({ projection: projection({ id: "worker", projectId: "project" }, updated) }));
  await retry;
  const newDrafts = view.content.querySelectorAll("input").filter((input) => input.placeholder === "Your answer");
  assert.equal(newDrafts[0].value, "compatible");
  assert.equal(newDrafts[1].value, "");
  assert.match(view.text(), /After\?/);
  await oldSubmit.onclick();
  assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((request) => request.tag === "orchestration.dispatchCommand").length, 0);
});

test("native answer draft remains disabled through timed-out verification", async (t) => {
  const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const held = Promise.withResolvers();
  let delay = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest, getProjection: (projection) => {
      projection.turnItems = [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }];
      return delay ? held.promise : Response.json({ projection });
    },
  });
  const submit = findControl(view.content, "Submit answer");
  const draft = [...view.content.descendants()].find((node) => node.placeholder === "Your answer");
  draft.value = "keep this draft";
  delay = true;
  const retry = findControl(view.content, "Refresh Questions").onclick();
  await settle();
  assert.equal(submit.disabled, true);
  assert.equal(draft.value, "keep this draft");
  await view.tick(NATIVE_QUESTIONS_DEADLINE_MS);
  await retry;
  assert.equal(submit.disabled, true);
  assert.equal(draft.value, "keep this draft");
  held.resolve(Response.json({ projection: { thread: { id: "worker", projectId: "project" }, runtimeRequests: [], turnItems: [] } }));
});

test("native approval remains disabled through a pending and timed-out revalidation", async (t) => {
  const pendingRequest = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const held = Promise.withResolvers();
  let delay = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest, getProjection: (projection) => delay ? held.promise : Response.json({ projection }),
  });
  const approve = findControl(view.content, "Approve this request");
  assert.equal(approve.disabled, false);
  delay = true;
  const retry = findControl(view.content, "Refresh Questions").onclick();
  await settle();
  assert.equal(approve.disabled, true);
  await view.tick(NATIVE_QUESTIONS_DEADLINE_MS);
  await retry;
  assert.equal(approve.disabled, true);
  assert.match(view.text(), /Request not verified/);
  held.resolve(Response.json({ projection: { thread: { id: "worker", projectId: "project" }, runtimeRequests: [], turnItems: [] } }));
});

test("Projects keeps a known pending question visible but unverified while its refresh is delayed", async (t) => {
  const pendingRequest = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const held = Promise.withResolvers();
  let delay = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest, getProjection: (projection) => delay ? held.promise : Response.json({ projection }),
  });
  assert.match(view.text(), /Native approval/);
  try {
    delay = true;
    view.advance(2, false);
    view.emit({ kind: "thread.updated", sequence: 2 });
    await view.tick(500);
    assert.match(view.text(), /Request not verified.*Native approval/);
    assert.equal(findControl(view.content, "Approve this request"), undefined);
  } finally {
    held.resolve(Response.json({ projection: { thread: { id: "worker", projectId: "project" }, runtimeRequests: [], turnItems: [] } }));
    await settle();
  }
});

test("Projects renders small allocated workspace sizes without rounding them to zero", async (t) => {
  const view = await mountShellList(t, "#projects/project", undefined, {
    workspaceUsage: { pending: false, bytes: 16384, checkedAt: Date.now() },
  });
  assert.match(view.text(), /16\.0 KiB allocated/);
});

test("Projects reports an unavailable workspace measurement instead of perpetual calculation", async (t) => {
  const view = await mountShellList(t, "#projects/project");
  assert.match(view.text(), /Project size unavailable/);
  assert.doesNotMatch(view.text(), /Calculating workspace disk use/);
});

test("host status updates every same-root card and rejects out-of-order or foreign-environment replies", async (t) => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), foreign = Promise.withResolvers();
  const requests = [first, second, foreign];
  const root = "/workspace/fixture-root";
  const view = await mountShellList(t, "#projects", undefined, {
    getStatus: () => requests.shift().promise,
    workspaceUsage: { pending: false, bytes: 1024, checkedAt: Date.now() },
    extraProjects: [{ id: "p2", title: "Second", workspaceRoot: root, workspaceUsage: { pending: false, bytes: 1024, checkedAt: Date.now() } }],
  });
  const status = (env, bytes) => Response.json({ environmentId: env, roles: [], host: { name: "fixture", history: [] }, workspaceUsage: { [root]: { pending: false, bytes, checkedAt: Date.now() } } });
  await view.tick(15000);
  await view.tick(15000);
  second.resolve(status("fixture", 12288));
  await settle();
  assert.equal((view.text().match(/12\.0 KiB allocated/g) || []).length, 2);
  first.resolve(status("fixture", 4096));
  await settle();
  assert.equal((view.text().match(/12\.0 KiB allocated/g) || []).length, 2);
  await view.tick(15000);
  foreign.resolve(status("other", 888 * 1024));
  await settle();
  assert.doesNotMatch(view.text(), /888\.0 KiB/);
});

test("Projects host charts report actual sampled values", async (t) => {
  const view = await mountShellList(t, "#projects", undefined, {
    history: [{ time: Date.now(), cpu: 27, memory: 61 }],
  });
  const charts = view.content.querySelectorAll("svg");
  assert.deepEqual(charts.map((chart) => chart["aria-label"]), [
    "CPU, last 30 minutes. Latest 27.0 percent.",
    "Memory, last 30 minutes. Latest 61.0 percent.",
  ]);
});

test("the legacy Disk card labels the figure available, never free", async (t) => {
  const view = await mountShellList(t, "#projects", undefined, {
    disk: { free: 60 * 1024, total: 400 * 1024, sampledAt: Date.now() },
  });
  assert.match(view.text(), /60\.0 KiB available of 400\.0 KiB on \/ · sampled/);
  assert.doesNotMatch(view.text(), /KiB free of/);
});

test("Host details label the disk figure available, never free", async (t) => {
  const view = await laneMount(t, "#workspace/worker", {
    disk: { free: 60 * 1024, total: 400 * 1024, sampledAt: Date.now() }, strip: true,
  });
  view.elements.get("#host-toggle").onclick(); // open the host details
  const details = view.text(view.elements.get("#desk-host"));
  assert.match(details, /60\.0 KiB available of 400\.0 KiB on \//);
  assert.doesNotMatch(details, /KiB free of/);
});

test("Projects combines the owner sections in order and embeds existing question actions", async (t) => {
  const view = await mountShellList(t, "#projects/project");
  const summaries = view.content.querySelectorAll("summary").map((node) => node.textContent);
  assert.deepEqual(summaries, ["Host", "Providers", "Projects", "Fixture project", "Agents", "Disk", "Questions", "Memory", "Backlog"]);
  assert.ok(findControl(view.content, "Refresh Questions"));
  assert.ok(findControl(view.content, "Search"));
  assert.match(view.text(), /Open and closed issue totals unavailable/);
  assert.match(view.text(), /Filesystem space unavailable/);
});

test("Project Memory makes no recall reads on a shell render and searches each alias separately", async (t) => {
  const reads = [];
  const view = await mountShellList(t, "#projects/project", (path, body) => {
    reads.push({ path, body });
    return path.endsWith("/projects")
      ? { projects: [{ project: null, sessions: 17 }] }
      : { hits: [{ citation: "shared citation", chunk_id: 42, text: "Scoped passage" }] };
  });
  assert.match(view.text(), /Memory/);
  view.advance(2, false);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 2 } });
  await view.tick(500);
  assert.deepEqual(reads, []);

  const search = [...view.content.descendants()].find((node) => node.placeholder === "Search historical sessions");
  search.value = "approval";
  await findControl(view.content, "Search").onclick();
  assert.deepEqual(reads, [
    ...["Fixture project", "fixture-root", "fixture-repo"].map((project) => ({
      path: "/desk/api/memory/search", body: { query: "approval", limit: 20, project },
    })),
    { path: "/desk/api/memory/projects", body: { limit: 1 } },
  ]);
  assert.equal(view.text().match(/Scoped passage/g)?.length, 1);
  assert.equal([...view.content.descendants()].find((node) => node.textContent === "17 sessions with no project")?.href, "#memory");
  await findControl(view.content, "Search").onclick();
  assert.equal(reads.filter(({ path }) => path.endsWith("/projects")).length, 1);
});

test("retained Memory and Inbox routes keep the two tabs and mark Projects current", async (t) => {
  const view = await mountShellList(t, "#memory", (path) =>
    path.endsWith("/sessions") ? { sessions: [] } : {});
  assert.equal(view.content.querySelector("h1")?.textContent, "Memory");
  for (const route of ["#memory", "#inbox"]) {
    view.href.hash = route;
    await view.refresh();
    const tabs = view.nav.querySelectorAll("a");
    assert.deepEqual(tabs.map((tab) => tab.href), ["#projects", "#workspace"]);
    assert.deepEqual(tabs.filter((tab) => tab["aria-current"] === "page").map((tab) => tab.href), ["#projects"]);
  }
});

for (const role of [null, "Coordinator", "vp"]) {
  test("global project links and VP row links with binding " + (role ?? "absent"), async (t) => {
    const roles = role ? [{ project: "project", thread: "worker", role }] : [];
    const view = await mountShellList(t, "#projects", undefined, { roles });
    const globalLinks = () => view.content.querySelectorAll("a").filter((anchor) =>
      ["All threads", "Memory — all projects", "Questions audit", "Decisions"].includes(anchor.textContent));
    assert.deepEqual(globalLinks().map((anchor) => anchor.href), ["#memory", "#questions-audit", "#decisions", "#inbox"]);
    view.href.hash = "#projects/project";
    await view.refresh();
    assert.deepEqual(globalLinks().map((anchor) => anchor.href), role === "vp" ? ["#memory", "#questions-audit", "#decisions", "#inbox"] : []);
    if (role === "vp") assert.equal(globalLinks()[0].parent.querySelector("strong")?.textContent, "vp");
  });
}

test("Projects groups unbound threads with a count and Workspace links", async (t) => {
  const view = await mountShellList(t, "#projects", undefined, { unbound: true });
  const heading = view.content.querySelectorAll("h2").find((node) =>
    node.textContent === "Project not in this desk's project list (archived or removed)");
  assert.ok(heading);
  assert.match(view.text(heading.parent), /1 threads/);
  assert.deepEqual(heading.parent.querySelectorAll("a").map((anchor) => [anchor.textContent, anchor.href]),
    [["Fixture thread", "#workspace/worker"]]);
});

test("failed searches leave a persistent error and missing counts link to global Memory", async (t) => {
  let failure = "search";
  const view = await mountShellList(t, "#projects/project", (path) => {
    if (path.endsWith("/" + failure)) return Response.json({ error: "Recall offline" }, { status: 503 });
    return path.endsWith("/projects") ? { projects: [{ project: "named", sessions: 5 }] } : { hits: [] };
  });
  const search = findControl(view.content, "Search");
  const globalLink = () => view.content.querySelectorAll("a").find((anchor) => anchor.textContent === "Memory — all projects");
  await search.onclick();
  await view.tick(7000);
  assert.match(view.text(), /Memory search failed: Recall offline/);
  assert.equal(globalLink()?.href, "#memory");
  for (const mode of ["projects", "absent"]) {
    failure = mode;
    await search.onclick();
    assert.doesNotMatch(view.text(), /0 sessions with no project/);
    assert.equal(globalLink()?.href, "#memory");
  }
});
// ---- Per-request native approvals (issue #17) ----

async function mountApproval(t, { respond, options: offered, cardMissing = false, prompt = "Inspect this file", title, activityRoles = [], requestId = "request-1" } = {}) {
  const approval = { id: requestId, kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: approval };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (route, options = {}) => {
    calls.push({
      route,
      method: options.method || "GET",
      body: typeof options.body === "string" ? JSON.parse(options.body) : undefined,
    });
    if (route === "/desk/api/bootstrap")
      return Response.json({
        paired: true,
        env: { environmentId: "fixture", orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles: activityRoles },
        shell: { projects: [{ id: "project", title: "Project" }, { id: "home", title: "Approvals home" }],
          threads: [thread, { id: "approver", projectId: "home", title: "Approver" }] },
      });
    if (route === "/api/auth/websocket-ticket/rpc") return Response.json({ ticket: "fixture" });
    if (route === "/api/orchestration/threads/worker") {
      const request = { ...approval, nodeId: "explicit-node" };
      const card = { id: "explicit-card", type: "approval_request", threadId: thread.id, requestId: request.id,
        requestKind: request.kind, nodeId: request.nodeId, status: "waiting", updatedAt: createdAt, prompt, title, options: offered };
      return Response.json({ projection: { thread, runtimeRequests: [request], turnItems: cardMissing ? [] : [card] } });
    }
    if (route === "/desk/api/approval/activity") return Response.json({ sequence: 12 });
    if (route === "/desk/api/approval")
      return respond
        ? respond(calls.at(-1).body)
        : Response.json({ outcome: "accepted", auditId: 41, decision: calls.at(-1).body.decision, sequence: 12 });
    throw new Error("unexpected fetch: " + route);
  });
  installProjectionSocket(t);
  const view = await mountQuestions(t, "#questions");
  await view.refresh();
  const card = [...view.content.descendants()].find((node) => node.tag === "article");
  return { ...view, calls, card, approval, thread };
}

const approvalPosts = (view) =>
  view.calls.filter((call) => call.route === "/desk/api/approval");

test("the approval card offers per-request approve and deny, names the request and keeps the T3 fallback", async (t) => {
  const view = await mountApproval(t);
  assert.ok(view.card, "the approval card is rendered");
  assert.ok(findControl(view.card, "Approve this request"));
  assert.ok(findControl(view.card, "Deny this request"));
  assert.match(view.text(view.card), /Request request-1/);
  assert.match(view.text(view.card), /this request only/);
  const fallback = [...view.card.querySelectorAll("a")].find(
    (a) => a.textContent === "Review approval in T3",
  );
  assert.ok(fallback, "the T3 fallback stays");
  assert.equal(fallback.href, "#workspace/worker");
  assert.doesNotMatch(
    view.text(view.card).toLowerCase(),
    /session|always/,
    "no session- or always-wide control exists",
  );
  assert.deepEqual(approvalPosts(view), [], "nothing is sent by rendering");
});

test("owner approval shows the action and only the offered per-request decision", async (t) => {
  const view = await mountApproval(t, { options: [{ decision: "decline", label: "Deny this inspection", warning: "Inspection will stop." }] });
  assert.match(view.text(view.card), /Inspect this file/);
  assert.match(view.text(view.card), /Inspection will stop/);
  assert.equal(findControl(view.card, "Approve this request"), undefined);
  await findControl(view.card, "Deny this inspection").onclick();
  assert.equal(approvalPosts(view)[0].body.decision, "decline");
});

for (const [label, input] of [["empty choices", { options: [] }], ["unmatched card", { cardMissing: true }], ["no action details", { prompt: null }]]) {
  test(`owner approval opens Workspace when there are ${label}`, async (t) => {
    const view = await mountApproval(t, input);
    assert.equal(findControl(view.card, "Approve this request"), undefined);
    assert.equal(findControl(view.card, "Deny this request"), undefined);
    assert.match(view.text(view.card), /Review approval in T3/);
    assert.deepEqual(approvalPosts(view), []);
  });
}

test("owner approval opens Workspace when Muse provides only a placeholder", async (t) => {
  const options = [{ decision: "accept", label: "Allow" }, { decision: "decline", label: "Deny" }];
  const view = await mountApproval(t, { prompt: "Muse requests permission", options });
  assert.equal(findControl(view.card, "Allow"), undefined);
  assert.equal(findControl(view.card, "Deny"), undefined);
  assert.match(view.text(view.card), /Review approval in T3/);
  assert.deepEqual(approvalPosts(view), []);
});

test("owner approval shows native title when the prompt is absent", async (t) => {
  const view = await mountApproval(t, { prompt: null, title: "Read the fixture file" });
  assert.match(view.text(view.card), /Read the fixture file/);
  assert.ok(findControl(view.card, "Approve this request"));
  assert.ok(findControl(view.card, "Deny this request"));
});

test("pressing Approve sends one per-request accept for that request only", async (t) => {
  const view = await mountApproval(t);
  await findControl(view.card, "Approve this request").onclick();
  const posts = approvalPosts(view);
  assert.equal(posts.length, 1, "exactly one decision is sent");
  assert.match(posts[0].body.reviewedCard, /^[0-9a-f]{64}$/);
  const { reviewedCard, ...payload } = posts[0].body;
  assert.deepEqual(payload, {
    threadId: "worker",
    expectedProjectId: "project",
    requestId: "request-1",
    expectedEnvironmentId: "fixture",
    decision: "accept",
  });
  assert.equal(posts[0].method, "POST");
  assert.match(view.text(view.card), /Approved just now · audit 41/);
});

test("pressing Deny sends decline and never a session-wide grant", async (t) => {
  const view = await mountApproval(t);
  await findControl(view.card, "Deny this request").onclick();
  const posts = approvalPosts(view);
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.reviewedCard, /^[0-9a-f]{64}$/);
  const { reviewedCard, ...payload } = posts[0].body;
  assert.deepEqual(payload, {
    threadId: "worker",
    expectedProjectId: "project",
    requestId: "request-1",
    expectedEnvironmentId: "fixture",
    decision: "decline",
  });
  assert.match(view.text(view.card), /Denied just now · audit 41/);
});

test("a refused decision keeps the card and shows a persistent alert", async (t) => {
  const view = await mountApproval(t, {
    respond: () =>
      Response.json(
        { error: "That thread's project is outside the acting identity's project scope." },
        { status: 400 },
      ),
  });
  await findControl(view.card, "Approve this request").onclick();
  assert.match(
    view.text(view.card),
    /outside the acting identity's project scope/,
  );
  assert.ok(findControl(view.card, "Approve this request"), "the card and its controls stay");
  assert.doesNotMatch(view.text(view.card), /Approved just now/);
});

test("a reply without a dispatch sequence does not claim approval on the card", async (t) => {
  const view = await mountApproval(t, {
    respond: (body) =>
      Response.json({ outcome: "accepted", auditId: 41, decision: body.decision }),
  });
  await findControl(view.card, "Approve this request").onclick();
  assert.doesNotMatch(view.text(view.card), /Approved just now/);
  assert.match(view.text(view.card), /T3 did not confirm the decision/);
  assert.ok(
    findControl(view.card, "Approve this request"),
    "the card keeps its controls so the owner can retry or open T3",
  );
});

test("re-rendering Questions changes no pending approval and sends nothing", async (t) => {
  const view = await mountApproval(t);
  const before = view.text(view.card);
  await view.refresh();
  const again = [...view.content.descendants()].find((node) => node.tag === "article");
  assert.match(view.text(again), /Request request-1/);
  assert.ok(findControl(again, "Approve this request"));
  assert.equal(view.text(again), before, "the card is unchanged by a render");
  assert.deepEqual(approvalPosts(view), [], "a render never decides anything");
});
// ---- Inbox rows (issue #7, A + A') ----

async function mountInbox(t, threads, { projection = () => ({ messages: [] }), roles = [] } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [];
  const bounded = [];
  let reads = 0;
  let sequence = 1;
  let environmentId = "fixture";
  let view;
  const projects = [{ id: "project", title: "Fixture project" }];
  const activity = () => [reads, bounded.length, sockets.length, ...sockets.map((socket) => socket.sent.length)];
  guardRpcTeardown(t, { getView: () => view, sockets, activity });
  t.mock.method(globalThis, "fetch", async (route) => {
    reads++;
    if (route === "/api/auth/websocket-ticket/rpc")
      return Response.json({ ticket: "fixture" });
    if (route === "/desk/api/bootstrap")
      return Response.json({
        paired: true,
        env: { environmentId, orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles, host: { name: "fixture", load: 0, free: 1, total: 1 } },
        shell: { snapshotSequence: sequence, projects, threads },
      });
    const match = /^\/api\/orchestration\/threads\/([^/]+)$/.exec(route);
    if (match) {
      const id = decodeURIComponent(match[1]);
      bounded.push(id);
      return Response.json({ projection: { thread: threads.find(thread => thread.id === id), ...await projection(id) } });
    }
    throw new Error("unexpected fetch: " + route);
  });
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    sent = [];
    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(message) {
      const request = JSON.parse(message);
      this.sent.push(request);
      if (request.tag === "orchestration.getThreadProjection") {
        projectionExit(request).then((exit) => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }) }));
        return;
      }
      const reply = pullRequestsExit(request);
      if (reply) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(reply) }));
    }
    close() { this.closed = true; }
  };
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  view = await mountQuestions(t, "#inbox");
  await view.refresh();
  await settle();
  return {
    ...view,
    bounded,
    sockets,
    switchEnvironment(id) { environmentId = id; },
    advance(next) { sequence = next; },
    emit(item) {
      sockets.findLast(socket => socket.sent.some(frame => frame.tag === "orchestration.subscribeShell"))?.onmessage?.({
        data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [item] }),
      });
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

const inboxThread = (id, title, { minutes, updatedMinutes, role = "user", text, itemCount = 0 }) => ({
  id, projectId: "project", title, status: "idle", itemCount,
  updatedAt: new Date(Date.now() - updatedMinutes * 60000).toISOString(),
  latestVisibleMessage: {
    id: id + "-message", role, text,
    updatedAt: new Date(Date.now() - minutes * 60000).toISOString(),
  },
});

const inboxRows = (view) => view.content.querySelector("ol").children;

test("Inbox renders compact rows ordered by the latest visible message", async (t) => {
  const view = await mountInbox(t, [
    inboxThread("alpha", "Alpha thread", { minutes: 120, updatedMinutes: 1, text: "alpha body", itemCount: 4 }),
    inboxThread("beta", "Beta thread", { minutes: 5, updatedMinutes: 300, role: "assistant", text: "beta body", itemCount: 9 }),
  ]);
  const rows = inboxRows(view);
  assert.equal(rows.length, 2);
  // One sort key: latestVisibleMessage.updatedAt, not updatedAt (alpha's is newer).
  assert.match(view.text(rows[0]), /Beta thread/);
  assert.match(view.text(rows[1]), /Alpha thread/);
  const time = rows[0].querySelector("time");
  assert.match(time.getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
  assert.match(time.textContent, /5 min ago/);
  assert.equal(rows[0].querySelectorAll("time").length, 1, "one timestamp per row");
  assert.match(view.text(rows[0]), /assistant message/);
  assert.match(view.text(rows[1]), /user message/);
  assert.match(view.text(rows[0]), /beta body/);
  assert.ok(findControl(rows[0], "Messages (9)"));
  assert.match(view.text(rows[0]), /Open conversation/);
  // Rows are not per-thread fetches.
  assert.deepEqual(view.bounded, []);
});

test("Inbox reads a thread only when its drawer opens, and reuses it while open", async (t) => {
  const view = await mountInbox(
    t,
    [inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 })],
    { projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "hello there" }] }) },
  );
  assert.deepEqual(view.bounded, []);
  const row = inboxRows(view)[0];
  const toggle = findControl(row, "Messages (4)");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await toggle.onclick();
  await settle();
  assert.deepEqual(view.bounded, ["alpha"]);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.match(view.text(row), /hello there/);
  assert.equal(row.querySelector("section").hidden, false);
  // Close and reopen: one read per explicit open, never per render.
  await toggle.onclick();
  assert.equal(row.querySelector("section").hidden, true);
  assert.deepEqual(view.bounded, ["alpha"]);
  await toggle.onclick();
  await settle();
  assert.deepEqual(view.bounded, ["alpha", "alpha"]);
});

test("an open Inbox drawer survives a newer snapshot without a second read", async (t) => {
  const view = await mountInbox(
    t,
    [
      inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 }),
      inboxThread("beta", "Beta thread", { minutes: 6, updatedMinutes: 6, text: "beta body", itemCount: 2 }),
    ],
    { projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "kept message" }] }) },
  );
  await findControl(inboxRows(view)[0], "Messages (4)").onclick();
  await settle();
  assert.deepEqual(view.bounded, ["alpha"]);
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  const row = inboxRows(view)[0];
  assert.equal(row.querySelector("section").hidden, false);
  assert.equal(findControl(row, "Messages (4)").getAttribute("aria-expanded"), "true");
  assert.match(view.text(row), /kept message/);
  assert.deepEqual(view.bounded, ["alpha"]);
  // Leaving the Inbox and returning reattaches the drawer open from cache.
  view.href.hash = "#projects";
  await view.refresh();
  view.href.hash = "#inbox";
  await view.refresh();
  await settle();
  const back = inboxRows(view)[0];
  assert.equal(back.querySelector("section").hidden, false);
  assert.match(view.text(back), /kept message/);
  assert.deepEqual(view.bounded, ["alpha"], "returning to the Inbox issues no new read");
});

test("Inbox renders pasted t3-thread links and the sender strip, and names absent senders honestly", async (t) => {
  const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const view = await mountInbox(
    t,
    [inboxThread("beta", "Beta thread", { minutes: 1, updatedMinutes: 1, text: "last line", itemCount: 3 })],
    {
      roles: [{ project: "project", role: "Coordinator", thread: "alpha" }],
      projection: () => ({
        messages: [
          { id: "m1", role: "user", senderThreadId: "alpha", createdAt: at(30), text: "ping [Coordinator](t3-thread://v2/fixture/alpha)" },
          { id: "m2", role: "user", createdAt: at(20), text: "elsewhere [Other](t3-thread://v2/other/ghost)" },
          { id: "m3", role: "assistant", createdAt: at(10), text: "see [docs](https://example.test/x)" },
        ],
      }),
    },
  );
  await findControl(inboxRows(view)[0], "Messages (3)").onclick();
  await settle();
  const links = view.content.querySelectorAll("a");
  const related = links.find((a) => a.textContent === "Coordinator");
  assert.ok(related, "t3-thread link should render as a desk link");
  assert.equal(related.href, "#workspace/alpha");
  assert.equal(related.dataset.relatedThread, "alpha");
  assert.ok(links.some((a) => a.href === "https://example.test/x"));
  assert.ok(!links.some((a) => String(a.href).startsWith("t3-thread:")), "no inert scheme link");
  assert.ok(!links.some((a) => a.textContent === "Other"), "unknown environment thread stays text");
  assert.match(view.text(), /Sent by Coordinator/);
  assert.match(view.text(), /Coordinator/, "sender strip names the bound role");
  assert.match(view.text(), /unattributed/);
  assert.match(view.text(), /agent/);
  assert.match(view.text(), /UTC/);
});

test("quoting a drawer message pre-fills that thread's reply box and sends nothing", async (t) => {
  const view = await mountInbox(
    t,
    [inboxThread("beta", "Beta thread", { minutes: 1, updatedMinutes: 1, text: "last line", itemCount: 3 })],
    {
      roles: [{ project: "project", role: "Coordinator", thread: "alpha" }],
      projection: () => ({
        messages: [{ id: "m1", role: "user", senderThreadId: "alpha", createdAt: "2026-11-19T07:56:28.248Z", text: "the verdict body" }],
      }),
    },
  );
  const row = inboxRows(view)[0];
  await findControl(row, "Messages (3)").onclick();
  await settle();
  const replyBox = row.querySelector("textarea");
  replyBox.value = "my own draft";
  await findControl(row.querySelector("section"), "Quote").onclick();
  const boxes = view.content.querySelectorAll("textarea");
  assert.equal(boxes[0].value, "", "the top-level compose box is untouched");
  // Appended, not replaced: a quote must never destroy what the owner typed.
  assert.match(replyBox.value, /^my own draft\n\n> Coordinator, 2026-11-19 07:56:28 UTC: the verdict body/);
  assert.equal(row.querySelector("details").open, true);
  // The quote is a draft: the #31 guard pauses shell updates and says so.
  assert.match(view.text(), /Updates paused while you edit or have unsent changes/);
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.match(view.text(), /Updates paused while you edit or have unsent changes/);
  assert.deepEqual(view.bounded, ["beta"], "a paused view does not re-read or re-render");
  assert.match(row.querySelector("textarea").value, /my own draft[\s\S]*the verdict body/);
  assert.equal(
    view.sockets.filter((socket) => socket.sent.some((frame) => frame.tag === "orchestration.dispatchCommand")).length,
    0,
  );
  assert.equal(view.workspace.querySelector("iframe"), null, "the workspace iframe is not created by the Inbox");
});

test("a malformed pasted thread link degrades to text instead of blanking the drawer", async (t) => {
  const at = new Date(Date.now() - 5 * 60000).toISOString();
  const view = await mountInbox(
    t,
    [inboxThread("beta", "Beta thread", { minutes: 1, updatedMinutes: 1, text: "last line", itemCount: 3 })],
    {
      roles: [{ project: "project", role: "Coordinator", thread: "alpha" }],
      projection: () => ({
        messages: [{
          id: "m1", role: "user", createdAt: at,
          text: "broken [bad link](t3-thread://v2/fixture/%E0%A4%A) and good [Coordinator](t3-thread://v2/fixture/alpha)",
        }],
      }),
    },
  );
  await findControl(inboxRows(view)[0], "Messages (3)").onclick();
  await settle();
  const panel = inboxRows(view)[0].querySelector("section");
  // The drawer still renders: the message text, the good link, and the bad label as text.
  assert.match(view.text(panel).replace(/\s+/g, " "), /broken bad link and good Coordinator/);
  const links = panel.querySelectorAll("a");
  assert.ok(links.some((a) => a.textContent === "Coordinator" && a.href === "#workspace/alpha"));
  assert.ok(!links.some((a) => a.textContent === "bad link"), "a malformed link is not an anchor");
  // No inert scheme href leaked, and the drawer is not blank.
  assert.ok(!links.some((a) => String(a.href).startsWith("t3-thread:")));
  assert.ok(view.text(panel).trim().length > 0);
});

test("Inbox forgets a drawer when the shell drops its thread, and reopens it closed", async (t) => {
  const threads = [
    inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 }),
    inboxThread("beta", "Beta thread", { minutes: 6, updatedMinutes: 6, text: "beta body", itemCount: 2 }),
  ];
  const view = await mountInbox(t, threads, {
    projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "kept message" }] }),
  });
  await findControl(inboxRows(view)[0], "Messages (4)").onclick();
  await settle();
  assert.deepEqual(view.bounded, ["alpha"]);
  // The thread leaves the shell while the list stays alive.
  threads.splice(threads.findIndex((thread) => thread.id === "alpha"), 1);
  await view.refresh();
  assert.equal(inboxRows(view).length, 1);
  // It comes back: the row returns closed because the drawer entry was pruned.
  threads.push(inboxThread("alpha", "Alpha thread", { minutes: 1, updatedMinutes: 1, text: "alpha again", itemCount: 4 }));
  await view.refresh();
  const row = inboxRows(view).find((candidate) => /Alpha thread/.test(view.text(candidate)));
  assert.ok(row, "the returning thread has a row");
  assert.equal(row.querySelector("section").hidden, true, "the pruned drawer returns closed");
  assert.equal(findControl(row, "Messages (4)").getAttribute("aria-expanded"), "false");
  assert.deepEqual(view.bounded, ["alpha"], "no read for a row whose drawer was pruned");
});

test("an empty shell prunes its drawer, so a restored thread comes back closed", async (t) => {
  const threads = [
    inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 }),
  ];
  const view = await mountInbox(t, threads, {
    projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "kept message" }] }),
  });
  await findControl(inboxRows(view)[0], "Messages (4)").onclick();
  await settle();
  assert.deepEqual(view.bounded, ["alpha"]);
  // The shell drops its *last* thread, so the Inbox renders its empty state.
  threads.splice(0, threads.length);
  await view.refresh();
  assert.match(view.text(), /There are no threads yet/);
  // Restoring the thread must not restore a drawer: the prune ran on the empty shell.
  threads.push(inboxThread("alpha", "Alpha thread", { minutes: 1, updatedMinutes: 1, text: "alpha again", itemCount: 4 }));
  await view.refresh();
  const row = inboxRows(view)[0];
  assert.match(view.text(row), /Alpha thread/);
  assert.equal(row.querySelector("section").hidden, true, "the drawer returns closed");
  assert.equal(findControl(row, "Messages (4)").getAttribute("aria-expanded"), "false");
  assert.deepEqual(view.bounded, ["alpha"], "no fresh read on the restored row");
});

test("a drawer for a thread whose project is not in the project list survives a render", async (t) => {
  // A prune against the project list (or any filtered membership set) would drop
  // this drawer; only a prune against the full shell keeps it, which is what stops
  // a project switch from resetting open conversations.
  const threads = [
    inboxThread("orphan", "Orphan thread", { minutes: 5, updatedMinutes: 5, text: "orphan body", itemCount: 3 }),
    inboxThread("alpha", "Alpha thread", { minutes: 6, updatedMinutes: 6, text: "alpha body", itemCount: 2 }),
  ];
  threads[0].projectId = "removed";
  const view = await mountInbox(t, threads, {
    projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "kept message" }] }),
  });
  const orphan = inboxRows(view).find((row) => /Orphan thread/.test(view.text(row)));
  assert.ok(orphan, "the unbound thread still has a row");
  await findControl(orphan, "Messages (3)").onclick();
  await settle();
  assert.deepEqual(view.bounded, ["orphan"]);
  await view.refresh();
  const again = inboxRows(view).find((row) => /Orphan thread/.test(view.text(row)));
  assert.equal(again.querySelector("section").hidden, false, "the drawer is still open");
  assert.match(view.text(again), /kept message/);
  assert.deepEqual(view.bounded, ["orphan"], "no second read");
});

test("a drawer opened in one project survives a render of another and is still open on return", async (t) => {
  // The prune must use the full shell: a membership set filtered to the rendered
  // project (or to the project list) drops this drawer, and a project switch then
  // resets an open conversation.
  const threads = [
    inboxThread("orphan", "Orphan thread", { minutes: 5, updatedMinutes: 5, text: "orphan body", itemCount: 3 }),
    inboxThread("alpha", "Alpha thread", { minutes: 6, updatedMinutes: 6, text: "alpha body", itemCount: 2 }),
  ];
  threads[0].projectId = "removed";
  const view = await mountInbox(t, threads, {
    projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "kept message" }] }),
  });
  await findControl(inboxRows(view)[0], "Messages (3)").onclick();
  await settle();
  assert.deepEqual(view.bounded, ["orphan"]);
  // Render project "project" — the other project — then come back to the Inbox.
  view.href.hash = "#projects/project";
  await view.refresh();
  assert.match(view.text(), /Fixture project/);
  view.href.hash = "#inbox";
  await view.refresh();
  const back = inboxRows(view).find((row) => /Orphan thread/.test(view.text(row)));
  assert.ok(back, "the row is back");
  assert.equal(back.querySelector("section").hidden, false, "the drawer is still open");
  assert.match(view.text(back), /kept message/);
  assert.deepEqual(view.bounded, ["orphan"], "no second read");
});

test("an errored Inbox drawer does not retry itself on a newer snapshot", async (t) => {
  const view = await mountInbox(t, [inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 })], {
    projection: () => {
      throw new Error("projection offline");
    },
  });
  await findControl(inboxRows(view)[0], "Messages (4)").onclick();
  await settle();
  assert.deepEqual(view.bounded, ["alpha"]);
  assert.match(view.text(inboxRows(view)[0]), /projection offline/);
  assert.ok(findControl(inboxRows(view)[0], "Retry messages"));
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.deepEqual(view.bounded, ["alpha"], "a snapshot must not retry a failed drawer");
  assert.match(view.text(), /projection offline/);
  assert.ok(findControl(inboxRows(view)[0], "Retry messages"), "the owner still has the explicit retry");
});

function projectWorkPage(projectId, title, error) {
  return {
    entries: title ? [{ projectId, number: 7, title, url: "https://example.test/work/7" }] : [],
    errors: error ? [{ message: error }] : [],
    trackers: [{ tracker: "github", configured: true }],
    providers: [{ configured: true }],
  };
}

test("missing issue tracker coverage retains prior rows and reports unavailable", async (t) => {
  let missing = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    getWork(tag, id) {
      if (tag === "issues.list" && missing) return { entries: [], errors: [], trackers: [] };
      return projectWorkPage(id, tag === "issues.list" ? "Known issue" : "Known PR");
    },
  });
  assert.match(view.text(), /Known issue/);
  missing = true;
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.match(view.text(), /Issue tracker coverage unavailable/);
  assert.match(view.text(), /Known issue/);
});

test("missing PR provider coverage does not display a false empty result", async (t) => {
  const view = await mountShellList(t, "#projects/project", undefined, {
    getWork(tag, id) {
      if (tag === "pullRequests.list") return { entries: [], errors: [], providers: [] };
      return projectWorkPage(id, "Known issue");
    },
  });
  assert.match(view.text(), /Pull request provider coverage unavailable/);
});

test("Projects keeps issue and PR rows during a snapshot refresh and a failure, then replaces them on recovery", async (t) => {
  let phase = "initial";
  const response = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    getWork(tag, id) {
      if (phase === "pending") return response.promise;
      return projectWorkPage(id, phase === "initial" ?
        (tag === "issues.list" ? "Known issue" : "Known PR") : null);
    },
  });
  assert.match(view.text(), /Known issue.*Known PR/);
  try {
    phase = "pending";
    view.advance(2);
    view.emit({ kind: "thread.updated", sequence: 2 });
    await view.tick(500);
    assert.match(view.text(), /Refreshing issues and pull requests.*Known issue.*Known PR/);

    response.resolve(projectWorkPage("project", null, "Tracker temporarily unavailable"));
    await settle();
    assert.match(view.text(), /List may be stale.*Tracker temporarily unavailable.*Known issue.*Known PR/);
    assert.doesNotMatch(view.text(), /None open/);

    phase = "recovered";
    view.advance(3);
    view.emit({ kind: "thread.updated", sequence: 3 });
    await view.tick(500);
    assert.match(view.text(), /Issues None open.*Pull requests None open/);
    assert.doesNotMatch(view.text(), /Known issue|Known PR|List may be stale|Tracker temporarily unavailable/);
  } finally {
    response.resolve(projectWorkPage("project"));
    await settle();
  }
});

test("Projects discards older work responses and keeps each project's cached rows separate", async (t) => {
  let phase = "older";
  const older = Promise.withResolvers();
  const returning = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    getWork(tag, id) {
      if (id === "other") {
        const page = projectWorkPage(id, "Other project work");
        page.entries.push(...projectWorkPage("project", "Out-of-scope row").entries);
        return page;
      }
      if (phase === "older") return older.promise;
      if (phase === "returning") return returning.promise;
      return projectWorkPage(id, "Newest project work");
    },
  });
  try {
    phase = "newer";
    await view.refresh();
    await settle();
    assert.match(view.text(), /Newest project work/);

    older.resolve(projectWorkPage("project", "Obsolete project work"));
    await settle();

    view.href.hash = "#projects/other";
    await view.refresh();
    await settle();
    assert.match(view.text(), /Other project work/);
    assert.doesNotMatch(view.text(), /Newest project work|Obsolete project work|Out-of-scope row/);

    phase = "returning";
    view.href.hash = "#projects/project";
    await view.refresh();
    assert.match(view.text(), /Newest project work/);
    assert.doesNotMatch(view.text(), /Obsolete project work|Other project work/);
    await settle();
  } finally {
    older.resolve(projectWorkPage("project"));
    returning.resolve(projectWorkPage("project", "Newest project work"));
    await settle();
  }
});

test("Projects keeps cached rows visible while a snapshot waits on the global question count", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let refresh = false;
  const globalRead = Promise.withResolvers();
  const scopedRead = Promise.withResolvers();
  const empty = { entries: [], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} };
  let globalReads = 0;
  const view = await mountShellList(t, "#projects/project", undefined, {
    scopedDecisionPartial: true,
    getGlobalWork() {
      globalReads++;
      return refresh ? globalRead.promise : empty;
    },
    getWork(tag, id) {
      return refresh ? scopedRead.promise :
        projectWorkPage(id, tag === "issues.list" ? "Known issue" : "Known PR");
    },
  });
  assert.match(view.text(), /Known issue.*Known PR/);
  assert.equal(globalReads, 1);
  try {
    refresh = true;
    now += 16000;
    view.advance(2);
    view.emit({ kind: "thread.updated", sequence: 2 });
    await view.tick(500);
    assert.equal(globalReads, 2, "the unscoped read is pending");
    assert.match(view.text(), /Refreshing issues and pull requests.*Known issue.*Known PR/);
    globalRead.resolve({
      ...empty,
      entries: [{ tracker: "github", title: "[Owner decision] A decision", projectId: "project" }],
    });
    await settle();
    // A newer scoped issue listing is partial, so the older global result
    // cannot establish an exact count.
    assert.match(badgeText(view), /Questions \(1\+\)/);
    assert.match(view.text(), /Known issue.*Known PR/);
  } finally {
    globalRead.resolve(empty);
    scopedRead.resolve(projectWorkPage("project"));
    await settle();
  }
});

for (const oldCountCached of [false, true]) {
  test(`Projects isolates ${oldCountCached ? "cached" : "in-flight"} global counts across environments with the same project ID`, async (t) => {
    const oldRead = Promise.withResolvers();
    const newRead = Promise.withResolvers();
    const reads = [];
    const issue = (title) => ({ tracker: "github", title: "[Owner decision] " + title, projectId: "project" });
    const queue = (...entries) => ({ entries, errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
    const oldQueue = queue(issue("Old environment"));
    const view = await mountShellList(t, "#projects/project", undefined, {
      scopedDecisionPartial: true,
    getGlobalWork(environment) {
        reads.push(environment);
        return environment === "fixture"
          ? oldCountCached ? oldQueue : oldRead.promise
          : newRead.promise;
      },
      getWork(tag, id, environment) {
        return projectWorkPage(id, environment + (tag === "issues.list" ? " issue" : " PR"));
      },
    });
    try {
      assert.match(view.text(), /fixture issue.*fixture PR/);
      if (oldCountCached) assert.match(badgeText(view), /Questions \(1\+?\)/);
      view.switchEnvironment("new-env");
      await view.refresh();
      await settle();
      assert.match(view.text(), /new-env issue.*new-env PR/);
      assert.doesNotMatch(view.text(), /fixture issue|fixture PR/);
      assert.doesNotMatch(badgeText(view), /Questions \(1\+?\)/);
      assert.deepEqual(reads, ["fixture", "new-env"]);

      oldRead.resolve(oldQueue);
      await settle();
      assert.doesNotMatch(badgeText(view), /Questions \(1\+?\)/);
      await view.refresh();
      await settle();
      assert.deepEqual(reads, ["fixture", "new-env"], "old completion cannot clear the new pending read");
      assert.match(view.text(), /new-env issue.*new-env PR/);

      newRead.resolve(queue(issue("New one"), issue("New two")));
      await settle();
      assert.match(badgeText(view), /Questions \(2\+?\)/);
    } finally {
      oldRead.resolve(oldQueue);
      newRead.resolve(queue());
      await settle();
    }
  });
}

test("Projects revalidates an equal-sequence reconnect and refreshes only when the environment changes", async (t) => {
  const globalReads = [];
  const scopedReads = [];
  const view = await mountShellList(t, "#projects/project", undefined, {
    scopedDecisionPartial: true,
    getGlobalWork(environment) {
      globalReads.push(environment);
      return {
        entries: (environment === "fixture" ? ["A"] : ["B", "C"]).map((title) => ({
          tracker: "github", title: "[Owner decision] " + title, projectId: "project",
        })),
        errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {},
      };
    },
    getWork(tag, id, environment) {
      scopedReads.push(environment);
      return projectWorkPage(id, environment + (tag === "issues.list" ? " issue" : " PR"));
    },
  });
  const reconnect = async () => {
    const stream = view.sockets.findLast((socket) =>
      socket.sent.some((frame) => frame.tag === "orchestration.subscribeShell"));
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
  };
  assert.match(badgeText(view), /Questions \(1\+?\)/);
  assert.match(view.text(), /fixture issue.*fixture PR/);
  const originalCard = view.content.querySelector("article");
  await reconnect();
  assert.equal(view.content.querySelector("article"), originalCard);
  assert.deepEqual(globalReads, ["fixture"]);
  assert.deepEqual(scopedReads, ["fixture", "fixture"]);

  view.switchEnvironment("new-env");
  await reconnect();
  assert.match(badgeText(view), /Questions \(2\+?\)/);
  assert.match(view.text(), /new-env issue.*new-env PR/);
  assert.doesNotMatch(view.text(), /fixture issue|fixture PR/);
      assert.doesNotMatch(badgeText(view), /Questions \(1\+?\)/);
  assert.deepEqual(globalReads, ["fixture", "new-env"]);
  assert.deepEqual(scopedReads, ["fixture", "fixture", "new-env", "new-env"]);
});

async function reconnectProjectsShell(view, sequence) {
  const stream = view.sockets.findLast(socket => !socket.closed &&
    socket.sent.some(frame => frame.tag === "orchestration.subscribeShell"));
  assert.ok(stream);
  stream.onclose();
  await view.tick(1000);
  const reconnected = view.sockets.findLast(socket => !socket.closed &&
    socket.sent.some(frame => frame.tag === "orchestration.subscribeShell"));
  assert.ok(reconnected);
  assert.notEqual(reconnected, stream);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: sequence } });
  await view.tick(500);
  await view.tick(0);
  await settle();
}

test("embedded Projects revalidates a same-environment equal-sequence reconnect without reloading work", async t => {
  let bootstraps = 0, holding = false;
  const pending = Promise.withResolvers();
  const scoped = [], totals = [];
  const roles = [{ project: "project", role: "Coordinator", thread: "original" }];
  let v;
  t.after(() => {
    pending.resolve();
    document.activeElement = null;
    if (v && !v.elements.get("#desk-projects").hidden) v.elements.get("#projects-toggle").onclick();
  });
  v = await mountShellList(t, "#projects/project", undefined, {
    strip: true, roles, holdBootstrap() { bootstraps++; },
    getWork(tag, id) {
      scoped.push(tag);
      const title = tag === "issues.list" ? "issue" : "PR";
      return holding ? pending.promise.then(() => projectWorkPage(id, "Updated " + title))
        : projectWorkPage(id, "Cached " + title);
    },
    getScopedPage({ projectId, state }) {
      totals.push(state);
      const page = projectWorkPage(projectId, "Counted issue");
      return holding && state === "closed" ? pending.promise.then(() => ({ ...page, entries: [] })) : page;
    },
  });
  await v.tick(0);
  const panel = v.elements.get("#desk-projects"), iframe = v.workspace.querySelector("iframe");
  const issueLink = () => panel.querySelectorAll("a").find(link => link.textContent.includes("Cached issue"));
  const field = panel.querySelector("input");
  field.value = "Unsent role";
  document.activeElement = field;
  const before = { bootstraps, scoped: scoped.length, totals: totals.length, issueLink: issueLink() };
  assert.ok(before.issueLink);
  assert.match(v.text(panel), /1 open · 1 closed/);
  await reconnectProjectsShell(v, 1);
  assert.equal(bootstraps, before.bootstraps + 1);
  assert.equal(scoped.length, before.scoped, "an equal snapshot must not reload the cached rows");
  assert.equal(totals.length, before.totals, "an equal snapshot must not reload the counts");
  assert.equal(issueLink(), before.issueLink);
  assert.equal(document.activeElement, field);
  assert.equal(field.value, "Unsent role");
  assert.equal(v.workspace.querySelector("iframe"), iframe);
  assert.equal(iframe.srcAssignments.length, 1);

  holding = true;
  v.advance(2);
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(500);
  await v.tick(0);
  const workSockets = v.sockets.filter(socket => !socket.closed && socket.sent.some(frame =>
    frame.tag === "issues.list" || frame.tag === "pullRequests.list"));
  assert.ok(workSockets.length >= 3);
  const inFlight = [scoped.length, totals.length];
  await reconnectProjectsShell(v, 2);
  assert.deepEqual([scoped.length, totals.length], inFlight);
  assert.ok(workSockets.every(socket => !socket.closed), "same-environment verification keeps current work in flight");
  pending.resolve();
  await settle();
  assert.match(v.text(panel), /Updated issue.*Updated PR/);
  assert.match(v.text(panel), /1 open · 0 closed/);
  assert.equal(document.activeElement, field);

  const roleLink = href => panel.querySelectorAll("a").find(link => link.href === href);
  assert.ok(roleLink("#workspace/original"));
  roles[0] = { ...roles[0], thread: "replacement" };
  await reconnectProjectsShell(v, 2);
  assert.equal(roleLink("#workspace/original"), undefined);
  assert.ok(roleLink("#workspace/replacement"));
  assert.ok(scoped.length > inFlight[0], "an equal snapshot with changed roles must reload work");
  assert.equal(document.activeElement, field);
});

for (const release of ["during the reconnect debounce", "after reconnect verification"]) {
  test(`embedded Projects keeps the unresolved native question when a superseded poll completes ${release}`, async t => {
    const held = Promise.withResolvers();
    let view, holdNext = false, pollSignal, bootstraps = 0;
    const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
    t.after(() => {
      held.resolve();
      document.activeElement = null;
      if (view && !view.elements.get("#desk-projects").hidden) view.elements.get("#projects-toggle").onclick();
    });
    view = await mountShellList(t, "#projects/project", undefined, {
      strip: true, pendingRequest: request,
      holdBootstrap(signal) {
        bootstraps++;
        if (holdNext) {
          holdNext = false;
          pollSignal = signal;
          return held.promise;
        }
      },
      getProjection: projection => Response.json({ projection: { ...projection, turnItems: [
        { type: "user_input_request", requestId: request.id, questions: [{ id: "answer", question: "Proceed?" }] },
      ] } }),
    });
    await view.tick(0);
    await settle();
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    await view.tick(0);
    await settle();
    const panel = view.elements.get("#desk-projects");
    const frame = view.workspace.querySelector("iframe");
    assert.match(view.text(panel), /Native T3 requests 1 unresolved/);
    const field = panel.querySelectorAll("input").find(node => node.placeholder === "Your answer");
    assert.ok(field);
    const submit = findControl(panel, "Submit answer");
    assert.equal(submit.disabled, false);
    const projectionReads = () => view.sockets.flatMap(socket => socket.sent)
      .filter(frame => frame.tag === "orchestration.getThreadProjection").length;
    const beforeProjections = projectionReads();
    field.value = "Unsent answer";
    document.activeElement = field;
    holdNext = true;
    await view.tick(59_500);
    assert.ok(pollSignal, "the periodic Projects bootstrap must be held");
    assert.equal(pollSignal.aborted, false);
    assert.equal(submit.disabled, true);
    const before = bootstraps;
    const stream = view.sockets.findLast(socket => !socket.closed &&
      socket.sent.some(frame => frame.tag === "orchestration.subscribeShell"));
    assert.ok(stream);
    stream.onclose();
    await view.tick(1000);
    const replacement = view.sockets.findLast(socket => !socket.closed &&
      socket.sent.some(frame => frame.tag === "orchestration.subscribeShell"));
    assert.ok(replacement);
    assert.notEqual(replacement, stream);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(0);
    if (release === "during the reconnect debounce") {
      held.resolve();
      await settle();
    }
    assert.equal(bootstraps, before);
    await view.tick(500);
    await view.tick(0);
    assert.equal(bootstraps, before + 1);
    held.resolve();
    await settle();
    assert.match(view.text(panel), /Native T3 requests 1 unresolved/);
    assert.doesNotMatch(view.text(panel), /Native T3 requests Loading/);
    assert.equal(projectionReads(), beforeProjections);
    assert.equal(submit.disabled, false);
    assert.equal(panel.contains(field), true);
    assert.equal(field.value, "Unsent answer");
    assert.equal(document.activeElement, field);
    assert.equal(view.workspace.querySelector("iframe"), frame);
    assert.equal(frame.srcAssignments.length, 1);
  });
}

for (const suspend of ["closing Projects", "hiding the document"]) {
  test(`${suspend} aborts equal-sequence reconnect verification without publishing its late unpair`, async t => {
    const held = Promise.withResolvers();
    let view, holdNext = false, probeSignal, bootstraps = 0;
    t.after(() => {
      held.resolve();
      if (view && !view.elements.get("#desk-projects").hidden) view.elements.get("#projects-toggle").onclick();
    });
    view = await mountShellList(t, "#projects/project", undefined, {
      strip: true,
      holdBootstrap(signal) {
        bootstraps++;
        if (holdNext) {
          holdNext = false;
          probeSignal = signal;
          return held.promise;
        }
      },
    });
    await view.tick(0);
    const frame = view.workspace.querySelector("iframe");
    holdNext = true;
    await reconnectProjectsShell(view, 1);
    assert.equal(probeSignal?.aborted, false);
    if (suspend === "closing Projects") view.elements.get("#projects-toggle").onclick();
    else {
      document.visibilityState = "hidden";
      view.events.get("visibilitychange")();
    }
    assert.equal(probeSignal.aborted, true);
    const before = bootstraps;
    view.setPaired(false);
    held.resolve();
    await view.tick(60_000);
    await view.tick(0);
    assert.equal(bootstraps, before);
    assert.equal(view.workspace.querySelector("iframe"), frame);
    assert.equal(frame.srcAssignments.length, 1);
  });
}

for (const transition of ["reconnect", "bootstrap", "unpair"]) {
  test(`embedded Projects fences cached and held work/counts across an equal-sequence ${transition}`, async t => {
    let stage = "old";
    const old = Promise.withResolvers(), replacement = Promise.withResolvers();
    let v;
    t.after(() => {
      old.resolve();
      replacement.resolve();
      if (v && !v.elements.get("#desk-projects").hidden) v.elements.get("#projects-toggle").onclick();
    });
    v = await mountShellList(t, "#projects/project", undefined, {
      strip: true,
      getWork(tag, id) {
        const title = (stage === "held" ? "Late A" : stage === "new" ? "Environment B" : "Environment A") +
          (tag === "issues.list" ? " issue" : " PR");
        const page = projectWorkPage(id, title);
        if (stage === "held") return old.promise.then(() => page);
        if (stage === "new") return replacement.promise.then(() => page);
        return page;
      },
      getScopedPage({ projectId, state }) {
        const page = projectWorkPage(projectId, "Counted");
        if (stage === "held") return old.promise.then(() => ({ ...page, entries: [] }));
        if (stage === "new") return replacement.promise.then(() => state === "closed" ? { ...page, entries: [] } : page);
        return page;
      },
    });
    await v.tick(0);
    const panel = v.elements.get("#desk-projects");
    assert.match(v.text(panel), /Environment A issue.*Environment A PR/);
    assert.match(v.text(panel), /1 open · 1 closed/);
    stage = "held";
    v.advance(2);
    v.emit({ kind: "thread.updated", sequence: 2 });
    await v.tick(500);
    await v.tick(0);
    const before = v.workspace.querySelector("iframe");
    assert.match(v.text(panel), /Refreshing issues and pull requests.*Environment A issue/);

    stage = "new";
    if (transition === "unpair") v.setPaired(false);
    else {
      v.switchEnvironment("env-b");
      v.updateProject({ title: "Replacement project" });
      v.updateWorker({ title: "Replacement thread" });
    }
    if (transition === "bootstrap") await v.refresh();
    else await reconnectProjectsShell(v, 2);
    assert.doesNotMatch(v.text(panel), /Environment A|Late A|1 open · 1 closed|Fixture thread/);
    if (transition === "unpair") {
      assert.equal(v.workspace.querySelector("iframe"), null);
      assert.match(v.text(), /Connect to your desk/);
    } else {
      assert.notEqual(v.workspace.querySelector("iframe"), before);
      assert.match(v.text(panel), /Replacement project.*Replacement thread/);
    }
    old.resolve();
    await settle();
    assert.doesNotMatch(v.text(panel), /Environment A|Late A|1 open · 1 closed/);
    replacement.resolve();
    await settle();
    if (transition !== "unpair") {
      assert.match(v.text(panel), /Environment B issue.*Environment B PR/);
      assert.match(v.text(panel), /1 open · 0 closed/);
    }
  });
}

for (const transition of ["reconnect", "bootstrap", "unpair"]) {
  test(`Questions badge fences delayed old counts during an equal-sequence Projects ${transition}`, async t => {
    const old = Promise.withResolvers(), replacement = Promise.withResolvers();
    const request = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
    let stage = "initial", view;
    const globalReads = { initial: 0, old: 0, new: 0 };
    t.after(() => {
      old.resolve();
      replacement.resolve();
      if (view && !view.elements.get("#desk-projects").hidden) view.elements.get("#projects-toggle").onclick();
    });
    view = await mountShellList(t, "#projects/project", undefined, {
      strip: true, pendingRequest: request, secondWorker: true, secondProject: "other",
      extraProjects: [{ id: "other", title: "Other project" }],
      getProjection(projection) {
        const reading = stage;
        const globalOnly = projection.thread.id === "worker2";
        if (globalOnly) globalReads[reading]++;
        const requests = globalOnly && reading === "new"
          ? [request, { ...request, id: "q2" }]
          : [request];
        const make = () => Response.json({ projection: { ...projection, runtimeRequests: requests,
          turnItems: requests.map(({ id }) => ({ type: "user_input_request", requestId: id,
            questions: [{ id: "answer", question: "Proceed?" }] })),
        } });
        return globalOnly && reading !== "initial" ? (reading === "old" ? old : replacement).promise.then(make) : make();
      },
    });
    const badge = () => badgeText(view);
    await view.tick(0);
    await settle();
    assert.match(badge(), /Questions \(2\+\)/);
    stage = "old";
    await view.refresh();
    await view.tick(0);
    assert.ok(globalReads.old > 0, "a previous-environment global projection must still be in flight");
    assert.match(badge(), /Questions \(…\)/);

    stage = "new";
    if (transition === "unpair") view.setPaired(false);
    else {
      view.switchEnvironment("env-b");
      view.updateProject({ title: "Environment B project" });
      view.updateWorker({ title: "Environment B worker" });
    }
    if (transition === "bootstrap") { await view.refresh(); await view.tick(0); }
    else await reconnectProjectsShell(view, 1);

    if (transition === "unpair") {
      assert.match(view.text(), /Connect to your desk/);
      assert.equal(view.workspace.querySelector("iframe"), null);
    } else {
      assert.match(view.text(view.elements.get("#desk-projects")), /Environment B project/);
      assert.match(badge(), /Questions \(…\)/, "replacement count is still held");
      assert.equal(globalReads.new, 1, "start one global projection for the replacement environment");
      if (transition === "reconnect") {
        const iframe = view.workspace.querySelector("iframe");
        await reconnectProjectsShell(view, 1);
        assert.equal(view.workspace.querySelector("iframe"), iframe);
        assert.equal(globalReads.new, 1, "same-environment verification must reuse the current global read");
        assert.match(badge(), /Questions \(…\)/);
      }
    }

    old.resolve();
    await settle();
    if (transition === "unpair") {
      assert.doesNotMatch(badge(), /Questions \(/);
      assert.equal(globalReads.new, 0);
    } else {
      assert.match(badge(), /Questions \(…\)/, "the old response cannot settle the new badge");
      replacement.resolve();
      await settle();
      assert.match(badge(), /Questions \(3\+\)/);
      if (transition === "reconnect") {
        await reconnectProjectsShell(view, 1);
        assert.equal(globalReads.new, 1, "an unchanged reconnect must keep settled coverage");
        assert.match(badge(), /Questions \(3\+\)/);
      }
    }
  });
}

test("an embedded Projects reconnect with a rejected ticket promptly revalidates unpair", async t => {
  let denied = false;
  let v;
  t.after(() => {
    if (v && !v.elements.get("#desk-projects").hidden) v.elements.get("#projects-toggle").onclick();
  });
  v = await mountShellList(t, "#projects/project", undefined, {
    strip: true, holdTicket() { if (denied) return Response.json({ error: "Unpaired" }, { status: 401 }); },
  });
  await v.tick(0);
  const stream = v.sockets.findLast(socket => !socket.closed &&
    socket.sent.some(frame => frame.tag === "orchestration.subscribeShell"));
  assert.ok(stream);
  assert.ok(v.workspace.querySelector("iframe"));
  denied = true;
  v.setPaired(false);
  stream.onclose();
  await v.tick(1000);
  await v.tick(500);
  await settle();
  assert.match(v.text(), /Connect to your desk/);
  assert.equal(v.workspace.querySelector("iframe"), null);
  assert.equal(v.elements.get("#desk-projects").children.length, 0);
});

test("independent review: complete A absence with B offline allows A reopen",async t=>{
 const v=await mountDecisionAnswer(t,{route:"#questions",otherOffline:true});
 await findControl(v.content,"Submit answer").onclick();
 assert.equal(v.card("Decision answer"),undefined);
 v.issues.splice(0);
 await findControl(v.content,"Refresh Questions").onclick();
 v.issues.push(v.issue);
 await findControl(v.content,"Refresh Questions").onclick();
 assert.ok(v.card("Decision answer"),v.text());
});
test("independent review: old count carrying q after newer nested absence",async t=>{
 const q={id:"q",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}};
 const gate=Promise.withResolvers(); let active=false,reads=0;
 const v=await mountShellList(t,"#projects/project",undefined,{
  pendingRequest:q,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getProjection:async p=>{
   let rs=[q]; if(active){ if(++reads===1) await gate.promise; else rs=[]; }
   return Response.json({projection:{...p,runtimeRequests:rs,turnItems:[{type:"user_input_request",requestId:"q",questions:[{id:"a",question:"Question one?"}]}]}});
  }});
 v.content.querySelectorAll("input").find(f=>f.placeholder==="Your answer").value="yes";
 active=true;
 const submit=findControl(v.content,"Submit answer").onclick();
 await settle(); await settle();
 assert.equal(reads,2); assert.doesNotMatch(v.text(),/Question one\?/);
 gate.resolve(); await submit; await settle(); await settle();
 assert.doesNotMatch(badgeText(v),/Questions \(1/);
});
test("independent review: older global page cannot republish a decision after scoped confirmed absence",async t=>{
 const old=Promise.withResolvers(), held=Promise.withResolvers(); let reads=0;
 const issue={...decisionIssue(1,"Closed decision"),viewer:"owner"};
 const page={entries:[issue],errors:[],trackers:[{tracker:"github",configured:true}],nextCursors:{}};
 const v=await mountShellList(t,"#projects/project",undefined,{roles:[{project:"project",role:"Coordinator",thread:"original"}],decisionFixture:issue,getWork:(tag,id)=>projectWorkPage(id,tag),getGlobalWork:()=>++reads===1?old.promise:held.promise});
 await findControl(v.content,"Review decision").onclick();v.content.querySelector("textarea").value="yes";
 await findControl(v.content,"Submit answer").onclick();await settle();
 assert.equal(reads,2);
 issue.omitFromList=true;
 await findControl(v.content,"Refresh Questions").onclick();
 assert.doesNotMatch(v.text(),/Closed decision/);
 held.resolve(page);old.resolve(page);await settle();await settle();
 assert.match(badgeText(v),/Questions \(0\)/);
});

test("independent cross-writer older count after newer scoped absence",async t=>{
 const q={id:"q",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}}, q2={...q,id:"q2"};
 let after=false, n=0;
 const old=Promise.withResolvers();
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getWork:projectWorkPage,getProjection:async p=>{
 const idx=after?++n:0, requests=idx===0?[q]:idx===1?[q,q2]:[q2];
 if(idx===1)await old.promise;
 return Response.json({projection:{...p,runtimeRequests:requests,turnItems:requests.map(x=>({type:"user_input_request",requestId:x.id,questions:[{id:"answer",question:"Prompt "+x.id+"?"}]}))}});
 }});
 v.content.querySelectorAll("input").find(x=>x.placeholder==="Your answer").value="yes";
 after=true;v.setPending(q2);
 await findControl(v.content,"Submit answer").onclick(); await settle();
 assert.equal(n,2);assert.match(v.text(),/Prompt q2/);assert.doesNotMatch(v.text(),/Prompt q\?/);
 old.resolve();await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
});

test("scoped mixed native failures keep unique counts and recover", async (t) => {
  const q = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  let offline = false;
  const v = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: q, secondWorker: true, getWork: projectWorkPage,
    getProjection(p) {
      if (offline && p.thread.id === "worker2") throw Error("offline");
      return Response.json({ projection: p });
    },
  });
  assert.match(badgeText(v), /Questions \(2\)/);
  offline = true;
  for (let i = 0; i < 3; i++) {
    await findControl(v.content, "Refresh Questions").onclick();
    assert.match(v.text(), /offline/);
    assert.match(badgeText(v), /Questions \(2\+\)/);
  }
  offline = false;
  await findControl(v.content, "Refresh Questions").onclick();
  assert.match(badgeText(v), /Questions \(2\)/);
});

test("audit newer scoped timeout survives delayed older count", async (t) => {
  const old = Promise.withResolvers(), hung = Promise.withResolvers();
  const oldStarted = Promise.withResolvers(), newStarted = Promise.withResolvers();
  const q = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  let phase = "initial";
  const v = await mountShellList(t, "#projects/project", undefined, {
    pendingRequest: q, secondWorker: true, getWork: projectWorkPage,
    getProjection: async (p) => {
      if (p.thread.id === "worker2" && phase === "old") {
        phase = "waiting"; oldStarted.resolve(); await old.promise;
      } else if (p.thread.id === "worker2" && phase === "new") {
        phase = "held"; newStarted.resolve(); await hung.promise;
      }
      return Response.json({ projection: p });
    },
  });
  try {
    phase = "old";
    v.advance(2, false);
    v.emit({ kind: "thread.updated", sequence: 2 });
    await v.tick(500);
    await oldStarted.promise;
    phase = "new";
    const retry = findControl(v.content, "Refresh Questions").onclick();
    await newStarted.promise;
    await v.tick(NATIVE_QUESTIONS_DEADLINE_MS + 1);
    await retry;
    assert.match(v.text(), /timed out/);
    old.resolve(); await settle(); await settle();
    assert.match(badgeText(v), /Questions \(2\+\)/);
  } finally {
    old.resolve(); hung.resolve();
  }
});
test("audit cleared shell request leaves no phantom coverage error", async t=>{
 const q={id:"q",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 let fail=false;
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,secondWorker:true,getWork:projectWorkPage,getProjection(p){
   if(fail && p.thread.id==="worker2") throw Error("offline");
   return Response.json({projection:p});
 }});
 fail=true; await findControl(v.content,"Refresh Questions").onclick();
 assert.match(badgeText(v),/Questions \(2\+\)/);
 v.clearSecond(); v.advance(2,false);
 await findControl(v.content,"Refresh").onclick(); await settle(); await settle();
 console.log("after clearing second pending flag",badgeText(v));
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 console.log("after verifying remaining pending thread",badgeText(v));
 assert.match(badgeText(v),/Questions \(1\)/);
});
test("audit timeout in project B persists after unrelated project A success", async t=>{
 const q={id:"q",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 const held=Promise.withResolvers(); let hang=false;
 const v=await mountShellList(t,"#projects",undefined,{pendingRequest:q,secondWorker:true,secondProject:"other",getWork:projectWorkPage,getProjection(p){
   if(hang && p.thread.id==="worker2") return held.promise;
   return Response.json({projection:p});
 }});
 const panels=["project","other"].map(id=>v.content.querySelectorAll("details").find(x=>x.dataset.dashboardKey==="project:"+id));
 for(const p of panels){p.open=true;p.emit("toggle");}
 await settle();await settle();
 assert.match(badgeText(v),/Questions \(2\)/);
 hang=true;
 const pending=findControl(panels[1],"Refresh Questions").onclick();
 await v.tick(NATIVE_QUESTIONS_DEADLINE_MS+1); await pending;
 assert.match(v.text(panels[1]),/timed out/); assert.match(badgeText(v),/Questions \(2\+\)/);
 await findControl(panels[0],"Refresh Questions").onclick();
 assert.match(v.text(panels[1]),/timed out/);
 console.log("B still timed out after A retry",badgeText(v));
 assert.match(badgeText(v),/Questions \(2\+\)/);
 hang=false; held.resolve(Response.json({projection:{thread:{id:"worker2",projectId:"other"},runtimeRequests:[],turnItems:[]}}));
});

test("audit reopened native after empty shell interval", async t=>{
 const q={id:"q",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}};
 let projectionTime; const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getProjection:p=>{ projectionTime=p.runtimeRequests[0]?.createdAt;return Response.json({projection:{...p,turnItems:p.runtimeRequests.length ? [{type:"user_input_request",requestId:q.id,questions:[{id:"a",question:"Reopen me?"}]}] : []}})}});
 v.content.querySelectorAll("input").find(f=>f.placeholder==="Your answer").value="yes";
 await findControl(v.content,"Submit answer").onclick(); await settle();
 assert.doesNotMatch(v.text(),/Reopen me\?/);
 v.setPending(null);v.advance(2);v.emit({kind:"thread.updated",sequence:2});await v.tick(500);
 assert.doesNotMatch(v.text(),/Reopen me\?/);
 await v.refresh(); await settle(); assert.doesNotMatch(v.text(),/Reopen me\?/); const reopenedAt="2031-01-01T00:00:00Z"; v.setPending({...q,createdAt:reopenedAt});v.advance(3);v.emit({kind:"thread.updated",sequence:3});await v.tick(500);
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.equal(projectionTime,reopenedAt); assert.match(v.text(),/Reopen me\?/);
});
test("audit overlapping timed scoped retry with late stale completion",async t=>{
 const q={id:"q",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 let phase="initial"; const gate=Promise.withResolvers();
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,secondWorker:true,getWork:projectWorkPage,getProjection:async p=>{
 if(p.thread.id==="worker2" && phase==="held"){await gate.promise;throw Error("late stale failure");}
 return Response.json({projection:p});}});
 phase="held";const prior=findControl(v.content,"Refresh Questions").onclick(); await settle();
 await v.tick(NATIVE_QUESTIONS_DEADLINE_MS); await prior;
 assert.match(v.text(),/timed out/);assert.match(badgeText(v),/Questions \(2\+\)/);
 phase="healthy";await findControl(v.content,"Refresh Questions").onclick();
 gate.resolve();await settle();await settle();
 assert.doesNotMatch(v.text(),/late stale failure|timed out/); assert.match(badgeText(v),/Questions \(2\)/);
});

test("review: departed successful request cannot inflate later failed read", async t => {
 const q={id:"first",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 let offline=false;
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage,getProjection(p){
   if(offline) throw Error("unavailable");
   return Response.json({projection:p});
 }});
 assert.match(badgeText(v),/Questions \(1\)/);
 v.setPending(null); v.advance(2,false); await findControl(v.content,"Refresh").onclick(); await settle(); await settle();
 assert.match(v.text(),/Native T3 requests Confirmed empty/);
 offline=true; v.setPending({...q,id:"second"}); v.advance(3,false); await findControl(v.content,"Refresh").onclick(); await settle(); await settle();
 await findControl(v.content,"Refresh Questions").onclick();

 assert.match(badgeText(v),/Questions \(1\+\)/);
});

test("independent: last pending thread leaves a verified zero badge",async t=>{
 const q={id:"old",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage});
 assert.match(badgeText(v),/Questions \(1\)/);
 v.setPending(null); v.advance(2,false); v.emit({kind:"thread.updated",sequence:2});
 await v.tick(500); await settle(); await settle();
 assert.match(v.text(),/Native T3 requests Confirmed empty/);
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.match(v.text(),/You're caught up for Fixture project/);
 console.log("settled, after explicit scoped refresh",badgeText(v));
 assert.match(badgeText(v),/Questions \(0\)/);
});

test("boundary proof discovers replacement after empty snapshot",async t=>{
 const q={id:"A",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}};
 let changed=false,afterReads=0;
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getProjection(p){
   const id=changed?"B":"A";
   if(changed) afterReads++;
   return Response.json({projection:{...p,thread:{...p.thread,pendingRuntimeRequest:{...q,id}},runtimeRequests:[{...q,id}],turnItems:[{type:"user_input_request",requestId:id,questions:[{id:"field",question:"Request "+id+"?"}]}]}});
 }});
 v.content.querySelectorAll("input").find(f=>f.placeholder==="Your answer").value="yes";
 await findControl(v.content,"Submit answer").onclick(); await settle();
 assert.doesNotMatch(v.text(),/Request A\?/);
 changed=true;v.setPending(null);v.advance(2,false);v.emit({kind:"thread.updated",sequence:2});await v.tick(500); await settle(); await settle();
 assert.ok(afterReads); assert.match(v.text(),/Request B\?/); assert.match(badgeText(v),/Questions \(1\)/);
});

test("review independent older successful count and newer scoped failure", async t => {
 const old = Promise.withResolvers(); let phase="initial";
 const q={id:"q",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,secondWorker:true,getWork:projectWorkPage,getProjection:async p=>{
   if(p.thread.id==="worker2" && phase==="old"){phase="started";await old.promise;}
   else if(p.thread.id==="worker2" && phase==="fail")throw Error("newer read offline");
   return Response.json({projection:p});
 }});
 try{
 phase="old";v.advance(2,false);v.emit({kind:"thread.updated",sequence:2});await v.tick(500);await settle();
 assert.equal(phase,"started");
 phase="fail";await findControl(v.content,"Refresh Questions").onclick();
 assert.match(v.text(),/newer read offline/);
 old.resolve();await settle();await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
 }finally{old.resolve();}
});

test("independent: scoped retry retains replacement discovered on empty shell",async t=>{
 const q={id:"A",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}};
 let changed=false,afterReads=0, offline=false, empty=false;
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getProjection(p){
   if (offline) throw Error("offline retry");
   const id=changed?"B":"A";
   if(changed) afterReads++;
   return Response.json({projection:{...p,thread:{...p.thread,pendingRuntimeRequest:{...q,id}},runtimeRequests:empty ? [] : [{...q,id}],turnItems:empty ? [] : [{type:"user_input_request",requestId:id,questions:[{id:"field",question:"Request "+id+"?"}]}]}});
 }});
 v.content.querySelectorAll("input").find(f=>f.placeholder==="Your answer").value="yes";
 await findControl(v.content,"Submit answer").onclick(); await settle();
 assert.doesNotMatch(v.text(),/Request A\?/);
 changed=true;v.setPending(null);v.advance(2,false);v.emit({kind:"thread.updated",sequence:2});await v.tick(500); await settle(); await settle();
 assert.ok(afterReads); assert.match(v.text(),/Request B\?/); assert.match(badgeText(v),/Questions \(1\)/);
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.match(v.text(),/Request B\?/);
 offline=true; await findControl(v.content,"Refresh Questions").onclick();
 assert.match(badgeText(v),/Questions \(1\+\)/); assert.match(v.text(),/offline retry/);
 offline=false; empty=true; await findControl(v.content,"Refresh Questions").onclick();
 assert.doesNotMatch(v.text(),/Request B\?/); assert.match(badgeText(v),/Questions \(0\)/);
});

test("repeated empty shell still revalidates projected request",async t=>{
 const q={id:"A",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}};
 let changed=false,afterReads=0, offline=false, empty=false;
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getProjection(p){
   if (offline) throw Error("offline retry");
   const id=changed?"B":"A";
   if(changed) afterReads++;
   return Response.json({projection:{...p,thread:{...p.thread,pendingRuntimeRequest:{...q,id}},runtimeRequests:empty ? [] : [{...q,id}],turnItems:empty ? [] : [{type:"user_input_request",requestId:id,questions:[{id:"field",question:"Request "+id+"?"}]}]}});
 }});
 v.content.querySelectorAll("input").find(f=>f.placeholder==="Your answer").value="yes";
 await findControl(v.content,"Submit answer").onclick(); await settle();
 assert.doesNotMatch(v.text(),/Request A\?/);
 changed=true;v.setPending(null);v.advance(2,false);v.emit({kind:"thread.updated",sequence:2});await v.tick(500); await settle(); await settle();
 assert.ok(afterReads); assert.match(v.text(),/Request B\?/); assert.match(badgeText(v),/Questions \(1\)/);
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.match(v.text(),/Request B\?/);
 const before=afterReads;
 v.advance(3,false);v.emit({kind:"thread.updated",sequence:3});await v.tick(500);await settle();await settle();
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.ok(afterReads>before,"must re-query B");assert.match(v.text(),/Request B/);
});

for (const route of ["project","inbox","projects"]) test("external repeated-empty "+route,async t=>{
 const q={id:"A",kind:"user_input",status:"pending",createdAt,responseCapability:{type:"message"}};
 let ids=["A"],fail=false,reads=0;
 const v=await mountShellList(t,"#projects/project",undefined,{pendingRequest:q,getWork:projectWorkPage,decisionFixture:{...decisionIssue(1,"Unused"),omitFromList:true},getProjection(p){
   reads++; if(fail) throw Error("projection offline");
   return Response.json({projection:{...p,runtimeRequests:ids.map(id=>({...q,id})),turnItems:ids.map(id=>({type:"user_input_request",requestId:id,questions:[{id:"field",question:"External "+id+"?"}]}))}});
 }});
 const signal=async n=>{v.advance(n,false);v.emit({kind:"thread.updated",sequence:n});await v.tick(500);await settle();await settle();};
 v.content.querySelectorAll("input").find(f=>f.placeholder==="Your answer").value="done";
 await findControl(v.content,"Submit answer").onclick(); await settle();
 ids=["B"]; v.setPending(null); await signal(2);
 assert.match(v.text(),/External B\?/);assert.match(badgeText(v),/Questions \(1\)/);
 if(route!=="project"){v.href.hash="#"+route;await v.refresh();await settle();assert.match(badgeText(v),/Questions \(1\)/);}
 const before=reads;await signal(3); await v.tick(10000); for(let i=0;i<12;i++)await settle();
 assert.match(badgeText(v),/Questions \(1\)/,"repeated empty summary must retain projected B"); assert.ok(reads>before,"must revalidate");
 if(route==="inbox") assert.equal(v.content.querySelectorAll("a").find(a=>a.dataset.questionThread==="worker")?.hidden,false,"Inbox Answer questions link for verified B should be visible");
 if(route==="project"){
 fail=true;await findControl(v.content,"Refresh Questions").onclick();assert.match(v.text(),/projection offline/); assert.match(badgeText(v),/Questions \(1\+\)/);
 assert.ok(findControl(v.content,"Submit answer")?.disabled ?? true);
 fail=false;ids=[];await findControl(v.content,"Refresh Questions").onclick();assert.doesNotMatch(v.text(),/External B\?/);assert.match(badgeText(v),/Questions \(0\)/);
 } else {
 fail=true;await signal(4);assert.match(badgeText(v),/Questions \(1\+\)/);
 fail=false;await signal(5);assert.match(badgeText(v),/Questions \(1\)/);
 }
});

for (const route of ["#projects","#projects/other","#projects/project"]) test("extra review departure "+route,async t=>{
 const q={id:"A",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 let phase=0, reads=0;
 const v=await mountShellList(t,route,undefined,{pendingRequest:q,getWork:projectWorkPage,getProjection(p){
 reads++; const ids=phase===0?["A","B"]:["B"];
 return Response.json({projection:{...p,runtimeRequests:ids.map(id=>({...q,id}))}});}});
 await settle();assert.match(badgeText(v),/Questions \(2\)/);
 phase++;v.setPending(null);const before=reads;
 v.advance(2,false);v.emit({kind:"thread.updated",sequence:2});await v.tick(500);await settle();await settle();
 for(let i=0;i<10;i++){await settle();await v.tick(1000)}
 assert.match(badgeText(v),/Questions \(1\)/);
});
test("extra targeted mixed overview",async t=>{
 const q={id:"A",kind:"permission",status:"pending",createdAt,responseCapability:{type:"live", providerSessionId: "fixture-provider" }};
 let phase=0;const reads=[];
 const v=await mountShellList(t,"#projects",undefined,{pendingRequest:q,secondWorker:true,secondProject:"other",getWork:projectWorkPage,getProjection(p){
 reads.push(p.thread.id);const ids=p.thread.id==="worker2"?["C"]:phase?["B"]:["A","B"];
 return Response.json({projection:{...p,runtimeRequests:ids.map(id=>({...q,id}))}});}});
 await settle();assert.match(badgeText(v),/Questions \(3\)/);
 phase=1;reads.length=0;const original=globalThis.fetch;
 globalThis.fetch=async(...args)=>{const res=await original(...args);if(args[0]!=="/desk/api/bootstrap")return res;
 const data=await res.json();data.shell.threads[0].pendingRuntimeRequest=null;data.shell.threads[1].pendingRuntimeRequest={...q,id:"C"};return Response.json(data)};
 try{
 v.advance(2,false);v.emit({kind:"thread.updated",sequence:2});await v.tick(500);
 for(let i=0;i<8;i++)await settle();
 assert.match(badgeText(v),/Questions \(2\)/);
 }finally{globalThis.fetch=original}
});

for(const route of ["#inbox","#projects"]) test("clean shell "+route,async t=>{
 const v=await mountShellList(t,route,undefined,{getWork:projectWorkPage});
 await settle(); assert.match(badgeText(v),/Questions \(0\)/);
 for(const seq of [2,3]){
 v.advance(seq,false);v.emit({kind:"thread.updated",sequence:seq});await v.tick(500);
 for(let i=0;i<10;i++)await settle();
 assert.match(badgeText(v),/Questions \(0\)/,"verified empty count after ordinary shell update");}
});

for (const variant of ["cached", "in-flight", "unpair"]) test("review drawer boundary " + variant, async t => {
 const v=await mountShellList(t,"#inbox");
 const old=globalThis.fetch, held=Promise.withResolvers();
 let env="A", reads=[];
 globalThis.fetch=async(path,options)=>{
   if(path !== "/api/orchestration/threads/worker") return old(path,options);
   const from=env; reads.push(from);
   if(variant==="in-flight" && from==="A") await held.promise;
   return Response.json({projection:{thread:{id:"worker",projectId:"project"},messages:[{id:"m",role:"user",createdAt,text:from+"-only drawer message"}]}});
 };
 try {
   const row=inboxRows(v)[0]; await findControl(row,"Messages").onclick();await settle();
   assert.deepEqual(reads,["A"]);
   if(variant!=="in-flight")assert.match(v.text(),/A-only drawer message/);
   if(variant==="unpair"){v.setPaired(false);await v.refresh();assert.equal(v.content.querySelector("ol"),null);v.setPaired(true);}
   env="B";v.switchEnvironment("B");
   if(variant==="unpair"){await v.refresh();}
   else {
     v.sockets.findLast(s=>s.sent.some(i=>i.tag==="orchestration.subscribeShell")).onclose();
     await v.tick(1000);v.emit({kind:"snapshot",snapshot:{snapshotSequence:1}});await v.tick(500);
   }
   assert.notEqual(inboxRows(v)[0],row);
   assert.doesNotMatch(v.text(inboxRows(v)[0]),/A-only drawer message/);
   await findControl(inboxRows(v)[0], "Messages").onclick(); await settle();
   assert.match(v.text(inboxRows(v)[0]), /B-only drawer message/);
   held.resolve(); await settle(); await settle();
   assert.match(v.text(inboxRows(v)[0]), /B-only drawer message/);
   assert.doesNotMatch(v.text(inboxRows(v)[0]), /A-only drawer message/);
   assert.deepEqual(reads, ["A", "B"]);
 }finally{held.resolve();globalThis.fetch=old;}
});

for (const delayed of [false, true]) {
  test(`Inbox cannot reuse ${delayed ? "an in-flight" : "a cached"} drawer when the project changes`, async (t) => {
    const release = Promise.withResolvers();
    const threads = [inboxThread("alpha", "Shared thread", { minutes: 5, updatedMinutes: 5, text: "short", itemCount: 1 })];
    let projectId = "project";
    const view = await mountInbox(t, threads, {
      async projection() {
        const source = projectId;
        if (source === "project" && delayed) await release.promise;
        return { messages: [{ id: "m", role: "user", createdAt, text: source + " private text" }] };
      },
    });
    try {
      await findControl(inboxRows(view)[0], "Messages (1)").onclick();
      await settle();
      projectId = "replacement";
      threads[0] = { ...threads[0], projectId };
      view.advance(2);
      view.emit({ kind: "thread.updated", sequence: 2 });
      await view.tick(500);
      assert.equal(findControl(inboxRows(view)[0], "Messages (1)").getAttribute("aria-expanded"), "false");
      release.resolve();
      await settle();
      assert.doesNotMatch(view.text(), /project private text/);
      await findControl(inboxRows(view)[0], "Messages (1)").onclick();
      await settle();
      assert.match(view.text(), /replacement private text/);
      assert.doesNotMatch(view.text(), /project private text/);
    } finally { release.resolve(); }
  });
}

test("an Inbox drawer does not read or show a foreign projection before shell revalidation", async (t) => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let hold = false, projectionReads = 0;
  const view = await mountShellList(t, "#inbox", undefined, {
    holdTicket: () => {
      if (hold) { entered.resolve(); return release.promise; }
    },
    getProjection: (projection) => {
      projectionReads++;
      return Response.json({ projection: {
        ...projection, messages: [{ id: "m", role: "user", createdAt, text: "Foreign drawer text" }],
      } });
    },
  });
  hold = true;
  await findControl(inboxRows(view)[0], "Messages").onclick();
  await entered.promise;
  hold = false;
  view.switchEnvironment("B");
  release.resolve();
  await settle();
  assert.equal(projectionReads, 0);
  assert.doesNotMatch(view.text(), /Foreign drawer text/);
  assert.match(view.text(), /T3 environment changed or could not be verified/);
  await view.refresh();
  await findControl(inboxRows(view)[0], "Messages").onclick();
  await settle();
  assert.equal(projectionReads, 1);
  assert.match(view.text(), /Foreign drawer text/);
});

test("independent delayed Inbox reply cannot send after replacement by B", async t => {
 const held=Promise.withResolvers(), started=Promise.withResolvers();
 let hold=false;
 const v=await mountShellList(t,"#inbox",undefined,{decisionFixture:decisionIssue(1,"Fixture"),holdTicket(){if(hold){started.resolve();return held.promise;}}});
 const row=inboxRows(v)[0];
 row.querySelector("textarea").value="fixture A draft";
 hold=true;
 const sending=findControl(row,"Send").onclick();
 await started.promise;hold=false;
 v.switchEnvironment("B");
 v.sockets.findLast(s=>s.sent.some(i=>i.tag==="orchestration.subscribeShell")).onclose();
 await v.tick(1000);v.emit({kind:"snapshot",snapshot:{snapshotSequence:1}});await v.tick(500);
 assert.notEqual(inboxRows(v)[0],row);
 held.resolve();await sending; await settle();
 assert.deepEqual(v.sockets.flatMap(s=>s.sent).filter(i=>i.payload?.type==="message.dispatch").map(i=>[i.payload.threadId,i.payload.text]),[]);
});

for (const partial of [false, true]) test(`Projects deduplicates paginated decisions${partial ? " with partial coverage" : ""}`, async (t) => {
  const issue = decisionIssue(1, "Paginated decision");
  const v = await mountShellList(t, "#projects", undefined, {
    getWork: projectWorkPage,
    getGlobalWork: (_environment, request) => {
      const later = Boolean(request.payload.cursors);
      return { entries: [issue], errors: later && partial ? [{ message: "tracker offline" }] : [],
        trackers: [{ tracker: "github", configured: true }], nextCursors: later ? {} : { github: "next" } };
    },
  });
  await settle(); await settle();
  assert.match(badgeText(v), partial ? /Questions \(1\+\)/ : /Questions \(1\)/);
});

test("Inbox reply cannot dispatch if its socket opens after an environment switch", async (t) => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const v = await mountShellList(t, "#inbox", undefined, {
    decisionFixture: decisionIssue(1, "Fixture"),
    holdSocketOpen() { if (hold) { hold = false; started.resolve(); return held.promise; } },
  });
  const row = inboxRows(v)[0];
  row.querySelector("textarea").value = "fixture A draft";
  hold = true;
  const sending = findControl(row, "Send").onclick();
  try {
    await started.promise;
    v.switchEnvironment("B"); await v.refresh();
    held.resolve(); await sending; await settle();
    assert.deepEqual(v.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "message.dispatch"), []);
    assert.doesNotMatch(v.text(v.notice), /Sent to/);
  } finally { held.resolve(); }
});

test("Inbox reply sends normally on a verified unchanged environment", async (t) => {
  const v = await mountShellList(t, "#inbox", undefined, { decisionFixture: decisionIssue(1, "Fixture") });
  const row = inboxRows(v)[0];
  row.querySelector("textarea").value = "same environment";
  await findControl(row, "Send").onclick(); await settle();
  const sent = v.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "message.dispatch");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.threadId, "worker");
  assert.equal(sent[0].payload.text, "same environment");
});

test("Inbox compose cannot dispatch a held ticket after unpair", async (t) => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const v = await mountShellList(t, "#inbox", undefined, {
    decisionFixture: decisionIssue(1, "Fixture"),
    holdTicket() { if (hold) { hold = false; started.resolve(); return held.promise; } },
  });
  const compose = v.content.querySelectorAll("details").find((item) => item.querySelector("summary")?.textContent === "Compose");
  compose.querySelector("select").value = "worker";
  compose.querySelector("textarea").value = "draft";
  hold = true;
  const sending = findControl(compose, "Send").onclick();
  try {
    await started.promise;
    v.setPaired(false); await v.refresh();
    held.resolve(); await sending; await settle();
    assert.deepEqual(v.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "message.dispatch"), []);
    assert.doesNotMatch(v.text(v.notice), /Sent to/);
  } finally { held.resolve(); }
});

for (const kind of ["reply", "compose"]) test(`retained Inbox ${kind} sends after verified page restore`, async (t) => {
  const v = await mountShellList(t, "#inbox", undefined, { decisionFixture: decisionIssue(1, "Fixture") });
  const panel = kind === "reply" ? inboxRows(v)[0] : v.content.querySelectorAll("details").find((item) => item.querySelector("summary")?.textContent === "Compose");
  if (kind === "compose") panel.querySelector("select").value = "worker";
  panel.querySelector("textarea").value = "retained draft";
  v.events.get("pagehide")({ persisted: true });
  v.events.get("pageshow")({ persisted: true });
  for (let i = 0; i < 8; i++) await settle();
  assert.ok(v.content.contains(panel));
  await findControl(panel, "Send").onclick();
  const sent = v.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "message.dispatch");
  assert.equal(sent.length, 1, v.notice.textContent);
  assert.equal(sent[0].payload.text, "retained draft");
});

test("an Inbox send started before page restore remains fenced after restore", async (t) => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const v = await mountShellList(t, "#inbox", undefined, {
    decisionFixture: decisionIssue(1, "Fixture"),
    holdTicket() { if (hold) { hold = false; started.resolve(); return held.promise; } },
  });
  const panel = inboxRows(v)[0]; panel.querySelector("textarea").value = "old attempt";
  hold = true;
  const sending = findControl(panel, "Send").onclick();
  try {
    await started.promise;
    v.events.get("pagehide")({ persisted: true });
    v.events.get("pageshow")({ persisted: true });
    for (let i = 0; i < 8; i++) await settle();
    held.resolve(); await sending; await settle();
    assert.deepEqual(v.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "message.dispatch"), []);
  } finally { held.resolve(); }
});

for (const fault of ["later failure", "repeat cursor", "first failure"]) test(`Projects keeps partial global issue rows on ${fault}`, async (t) => {
  const issue = decisionIssue(1, "Known decision");
  const v = await mountShellList(t, "#projects", undefined, {
    getWork: projectWorkPage,
    failGlobalPage: (payload) => fault === "first failure" || (fault === "later failure" && Boolean(payload.cursors)),
    getGlobalWork: (_environment, request) => ({
      entries: request.payload.cursors ? [] : [issue, issue],
      trackers: [{ tracker: "github", configured: true }], errors: [], nextCursors: { github: "again" },
    }),
  });
  for (let i = 0; i < 6; i++) await settle();
  assert.match(badgeText(v), fault === "first failure" ? /Questions \(…\)/ : /Questions \(1\+\)/);
});

test("review an outstanding count after a failed bootstrap settles safely", async t=>{
 const held=Promise.withResolvers(); let failed=false;
 const v=await mountShellList(t,"#projects",undefined,{getWork:projectWorkPage, getGlobalWork:()=>held.promise,holdBootstrap(){if(failed) throw Error("fixture offline")}});
 failed=true;
 await v.refresh(); assert.match(v.text(),/Desk unavailable/);
 held.resolve({entries:[decisionIssue(1,"Known")],trackers:[{tracker:"github",configured:true}],errors:[],nextCursors:{}});
 await settle(); await settle();
 failed=false; await v.refresh(); await settle(); assert.match(badgeText(v),/Questions \(1\)/);
});

test("a failed bootstrap fences an older issue count across desk recovery", async (t) => {
  const old = Promise.withResolvers(), fresh = Promise.withResolvers();
  let failed = false, calls = 0;
  const v = await mountShellList(t, "#projects", undefined, {
    getWork: projectWorkPage,
    getGlobalWork: () => ++calls === 1 ? old.promise : fresh.promise,
    holdBootstrap() { if (failed) throw Error("fixture offline"); },
  });
  try {
    failed = true; await v.refresh(); assert.match(v.text(), /Desk unavailable/);
    failed = false; await v.refresh(); await settle();
    assert.equal(calls, 2, "recovery must start its own issue read");
    old.resolve({ entries: [decisionIssue(1, "Old")], trackers: [{ tracker: "github", configured: true }], errors: [], nextCursors: {} });
    await settle(); await settle();
    assert.doesNotMatch(badgeText(v), /Questions \(1/);
    fresh.resolve({ entries: [], trackers: [{ tracker: "github", configured: true }], errors: [], nextCursors: {} });
    await settle(); await settle();
    assert.match(badgeText(v), /Questions \(0\)/);
  } finally {
    old.resolve({ entries: [], trackers: [{ tracker: "github", configured: true }], errors: [], nextCursors: {} });
    fresh.resolve({ entries: [], trackers: [{ tracker: "github", configured: true }], errors: [], nextCursors: {} });
  }
});

test("independent delayed empty global after scoped confirmation", async t=>{
 const held=Promise.withResolvers();
 const issue=decisionIssue(1,"Confirmed by scoped read");
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:issue,getWork:projectWorkPage,getGlobalWork:()=>held.promise});
 assert.match(v.text(),/Confirmed by scoped read/);
 await findControl(v.content,"Refresh Questions").onclick();
 assert.match(v.text(),/Confirmed by scoped read/);
 held.resolve({entries:[],errors:[],trackers:[{tracker:"github",configured:true}],nextCursors:{}});
 for(let n=0;n<5;n++) await settle();
 console.log("visible decision:",v.text().includes("Confirmed by scoped read"),"nav:",badgeText(v));
 assert.doesNotMatch(badgeText(v),/Questions \(0\)/);
});

test("newer empty scoped issue list supersedes older global rows but keeps other projects", async (t) => {
  const held = Promise.withResolvers();
  const issue = decisionIssue(1, "Old");
  const other = { ...decisionIssue(2, "Other"), projectId: "other" };
  const v = await mountShellList(t, "#projects/project", undefined, {
    getWork: projectWorkPage, getGlobalWork: () => held.promise,
  });
  try {
    await findControl(v.content, "Refresh Questions").onclick();
    held.resolve({ entries: [issue, other], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
    for (let i = 0; i < 5; i++) await settle();
    assert.match(badgeText(v), /Questions \(1\)/);
  } finally {
    held.resolve({ entries: [], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
  }
});
for(const partial of [false,true]) test('review settled global then scoped addition partial='+partial,async t=>{
 const issue=decisionIssue(1,"Recently filed");
 issue.omitFromList=true;
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:issue, scopedDecisionPartial:partial,getWork:projectWorkPage,getGlobalWork:()=>({entries:[],errors:[],trackers:[{tracker:"github",configured:true}],nextCursors:{}})});
 for(let n=0;n<5;n++) await settle();
 assert.match(badgeText(v),partial ? /Questions \((0|…)\)/ : /Questions \(0\)/);
 issue.omitFromList=false;
 await findControl(v.content,"Refresh Questions").onclick();
 for(let n=0;n<5;n++) await settle();
 assert.match(v.text(),/Recently filed/);
 assert.match(badgeText(v),partial ? /Questions \(1\+\)/ : /Questions \(1\)/);
});
test("review settled global then scoped removal retains unrelated project",async t=>{
 const issue=decisionIssue(1,"Now removed");
 const other={...decisionIssue(2,"Other project issue"),projectId:"other"};
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:issue,getWork:projectWorkPage,getGlobalWork:()=>({entries:[issue,other],errors:[],trackers:[{tracker:"github",configured:true}],nextCursors:{}})});
 await settle(); assert.match(badgeText(v),/Questions \(2\)/);
 issue.omitFromList=true;
 await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.doesNotMatch(v.text(),/Now removed/);
 assert.match(badgeText(v),/Questions \(1\)/);
});

test("newer partial scope survives a pending global count", async (t) => {
  const held = Promise.withResolvers();
  const local = decisionIssue(91, "New known local");
  const other = { ...decisionIssue(92, "Other known"), projectId: "other" };
  const v = await mountShellList(t, "#projects/project", undefined, {
    decisionFixture: local, getWork: projectWorkPage, scopedDecisionPartial: true,
    getGlobalWork: () => held.promise,
  });
  try {
    await findControl(v.content, "Refresh Questions").onclick();
    assert.match(v.text(), /New known local/);
    held.resolve({ entries: [other], errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
    await settle(); await settle();
    assert.match(badgeText(v), /Questions \(2\+\)/);
  } finally { held.resolve({ entries: [], errors: [], trackers: [], nextCursors: {} }); }
});
const pg=(entries,errors=[],nextCursors={})=>({entries,errors,trackers:[{tracker:"github",configured:true}],nextCursors});
for(const scopePartial of [false,true]) for(const overlap of [false,true]) for(const oldPartial of [false,true]) test("probe cold "+[scopePartial,overlap,oldPartial],async t=>{
 const a=decisionIssue(91,"Scoped A"), b={...decisionIssue(92,"Unrelated B"),projectId:"other"}, gate=Promise.withResolvers();
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,scopedDecisionPartial:scopePartial,getGlobalWork:()=>gate.promise});
 try {
 await findControl(v.content,"Refresh Questions").onclick();
 gate.resolve(pg(overlap?[a,b]:[b],oldPartial?[{message:"old tracker error"}]:[])); await settle(); await settle();
 assert.match(v.text(),/Scoped A/);
 assert.ok(badgeText(v).includes("Questions (2"+(scopePartial||oldPartial?"+":"")+")"),badgeText(v));
 } finally {gate.resolve(pg([]));}
});
for(const fault of ["first page","second page","tracker error","complete"])test("probe reverse "+fault,async t=>{
 let now=Date.now(), phase=0; t.mock.method(Date,"now",()=>now);
 const a=decisionIssue(91,"Scoped A"), b={...decisionIssue(92,"Other B"),projectId:"other"};
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,scopedDecisionPartial:true,
 failGlobalPage:p=>phase===1 && (fault==="first page"||fault==="second page"&&!!p.cursors),
 getGlobalWork:()=>phase===0?pg([b]):phase===2?pg([a,b]):pg([b],fault==="tracker error"?[{message:"offline"}]:[],fault==="second page"?{github:"p2"}:{})});
 await findControl(v.content,"Refresh Questions").onclick(); await settle(); assert.match(badgeText(v),/Questions \(2\+\)/);
 v.href.hash="#projects"; now+=16001; phase=1; await v.refresh(); await settle(); await settle(); const observed=badgeText(v);
 phase=2; now+=16001; await v.refresh(); await settle(); await settle(); const recovery=badgeText(v);
 assert.match(recovery,/Questions \(2\)/);
 assert.ok(observed.includes(fault==="complete"?"Questions (1)":"Questions (2+)"),observed);
});

const pgEntries = (...entries) => pg(entries);
test("reviewer two scoped partials recover then unrelated refresh",async t=>{
 const g=Promise.withResolvers(),a=decisionIssue(71,"Alpha"),b={...decisionIssue(72,"Bravo"),projectId:"other"},c={...decisionIssue(73,"Charlie"),projectId:"third"};
 let partial=true;
 const getScopedDetail=({key})=>[a,b,c].find(i=>i.key===key);
 const getScopedPage=({projectId})=>({...pgEntries(...(projectId==="project"?[a]:projectId==="other"?[b]:[c])),errors:partial&&projectId!=="third"?[{message:"offline"}]:[]});

 const v=await mountShellList(t,"#projects",undefined,{extraProjects:[{id:"third",title:"Third"}],decisionFixture:a,getWork:projectWorkPage,getScopedPage,getScopedDetail,getGlobalWork:()=>g.promise});
 for(const id of ["project","other"]){const d=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:"+id);d.open=true;d.emit("toggle");}
 await settle(); await settle(); g.resolve(pgEntries(c));await settle();await settle();
 assert.match(badgeText(v),/Questions \(3\+\)/);
 partial=false;v.href.hash="#questions";await v.refresh();await settle();
 assert.match(badgeText(v),/Questions \(3\)/);
 v.href.hash="#projects/third";await v.refresh();await settle();await settle();

 assert.match(badgeText(v),/Questions \(3\)/);
});

test("reviewer two scoped partials confirmed absent then unrelated refresh",async t=>{
 const g=Promise.withResolvers(),a=decisionIssue(71,"Alpha"),b={...decisionIssue(72,"Bravo"),projectId:"other"},c={...decisionIssue(73,"Charlie"),projectId:"third"};
 let partial=true;
 const getScopedDetail=({key})=>[a,b,c].find(i=>i.key===key);
 const getScopedPage=({projectId})=>({...pgEntries(...(projectId==="third"?[c]:partial?(projectId==="project"?[a]:[b]):[])),errors:partial&&projectId!=="third"?[{message:"offline"}]:[]});

 const v=await mountShellList(t,"#projects",undefined,{extraProjects:[{id:"third",title:"Third"}],decisionFixture:a,getWork:projectWorkPage,getScopedPage,getScopedDetail,getGlobalWork:()=>g.promise});
 for(const id of ["project","other"]){const d=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:"+id);d.open=true;d.emit("toggle");}
 await settle(); await settle(); g.resolve(pgEntries(c));await settle();await settle();
 assert.match(badgeText(v),/Questions \(3\+\)/);
 partial=false;v.href.hash="#questions";await v.refresh();await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
 v.href.hash="#projects/third";await v.refresh();await settle();await settle();

 assert.match(badgeText(v),/Questions \(1\)/);
});
for (const includeKnown of [false, true]) test("independent mixed coverage removes confirmed absent A and retains B " + includeKnown, async t => {
 const a=decisionIssue(81,"Absent Alpha"), b={...decisionIssue(82,"Offline Bravo"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),
 getScopedPage:({projectId})=>pg(projectId==="other" && includeKnown ? [b] : [],projectId==="other"?[{message:"B tracker offline"}]:[])});
 await settle();await settle();
 assert.match(badgeText(v),/Questions \(2\)/);
 v.href.hash="#questions";await v.refresh();await settle();await settle();
 assert.match(v.text(),/B tracker offline/);
 assert.match(badgeText(v),/Questions \(1\+\)/);
});
test("independent older complete count concurrent with two newer partial siblings",async t=>{
 const a=decisionIssue(81,"Alpha"),b={...decisionIssue(82,"Bravo"),projectId:"other"},g=Promise.withResolvers();
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>g.promise,
 getScopedDetail:({key})=>key===a.key?a:b,getScopedPage:({projectId})=>pg([projectId==="project"?a:b],[{message:"fixture partial"}])});
 try{
 for(const id of ["project","other"]){const panel=v.content.querySelectorAll("details").find(p=>p.dataset.dashboardKey==="project:"+id);panel.open=true;panel.emit("toggle");}
 await settle();await settle();g.resolve(pg([a]));await settle();await settle();assert.match(badgeText(v),/Questions \(2\+\)/);
 }finally{g.resolve(pg([]));}
});
test("independent newer repeating cursor retains disjoint cached decisions",async t=>{
 let now=Date.now(),phase=0;t.mock.method(Date,"now",()=>now);
 const a=decisionIssue(81,"Alpha"), b={...decisionIssue(82,"Bravo"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>phase===0?pg([a,b]):phase===1?pg([b],[],{github:"same"}):pg([b])});
 await settle();await settle();assert.match(badgeText(v),/Questions \(2\)/);
 ++phase;now+=16001;await v.refresh();await settle();await settle();assert.match(badgeText(v),/Questions \(2\+\)/);
 ++phase;now+=16001;await v.refresh();await settle();await settle();assert.match(badgeText(v),/Questions \(1\)/);
});
for (const recoveredRows of [true,false]) test("new independent scoped repair after mixed global "+recoveredRows, async t=>{
 let fail=true, globalReads=0, bReads=0;
 const a=decisionIssue(81,"Alpha"),b={...decisionIssue(82,"Bravo"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,
 getScopedDetail:({key})=>key===a.key?a:b,
 getGlobalWork:()=>{globalReads++;return pg([a,b]);},
 getScopedPage:({projectId})=>{if(projectId!=="other")return pg([]);bReads++;return pg(fail||recoveredRows?[b]:[],fail?[{message:"B unavailable"}]:[]);}});
 await settle();assert.match(badgeText(v),/Questions \(2\)/);
 v.href.hash="#questions"; await v.refresh();await settle();assert.match(badgeText(v),/Questions \(1\+\)/);
 const before=bReads;fail=false; v.href.hash="#questions/other";await v.refresh();await settle();await settle();
 assert.ok(bReads>before);assert.equal(globalReads,1);
 assert.match(badgeText(v),recoveredRows?/Questions \(1\)/:/Questions \(0\)/);
});
test("scoped recovery retains another project's unresolved error", async t => {
 let recovered = false;
 const a = decisionIssue(81,"Alpha"), b = {...decisionIssue(82,"Bravo"), projectId:"other"}, c = {...decisionIssue(83,"Charlie"), projectId:"third"};
 const v = await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,
  extraProjects:[{id:"third",title:"Third"}], getGlobalWork:()=>pg([a,b,c]),
  getScopedDetail:({key})=>[a,b,c].find(i=>i.key===key),
  getScopedPage:({projectId})=>pg(projectId==="other"?[b]:projectId==="third"?[c]:[],
    projectId==="third" || (projectId==="other" && !recovered) ? [{message:"offline " + projectId}] : [])});
 await settle(); v.href.hash="#questions"; await v.refresh(); await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
 recovered=true; v.href.hash="#questions/other"; await v.refresh(); await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
});
test("review detail confirms closed B after partial global and scoped recovery", async t=>{
 let fail=true, closed=false;
 const a=decisionIssue(81,"Alpha"),b={...decisionIssue(82,"Bravo"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,
 getScopedDetail:()=>closed?{...b,state:{category:"closed",label:"Closed"}}:b,
 getGlobalWork:()=>pg([a,b]),
 getScopedPage:({projectId})=>projectId==="other"?pg([b],fail?[{message:"B unavailable"}]:[]):pg([])});
 await settle(); v.href.hash="#questions"; await v.refresh(); await settle();
 assert.match(badgeText(v),/Questions \(1\+\)/);
 fail=false; closed=true; v.href.hash="#questions/other"; await v.refresh(); await settle(); await settle();
 assert.doesNotMatch(v.text(v.content),/Bravo/);
 assert.match(badgeText(v),/Questions \(0\)/);
 closed=false; await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
});
for(const finalRows of [0,1]) test("review65 repaired B "+finalRows,async t=>{
 let offline=true,global=0,bCalls=0;
 const b={...decisionIssue(971,"Independent B"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:b,getWork:projectWorkPage,getGlobalWork:()=>{global++;return pg([b])},getScopedPage:({projectId})=>{
 if(projectId!=="other")return pg([]);bCalls++;return pg(offline?[]:finalRows?[b]:[],offline?[{message:"offline B"}]:[]);
 }});
 await settle();v.href.hash="#questions";await v.refresh();await settle();assert.match(badgeText(v),/Questions \(1\+\)/);
 let before=bCalls;offline=false;v.href.hash="#questions/other";await v.refresh();await settle();assert.ok(bCalls>before);assert.equal(global,1);assert.ok(badgeText(v).includes("Questions ("+finalRows+")"),badgeText(v));
});
test("review65 archived errored project after complete remaining coverage",async t=>{
 const active={id:"third",title:"Departing"},extra=[active];
 const a=decisionIssue(993,"Surviving A");
 let checked=0;
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,extraProjects:extra,getScopedPage:({projectId})=>{
 if(projectId==="project"){checked++;return pg([a])}
 return pg([],projectId==="third"?[{message:"offline C"}]:[]);
 }});
 await settle();assert.match(badgeText(v),/Questions \(1\+\)/);
 const before=checked;active.archivedAt=createdAt;v.advance(2,false);
 await v.refresh();await settle();assert.ok(checked>before);assert.doesNotMatch(v.text(),/offline C/);
 assert.match(badgeText(v),/Questions \(1\)/);
});
test("independent archive while earlier count pending",async t=>{
 const gate=Promise.withResolvers(), departing={id:"third",title:"Third"};
 const gone={...decisionIssue(911,"Departed"),projectId:"third"}, kept={...decisionIssue(912,"Kept"),projectId:"other"};
 let calls=0;
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:kept,getWork:projectWorkPage,extraProjects:[departing],getGlobalWork:()=>{calls++;return gate.promise}});
 try {
 assert.equal(calls,1);departing.archivedAt=createdAt;v.advance(2,false);await v.refresh();await settle();
 gate.resolve(pg([gone,kept]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
 } finally {gate.resolve(pg([]));}
});
test("independent partial scope verified closure overlapping old global",async t=>{
 const gate=Promise.withResolvers();
 const a=decisionIssue(911,"Closed on verified detail"),b={...decisionIssue(912,"Sibling"),projectId:"other"};
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>gate.promise,getScopedPage:()=>pg([a],[{message:"tracker partial"}]),getScopedDetail:()=>({...a,state:{category:"closed",label:"Closed"}})});
 try {
 await findControl(v.content,"Refresh Questions").onclick();await settle();
 gate.resolve(pg([a,b]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\+\)/);
 } finally {gate.resolve(pg([]));}
});
test("review same-ID return before release",async t=>{
 const gate=Promise.withResolvers(), departing={id:"third",title:"Third"};
 const gone={...decisionIssue(911,"Departed"),projectId:"third"}, kept={...decisionIssue(912,"Kept"),projectId:"other"};
 let calls=0;
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:kept,getWork:projectWorkPage,extraProjects:[departing],getGlobalWork:()=>{calls++;return gate.promise}});
 try {
 assert.equal(calls,1);departing.archivedAt=createdAt;v.advance(2,false);await v.refresh();await settle();
 delete departing.archivedAt; v.advance(3,false); await v.refresh(); await settle(); assert.equal(calls,1);
 gate.resolve(pg([gone,kept]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
 } finally {gate.resolve(pg([]));}
});
test("review reopen after partial closure",async t=>{
 let closed=true; const gate=Promise.withResolvers();
 const a=decisionIssue(911,"Closed on verified detail"),b={...decisionIssue(912,"Sibling"),projectId:"other"};
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>gate.promise,getScopedPage:()=>pg([a],[{message:"tracker partial"}]),getScopedDetail:()=>closed?({...a,state:{category:"closed",label:"Closed"}}):a});
 try {
 await findControl(v.content,"Refresh Questions").onclick();await settle();
 gate.resolve(pg([a,b]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\+\)/);
 closed=false;await findControl(v.content,"Refresh Questions").onclick();await settle();assert.match(badgeText(v),/Questions \(2\+\)/);
 } finally {gate.resolve(pg([]));}
});
test("review reopen before old global finishes",async t=>{
 let closed=true; const gate=Promise.withResolvers();
 const a=decisionIssue(911,"Closed on verified detail"),b={...decisionIssue(912,"Sibling"),projectId:"other"};
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>gate.promise,getScopedPage:()=>pg([a],[{message:"tracker partial"}]),getScopedDetail:()=>closed?({...a,state:{category:"closed",label:"Closed"}}):a});
 try {
 await findControl(v.content,"Refresh Questions").onclick();await settle();
 closed=false;await findControl(v.content,"Refresh Questions").onclick();await settle(); assert.match(v.text(v.content),/Closed on verified detail/); gate.resolve(pg([a,b]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
 } finally {gate.resolve(pg([]));}
});
for (const globalHasA of [true, false]) test("complete positive then partial closure, global contains A=" + globalHasA,async t=>{
 let closed=false; const gate=Promise.withResolvers();
 const a=decisionIssue(911,"Closed on verified detail"),b={...decisionIssue(912,"Sibling"),projectId:"other"};
 const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>gate.promise,getScopedPage:()=>pg([a],closed?[{message:"tracker partial"}]:[]),getScopedDetail:()=>closed?({...a,state:{category:"closed",label:"Closed"}}):a});
 try {
 await findControl(v.content,"Refresh Questions").onclick();await settle();
 closed=true;await findControl(v.content,"Refresh Questions").onclick();await settle(); assert.doesNotMatch(v.text(v.content),/Closed on verified detail/); gate.resolve(pg(globalHasA ? [a,b] : [b]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\+\)/);
 } finally {gate.resolve(pg([]));}
});
test("review matrix global partial with verified closed detail",async t=>{
 let closed=true; const a=decisionIssue(188,"Closed item"), b={...decisionIssue(189,"Unrelated item"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),
 getScopedPage:({projectId})=>projectId==="project"?pg([a],[{message:"partial A"}]):pg([b]),
 getScopedDetail:({key})=>key===a.key?(closed?{...a,state:{category:"closed",label:"Closed"}}:a):b});
 assert.match(badgeText(v),/Questions \(2\)/);
 v.href.hash="#questions"; await v.refresh();await settle();await settle();
 assert.doesNotMatch(v.text(v.content),/Closed item/);assert.match(v.text(v.content),/Unrelated item/);assert.match(v.text(v.content),/partial A/);
 assert.match(badgeText(v),/Questions \(1\+\)/);
 closed=false; await findControl(v.content,"Refresh Questions").onclick(); await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
});
test("global answer keeps a known sibling omitted by partial list", async t=>{
 const a={...decisionIssue(901,"Answer this"),viewer:"owner"}, b={...decisionIssue(902,"Unresolved sibling"),projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{roles:[{project:"project",role:"Coordinator",thread:"original"}],decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),getScopedPage:({projectId})=>projectId==="project"?pg([a]):pg([],[{message:"other tracker offline"}]),getScopedDetail:()=>a});
 assert.match(badgeText(v),/Questions \(2\)/);
 v.href.hash="#questions";await v.refresh();await settle();assert.match(badgeText(v),/Questions \(2\+\)/);assert.match(v.text(v.content),/other tracker offline/);
 await findControl(v.content,"Review decision").onclick();v.content.querySelector("textarea").value="yes";
 await findControl(v.content,"Submit answer").onclick();await settle();
 assert.ok(v.sockets.flatMap(s=>s.sent).some(r=>r.tag==="issues.setState"));
 assert.doesNotMatch(v.text(v.content),/Answer this/);
 assert.match(badgeText(v),/Questions \(1\+\)/);
});
test("independent same GitHub issue in two project checkouts",async t=>{
 const a=decisionIssue(713,"Shared repository decision"),b={...a,projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a]),getScopedPage:({projectId})=>pg([projectId==="project"?a:b]),getScopedDetail:({projectId})=>projectId==="project"?a:b});
 assert.match(badgeText(v),/Questions \(1\)/);
 v.href.hash="#questions";await v.refresh();await settle();assert.match(badgeText(v),/Questions \(1\)/);
});
test("shared repository expand second project changes badge",async t=>{
 const a=decisionIssue(713,"Shared repository decision"),b={...a,projectId:"other"};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a]),getScopedPage:({projectId})=>pg([projectId==="project"?a:b]),getScopedDetail:({projectId})=>projectId==="project"?a:b});
 assert.match(badgeText(v),/Questions \(1\)/);
 const panel=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:other");panel.open=true;panel.emit("toggle");await settle();await settle();
 assert.match(v.text(v.content),/Shared repository decision/);assert.match(badgeText(v),/Questions \(1\)/);
});
test("cross checkout scoped close and reopen count",async t=>{
 const a=decisionIssue(712,"One shared"), b={...a,projectId:"other"}; let closed=true;
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a]),getScopedPage:({projectId})=>pg([projectId==="project"?a:b]),getScopedDetail:({projectId})=>({...projectId==="project"?a:b,state:{category:closed?"closed":"open"}})});
 assert.match(badgeText(v),/Questions \(1\)/);
 const panel=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:other");panel.open=true;panel.emit("toggle");await settle();await settle();
 assert.doesNotMatch(v.text(v.content),/One shared/);
 const afterClose=badgeText(v);
 closed=false;await findControl(v.content,"Refresh Questions").onclick();await settle();
 assert.match(v.text(v.content),/One shared/);assert.match(badgeText(v),/Questions \(1\)/);
 assert.match(afterClose,/Questions \(0\)/);
});
test("distinct missing URL keys in one project render and count",async t=>{
 const a={...decisionIssue(88,"First missing URL"),url:undefined},b={...decisionIssue(89,"Second missing URL"),url:undefined};
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:({projectId})=>pg(projectId==="project"?[a,b]:[]),getScopedDetail:({key})=>key===a.key?a:b});
 assert.match(badgeText(v),/Questions \(2\)/);assert.match(v.text(v.content),/First missing URL/);assert.match(v.text(v.content),/Second missing URL/);
});
for (const reversed of [false,true]) test("countercheck shared URL archive order "+reversed,async t=>{
 const departing={id:"third",title:"Archived checkout"},active={...decisionIssue(387,"Shared active issue"),projectId:"other"},old={...active,projectId:"third"};
 const gate=Promise.withResolvers();
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:active,getWork:projectWorkPage,extraProjects:[departing],getGlobalWork:()=>gate.promise});
 try{
 departing.archivedAt=createdAt;v.advance(2,false);await v.refresh();await settle();
 gate.resolve(pg(reversed?[active,old]:[old,active]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
 }finally{gate.resolve(pg([]));}
});
test("countercheck two unrelated missing URL rows",async t=>{
 const a={...decisionIssue(930,"Distinct first"),url:undefined},b={...decisionIssue(931,"Distinct second"),url:undefined};
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),getScopedPage:({projectId})=>pg(projectId==="project"?[a,b]:[]),getScopedDetail:({key})=>key===a.key?a:b});
 assert.match(badgeText(v),/Questions \(2\)/);
 v.href.hash="#questions/project";await v.refresh();await settle();await settle();
 assert.match(badgeText(v),/Questions \(2\)/);
 assert.match(v.text(v.content),/Distinct first/);assert.match(v.text(v.content),/Distinct second/);
});
test("countercheck scoped shared decision sends to chosen checkout",async t=>{
 const a={...decisionIssue(347,"Shared"),viewer:"owner"},b={...a,projectId:"other"};
 const v=await mountShellList(t,"#questions/other",undefined,{roles:[{project:"project",role:"Coordinator",thread:"alpha"},{project:"other",role:"Coordinator",thread:"bravo"}],decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),getScopedPage:({projectId})=>pg([projectId==="other"?b:a]),getScopedDetail:({projectId})=>projectId==="other"?b:a});
 await findControl(v.content,"Review decision").onclick();v.content.querySelector("textarea").value="yes";await findControl(v.content,"Submit answer").onclick();await settle();
 const writes=v.sockets.flatMap(s=>s.sent);assert.ok(writes.some(r=>r.tag==="issues.setState" && r.payload.projectId==="other"));assert.deepEqual(writes.filter(r=>r.tag==="orchestration.dispatchCommand").map(r=>r.payload.threadId),["bravo"]);
});
test("independent740 closed URL-less sibling leaves verified open row and count",async t=>{
 const a={...decisionIssue(88,"Closed first"),url:undefined},b={...decisionIssue(89,"Open second"),url:undefined};
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:({projectId})=>pg(projectId==="project"?[a,b]:[]),getScopedDetail:({key})=>key===a.key?{...a,state:{category:"closed"}}:b});
 assert.match(v.text(v.content),/Open second/);assert.match(badgeText(v),/Questions \(1\)/);
});
test("independent740 B detail closes while older A listing is held",async t=>{
 const a=decisionIssue(331,"Shared row"),b={...a,projectId:"other"},gate=Promise.withResolvers();
 let aReads=0,bDetails=0;
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),getScopedPage:({projectId})=>projectId==="project"?(aReads++,gate.promise):pg([b]),getScopedDetail:({projectId})=>projectId==="other"?(bDetails++,{...b,state:{category:"closed"}}):a});
 for(const id of ["project","other"]){const p=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:"+id);p.open=true;p.emit("toggle");await settle();await settle();}
 assert.ok(aReads && bDetails);assert.match(badgeText(v),/Questions \(0\)/);
 gate.resolve(pg([a]));await settle();await settle(); console.log("late A",badgeText(v),v.text(v.content));assert.match(badgeText(v),/Questions \(0\)/);
});
test("independent740 newer A positive survives held B detail closure",async t=>{
 const a=decisionIssue(331,"Shared row"),b={...a,projectId:"other"},gate=Promise.withResolvers();
 let aDetails=0,bDetails=0;
 const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([a,b]),getScopedPage:({projectId})=>pg([projectId==="project"?a:b]),getScopedDetail:({projectId})=>projectId==="other"?(bDetails++,gate.promise):(aDetails++,a)});
 for(const id of ["other","project"]){const p=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:"+id);p.open=true;p.emit("toggle");await settle();await settle();}
 assert.ok(aDetails && bDetails);gate.resolve({...b,state:{category:"closed"}});await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\)/);
});

for (const route of ["#questions/project","#questions"]) test("reviewer URL-less detail close "+route,async t=>{
 const a={...decisionIssue(81,"Closed missing URL"),url:undefined}, b={...decisionIssue(82,"Open missing URL"),url:undefined};
 const v=await mountShellList(t,route,undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:({projectId})=>pg(projectId==="project"?[a,b]:[]),getScopedDetail:({key})=>key===a.key?{...a,state:{category:"closed"}}:b});
 assert.match(v.text(v.content),/Open missing URL/);
});
test("reviewer older partial overlay missing URLs",async t=>{
 const a={...decisionIssue(81,"First"),url:undefined}, b={...decisionIssue(82,"Second"),url:undefined};
 const gate=Promise.withResolvers();const v=await mountShellList(t,"#projects/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>gate.promise,getScopedPage:()=>pg([a,b],[{message:"partial"}]),getScopedDetail:({key})=>key===a.key?a:b});
 await findControl(v.content,"Refresh Questions").onclick();await settle();gate.resolve(pg([]));await settle();await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
});
test("reviewer missing both keys and URLs",async t=>{
 const a={...decisionIssue(81,"First unknown"),url:undefined,key:undefined},b={...decisionIssue(82,"Second unknown"),url:undefined,key:undefined};
 const v=await mountShellList(t,"#questions/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:()=>pg([a,b]),getScopedDetail:()=>a});
 assert.match(v.text(v.content),/First unknown/);assert.match(v.text(v.content),/Second unknown/);
});
for(const partial of [false,true])test("alias checkout departure after global Questions "+partial,async t=>{
 const a=decisionIssue(782,"Survives archive"),b={...a,projectId:"other"};
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>pg([b]),getScopedPage:({projectId})=>pg(projectId==="project"?[a]:[b],partial?[{message:"partial"}]:[]),getScopedDetail:({projectId})=>projectId==="project"?a:b});
 v.advance(2,true);v.href.hash="#projects";await v.refresh();await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\+?\)/);
});

test("late global before partial shared reopen",async t=>{
 const a=decisionIssue(713,"Reopened shared issue"),b={...a,projectId:"other"};let closed=true;
 const gate=Promise.withResolvers();const v=await mountShellList(t,"#projects",undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:()=>gate.promise,getScopedPage:({projectId})=>pg([projectId==="project"?a:b],[{message:"incomplete"}]),getScopedDetail:({projectId})=>({...projectId==="project"?a:b,state:{category:closed?"closed":"open"}})});
 for(const id of ["project","other"]){closed=id==="project";const p=v.content.querySelectorAll("details").find(d=>d.dataset.dashboardKey==="project:"+id);p.open=true;p.emit("toggle");await settle();await settle();}
 gate.resolve(pg([]));await settle();await settle();assert.match(badgeText(v),/Questions \(1\+\)/);
});

test("additional repeated partial global URL-less known key",async t=>{
 const a={...decisionIssue(88,"Only pending decision"),url:undefined};
 let reads=0;
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:({projectId})=>projectId==="project"?(reads++,pg([{...a}],[{message:"partial tracker"}])):pg([]),getScopedDetail:()=>a});
 assert.match(badgeText(v),/Questions \(1\+\)/);
 await findControl(v.content,"Refresh Questions").onclick();await settle();await settle();
 assert.ok(reads>=2);
 assert.match(badgeText(v),/Questions \(1\+\)/);
});
test("additional two projects same missing URL key",async t=>{
 const a={...decisionIssue(88,"A closed"),url:undefined},b={...a,projectId:"other",title:"[Owner decision] B open"};
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:({projectId})=>pg(projectId==="project"?[a]:[b]),getScopedDetail:({projectId})=>projectId==="project"?{...a,state:{category:"closed"}}:b});
 assert.match(v.text(v.content),/B open/);assert.match(badgeText(v),/Questions \(1\)/);
});
test("independent partial repeat of identified URL-less issue",async t=>{
 let now=Date.now(), phase=0; t.mock.method(Date,"now",()=>now);
 const a={...decisionIssue(93,"URL-less stable tracker key"),url:undefined};
 const v=await mountShellList(t,"#projects",undefined,{getWork:projectWorkPage,getGlobalWork:()=>pg([{...a}],phase?[{message:"partial"}]:[])});
 assert.match(badgeText(v),/Questions \(1\)/);
 now+=16001;phase=1;await v.refresh();await settle();await settle();
 assert.match(badgeText(v),/Questions \(1\+\)/);
});
for (const route of ["#questions", "#projects"]) for (const partial of [true,false]) test("independent paginated "+route+" partial "+partial, async t=>{
 const a={...decisionIssue(823,"One paginated issue"),url:undefined};
 let pages=0;
 const listing=payload=>{
   if(payload.projectId==="other")return pg([]);
   pages++;
   return payload.cursors ? pg([{...a}],partial?[{message:"incomplete"}]:[]) : pg([{...a}],[],{github:"page2"});
 };
 const v=await mountShellList(t,route,undefined,{decisionFixture:a,getWork:projectWorkPage,getGlobalWork:(_,r)=>listing(r.payload),getScopedPage:listing,getScopedDetail:()=>a});
 assert.ok(pages>=2);
 assert.match(badgeText(v),partial?/Questions \(1\+\)/:/Questions \(1\)/);
});
for (const field of ["host","scope"]) test("independent distinct "+field, async t=>{
 const a={...decisionIssue(823,"First tracker"),url:undefined};
 const b={...a,[field]:field==="host"?"other.host":"other/repo",title:"[Owner decision] Second tracker"};
 let closed=false;
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:({projectId})=>pg(projectId==="project"?[a,b]:[],[{message:"incomplete"}]),getScopedDetail:p=>p[field]===a[field]&&closed?{...a,state:{category:"closed"}}:p[field]===a[field]?a:b});
 assert.match(badgeText(v),/Questions \(2\+\)/);
 closed=true;await findControl(v.content,"Refresh Questions").onclick();await settle();
 assert.match(badgeText(v),/Questions \(1\+\)/);assert.match(v.text(v.content),/Second tracker/);
 closed=false;await findControl(v.content,"Refresh Questions").onclick();await settle();
 assert.match(badgeText(v),/Questions \(2\+\)/);
});

test("review regression two URL-less cached backlog rows through failure", async t => {
  let failed=false;
  const v=await mountShellList(t,"#projects/project",undefined,{getWork(tag,id){
    const page=projectWorkPage(id);
    if(tag==="issues.list") {
      if(failed) page.errors=[{message:"review tracker offline"}];
      else page.entries=[{...decisionIssue(81,"Backlog first"),projectId:id,url:undefined},{...decisionIssue(82,"Backlog second"),projectId:id,url:undefined}];
    }
    return page;
  }});
  assert.match(v.text(),/Backlog first.*Backlog second/);
  failed=true; v.advance(2,false); v.emit({kind:"thread.updated",sequence:2}); await v.tick(500);
  assert.match(v.text(),/review tracker offline/);
  assert.match(v.text(),/Backlog first.*Backlog second/);
});
test("review regression two anonymous blank-key rows", async t=>{
  const a={...decisionIssue(81,"First unknown"),url:undefined,key:""},b={...decisionIssue(82,"Second unknown"),url:undefined,key:""};
  const v=await mountShellList(t,"#questions/project",undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:()=>pg([a,b]),getScopedDetail:()=>a});
  assert.match(v.text(v.content),/First unknown/);assert.match(v.text(v.content),/Second unknown/);
});
test('review probe anonymous membership after reorder and removal in expanded project', async t=>{
 const anon = title=>({...decisionIssue(61,title), key:'',url:undefined,displayKey:''});
 const a=anon('Amber missing'),b=anon('Blue survivor'),c=anon('Coral added');
 let rows=[a,b];
 const v=await mountShellList(t,'#projects/project',undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:()=>pg(rows),getScopedDetail:()=>b});
 const check=async()=>{await findControl(v.content,'Refresh Questions').onclick();await settle();};
 assert.match(v.text(v.content),/Amber missing/);
 const retiredReview=findControl(v.content,'Review decision');
 rows=[b,a];await check();
 rows=[b,c];await check();
 assert.deepEqual(['Amber missing','Blue survivor','Coral added'].map(x=>v.text(v.content).includes(x)),[false,true,true]);
 const before=v.sockets.flatMap(socket=>socket.sent).length; await retiredReview.onclick(); await settle();
 assert.equal(v.sockets.flatMap(socket=>socket.sent).length,before);
});
test('review probe partial backlog matrix and recovery',async t=>{
 const make=(title,key,host='github.com',scope='owner/repo')=>({...decisionIssue(61,title),url:undefined,key,host,scope});
 const rows=[make('Alpha keyed','9'),make('Beta host','9','other.example'),make('Gamma scope','9','github.com','other/repo'),make('Delta anon',''),make('Echo anon',undefined)];
 let phase=0;
 const v=await mountShellList(t,'#projects/project',undefined,{getWork:(tag,id)=>tag==='issues.list'?pg(phase===0?rows:phase===1?[{...rows[0],title:'New Alpha'}]:phase===4?[rows[1]]:[],phase>0&&phase<4?[{message:'tracker unavailable'}]:[]):projectWorkPage(id)});
 for(phase=1;phase<=4;phase++){
  v.advance(phase+1,false);v.emit({kind:'thread.updated',sequence:phase+1});await v.tick(500);
  const s=v.text(v.content); assert.deepEqual(['Alpha keyed','New Alpha','Beta host','Gamma scope','Delta anon','Echo anon'].map(x=>s.includes(x)),phase===4?[false,false,true,false,false,false]:[false,true,true,true,true,true]);
 }
});
const namedCards = v=>v.content.querySelectorAll('article').filter(p=>p.children.some(c=>c.tag==='h2' && ['Amber','Blue','Coral','Keyed','Renamed'].includes(c.textContent)));
const titles = v=>namedCards(v).map(p=>p.querySelector('h2').textContent);
test('audit ambiguous closed detail cannot retire both listed anonymous rows',async t=>{
 const a={...decisionIssue(61,'Amber'),url:undefined,key:''},b={...a,title:'[Owner decision] Blue'};
 const v=await mountShellList(t,'#projects/project',undefined,{decisionFixture:a,getWork:projectWorkPage,getScopedPage:()=>pg([a,b]),getScopedDetail:()=>({...a,state:{category:'closed'}})});
 assert.ok(titles(v).includes('Blue'),'Blue disappeared: '+JSON.stringify(titles(v)));
});
test('audit current keyed title after refresh',async t=>{
 let k=decisionIssue(22,'Keyed');
 const v=await mountShellList(t,'#projects/project',undefined,{decisionFixture:k,getWork:projectWorkPage,getScopedPage:()=>pg([k]),getScopedDetail:()=>k});
 assert.deepEqual(titles(v),['Keyed']);k={...k,title:'[Owner decision] Renamed'};
 await findControl(v.content,'Refresh Questions').onclick();await settle();
 assert.deepEqual(titles(v),['Renamed']);
});
test('shape-change on verified keyed form',async t=>{
 let k=decisionIssue(22,'Deploy to staging?','- [ ] Stage');
 const v=await mountShellList(t,'#projects/project',undefined,{roles:[{project:'project',role:'Coordinator',thread:'worker'}],decisionFixture:k,getWork:projectWorkPage,getScopedPage:()=>pg([k]),getScopedDetail:()=>k});
 await findControl(v.content,'Review decision').onclick();
 const draft=v.content.querySelector('textarea');draft.value='Yes to staging';
 k={...k,title:'[Owner decision] Deploy to production?',body:'- [ ] Production'};
 await findControl(v.content,'Refresh Questions').onclick();await settle();
 const submit=findControl(v.content,'Submit answer');
 if(submit&&!submit.disabled)await submit.onclick();await settle();
 const tags=v.sockets.flatMap(s=>s.sent).map(r=>r.tag).filter(x=>['issues.comment','orchestration.dispatchCommand','issues.setState'].includes(x));
 assert.deepEqual(tags,[]);
});
test("decision detail changed after review is rejected before claim or GitHub writes", async t => {
 let current=decisionIssue(23,"Deploy staging?");
 const listed=current;
 const v=await mountShellList(t,"#projects/project",undefined,{roles:[{project:"project",role:"Coordinator",thread:"worker"}],decisionFixture:listed,getWork:projectWorkPage,getScopedPage:()=>pg([listed]),getScopedDetail:()=>current});
 await findControl(v.content,"Review decision").onclick();
 v.content.querySelector("textarea").value="yes";
 current={...current,title:"[Owner decision] Deploy production?",body:"- [ ] Production"};
 await findControl(v.content,"Submit answer").onclick(); await settle();
 assert.match(v.text(v.content),/decision changed/i);
 assert.deepEqual(v.sockets.flatMap(s=>s.sent).filter(r=>["issues.comment","issues.setState","orchestration.dispatchCommand"].includes(r.tag)),[]);
});
for (const key of ["", undefined]) test("anonymous partial question refresh does not multiply rows " + String(key), async t => {
 let phase=0;
 const make=()=>({...decisionIssue(81,"Anonymous"),url:undefined,key});
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:make(),getWork:projectWorkPage,
  getScopedPage:({projectId})=>pg(projectId==="project"?[make()]:[],phase<3?[{message:"partial"}]:[]),getScopedDetail:()=>make()});
 assert.match(badgeText(v),/Questions \(1\+\)/);
 for(phase=1;phase<=3;phase++) { await findControl(v.content,"Refresh Questions").onclick(); await settle();
  assert.match(badgeText(v),phase<3?/Questions \(1\+\)/:/Questions \(1\)/); }
});
for (const key of ["", undefined]) test("anonymous partial Backlog refresh does not multiply rows " + String(key), async t => {
 let phase=0;
 const make=()=>({...decisionIssue(81,"Backlog anonymous"),url:undefined,key});
 const v=await mountShellList(t,"#projects/project",undefined,{getWork:(tag,id)=>tag==="issues.list"
   ? pg([make()],phase>0&&phase<4?[{message:"partial"}]:[]):projectWorkPage(id)});
 for(phase=1;phase<=4;phase++) {v.advance(phase+1,false);v.emit({kind:"thread.updated",sequence:phase+1});await v.tick(500);
  assert.equal((v.text(v.content).match(/Backlog anonymous/g)||[]).length,1);}
});
test("partial anonymous siblings retain observed multiplicity without accumulating copies", async t => {
 let phase=0; const make=name=>({...decisionIssue(81,name),url:undefined,key:""});
 const v=await mountShellList(t,"#questions",undefined,{decisionFixture:make("One"),getWork:projectWorkPage,
  getScopedPage:({projectId})=>pg(projectId==="project"?(phase===3?[make("One")]:[make("One"),make("Two")]):[],phase<3?[{message:"partial"}]:[]),getScopedDetail:()=>make("One")});
 assert.match(badgeText(v),/Questions \(2\+\)/);
 for(phase=1;phase<=3;phase++){await findControl(v.content,"Refresh Questions").onclick();await settle();
  assert.match(badgeText(v),phase<3?/Questions \(2\+\)/:/Questions \(1\)/);}
});

test("a changed decision can replace an undelivered claim only after fresh review", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdClaim: gate.promise, persistClaims: true });
  const submit = findControl(v.content, "Submit answer").onclick();
  while (!v.claims.length) await settle();
  v.issue.title = "[Owner decision] New decision";
  gate.resolve(); await submit;
  assert.deepEqual(v.writes, []);
  await findControl(v.content, "Refresh Questions").onclick(); await settle();
  await findControl(v.content, "Review decision").onclick();
  const field = v.content.querySelector("textarea");
  assert.equal(field.value, ""); assert.notEqual(field.readOnly, true);
  field.value = "New answer";
  await findControl(v.content, "Submit answer").onclick();
  assert.deepEqual(v.writes, ["issues.comment", "orchestration.dispatchCommand", "issues.setState"]);
});

test("a decision changed during the comment stops subsequent handoff mutations", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdComment: gate.promise });
  const submit = findControl(v.content, "Submit answer").onclick();
  while (!v.writes.includes("issues.comment")) await settle();
  v.issue.body = "Different decision";
  gate.resolve(); await submit;
  assert.deepEqual(v.writes, ["issues.comment"]);
});

test("partial anonymous backlog preserves distinct cached rows and duplicate multiplicity", async t => {
  let phase = 0;
  const make = title => ({ ...decisionIssue(81, title), url: undefined, key: "" });
  const v = await mountShellList(t, "#projects/project", undefined, { getWork: (tag, id) => tag === "issues.list"
    ? pg((phase === 0 ? ["Alpha", "Beta", "Beta"] : phase < 4 ? ["Beta"] : ["Coral"]).map(make), phase > 0 && phase < 4 ? [{ message: "partial" }] : []) : projectWorkPage(id) });
  for (phase = 1; phase <= 4; phase++) {
    v.advance(phase + 1, false); v.emit({ kind: "thread.updated", sequence: phase + 1 }); await v.tick(500);
    const content = v.text(v.content);
    assert.equal((content.match(/Alpha/g) || []).length, phase < 4 ? 1 : 0);
    assert.equal((content.match(/Beta/g) || []).length, phase < 4 ? 2 : 0);
    assert.equal((content.match(/Coral/g) || []).length, phase === 4 ? 1 : 0);
  }
});

test("long decision content uses a bounded full-content fingerprint for the handoff", async t => {
  const v = await mountDecisionAnswer(t, { issueBody: "x".repeat(20000) });
  await findControl(v.content, "Submit answer").onclick();
  assert.deepEqual(v.claimContents, [decisionFingerprint(v.issue)]);
  assert.equal(v.claimContents[0].length, 71);
  assert.deepEqual(v.writes, ["issues.comment", "orchestration.dispatchCommand", "issues.setState"]);
});

test("partial anonymous backlog keeps distinct rendered assignees, states and priorities", async t => {
  let phase = 0;
  const make = (login, state, label) => ({ ...decisionIssue(81, "Same title"), url: undefined, key: "", assignees: [{ login }], state: { name: state }, labels: [label] });
  const one = make("first-person", "Todo", "P0"), two = make("second-person", "Doing", "P1");
  const v = await mountShellList(t, "#projects/project", undefined, { getWork: (tag, id) => tag === "issues.list"
    ? pg(phase === 0 ? [one, two] : phase < 4 ? [{ ...two }] : [{ ...two }], phase > 0 && phase < 4 ? [{ message: "partial" }] : []) : projectWorkPage(id) });
  for (phase = 1; phase <= 4; phase++) {
    v.advance(phase + 1, false); v.emit({ kind: "thread.updated", sequence: phase + 1 }); await v.tick(500);
    const content = v.text(v.content);
    assert.equal((content.match(/first-person/g) || []).length, phase < 4 ? 1 : 0);
    assert.equal((content.match(/second-person/g) || []).length, 1);
    assert.equal((content.match(/Todo/g) || []).length, phase < 4 ? 1 : 0);
    assert.equal((content.match(/Doing/g) || []).length, 1);
  }
});

test("a changed decision during start stops before the first external write", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdStart: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.httpReads.includes("/desk/api/decision/start")) await settle();
  v.issue.body = "Changed while start was pending";
  gate.resolve(); await pending;
  assert.deepEqual(v.writes, []);
});

test("a conflicting answer marker added during start stops before external writes", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdStart: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.httpReads.includes("/desk/api/decision/start")) await settle();
  v.issue.comments.push({ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nAnother answer" });
  v.issue.commentCount = v.issue.comments.length;
  gate.resolve(); await pending;
  assert.deepEqual(v.writes, []);
});

test("partial anonymous backlog retains additions and numbers with normalized priority labels", async t => {
  let phase = 0;
  const make = (number, login, labels) => ({ ...decisionIssue(number, "Same row"), url: undefined, key: "", displayKey: "", number, assignees: [{ login }], labels });
  const alice = make(11, "Alice", [{ name: "P0", color: "red" }, { name: "P2", color: "blue" }]);
  const boris = make(22, "Boris", [{ name: "P2" }]);
  const clara = make(33, "Clara", ["P1"]);
  const aliceReordered = make(11, "Alice", [{ color: "blue", name: "P2" }, { color: "red", name: "P0" }]);
  const v = await mountShellList(t, "#projects/project", undefined, { getWork: (tag, id) => tag === "issues.list"
    ? pg(phase === 0 ? [alice, boris, boris] : phase < 4 ? [aliceReordered, clara] : [clara], phase > 0 && phase < 4 ? [{ message: "partial" }] : []) : projectWorkPage(id) });
  for (phase = 1; phase <= 4; phase++) {
    v.advance(phase + 1, false); v.emit({ kind: "thread.updated", sequence: phase + 1 }); await v.tick(500);
    const content = v.text(v.content);
    assert.equal((content.match(/Alice/g) || []).length, phase < 4 ? 1 : 0);
    assert.equal((content.match(/Boris/g) || []).length, phase < 4 ? 2 : 0);
    assert.equal((content.match(/Clara/g) || []).length, 1);
    assert.equal((content.match(/#11/g) || []).length, phase < 4 ? 1 : 0);
    assert.equal((content.match(/#22/g) || []).length, phase < 4 ? 2 : 0);
  }
});

test("partial anonymous rows distinguish number and normalize label object ordering", async t => {
  let phase = 0;
  const row = (number, labels) => ({ ...decisionIssue(number, "Identical"), key: "", url: undefined, displayKey: "", number, labels });
  const priority = row(11, [{ name: "P0", color: "red" }, { name: "P2", color: "blue" }]);
  const priorityReordered = row(11, [{ color: "blue", name: "P2" }, { color: "red", name: "P0" }]);
  const second = row(22, [{ name: "P2" }]);
  const v = await mountShellList(t, "#projects/project", undefined, { getWork: (tag, id) => tag === "issues.list"
    ? pg(phase === 0 ? [priority, second, second] : phase < 4 ? [priorityReordered, second] : [second], phase > 0 && phase < 4 ? [{ message: "partial" }] : []) : projectWorkPage(id) });
  for (phase = 1; phase <= 4; phase++) {
    v.advance(phase + 1, false); v.emit({ kind: "thread.updated", sequence: phase + 1 }); await v.tick(500);
    const content = v.text(v.content);
    assert.equal((content.match(/#11/g) || []).length, phase < 4 ? 1 : 0);
    assert.equal((content.match(/#22/g) || []).length, phase < 4 ? 2 : 1);
    assert.equal((content.match(/P0/g) || []).length, phase < 4 ? 1 : 0);
  }
});

for (const [label, change] of [["setState", i => { i.viewerPermissions.setState = false; }], ["comment", i => { i.viewerPermissions.comment = false; }], ["closing state", i => { i.states = []; }]]) {
  test(`${label} loss during start prevents every external mutation`, async t => {
    const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdStart: gate.promise });
    const pending = findControl(v.content, "Submit answer").onclick();
    while (!v.httpReads.includes("/desk/api/decision/start")) await settle();
    change(v.issue); gate.resolve(); await pending;
    assert.deepEqual(v.writes, []);
  });
}

test("fresh permission loss after a comment stops dispatch and close", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdComment: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.writes.includes("issues.comment")) await settle();
  v.issue.viewerPermissions.setState = false; gate.resolve(); await pending;
  assert.deepEqual(v.writes, ["issues.comment"]);
});

test("a conflicting newer answer marker during comment stops dispatch and close", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdComment: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.writes.includes("issues.comment")) await settle();
  v.issue.comments.push({ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nCurrent answer" },
    { author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nAnother answer" });
  v.issue.commentCount = v.issue.comments.length;
  gate.resolve(); await pending;
  assert.deepEqual(v.writes, ["issues.comment"]);
});

test("a conflicting newer answer marker during dispatch stops issue close", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdDispatch: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.writes.includes("orchestration.dispatchCommand")) await settle();
  v.issue.comments.push({ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nCurrent answer" },
    { author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nAnother answer" });
  v.issue.commentCount = v.issue.comments.length;
  gate.resolve(); await pending;
  assert.deepEqual(v.writes, ["issues.comment", "orchestration.dispatchCommand"]);
});

for (const route of ["#questions/project", "#projects/project"]) {
  for (const [label, target] of [
    ["foreign", [{ id: "bound", projectId: "other" }]],
    ["archived", [{ id: "bound", projectId: "project", archivedAt: createdAt }]],
    ["missing", []],
    ["ambiguous", [{ id: "bound", projectId: "project" }, { id: "bound", projectId: "other" }]],
  ]) test(`${route} rejects a ${label} coordinator thread`, async t => {
    const issue = { ...decisionIssue(1, "Coordinator validation"), viewer: "owner" };
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, getDecisionThreads: () => target });
    await findControl(v.content, "Review decision").onclick();
    const submit = findControl(v.content, "Submit answer");
    assert.ok(submit?.disabled);
    v.content.querySelector("textarea").value = "yes";
    await submit.onclick();
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
  });
  test(`${route} disables an in-flight decision when its coordinator thread leaves`, async t => {
    const issue = { ...decisionIssue(1, "Coordinator disappears"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers();
    let targets = [{ id: "bound", projectId: "project" }];
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, getDecisionThreads: () => targets, holdDecisionClaim: () => { started.resolve(); return gate.promise; } });
    await findControl(v.content, "Review decision").onclick();
    const submit = findControl(v.content, "Submit answer"); assert.equal(submit.disabled, false);
    v.content.querySelector("textarea").value = "yes";
    const pending = submit.onclick(); await started.promise;
    targets = [{ id: "bound", projectId: "other" }];
    v.advance(2, false);
    if (route.startsWith("#projects")) { v.emit({ kind: "thread.updated", sequence: 2 }); await v.tick(500); }
    gate.resolve(); await pending;
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
  });
}

test("incomplete or unknown decision comment history never authorizes a handoff", async t => {
  const issue = { ...decisionIssue(1, "Long history"), viewer: "owner", commentsCursor: "older-page" };
  const v = await mountDecisionIssues(t, [issue]);
  await findControl(v.content, "Review decision").onclick();
  assert.match(v.text(), /full answer history is unavailable/i);
  assert.equal(findControl(v.content, "Submit answer"), undefined);
  assert.equal(v.httpReads.includes("/desk/api/decision/claim"), false);
});

test("comment history becoming incomplete during start stops all external writes", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdStart: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.httpReads.includes("/desk/api/decision/start")) await settle();
  v.issue.commentsCursor = "older-page"; gate.resolve(); await pending;
  assert.deepEqual(v.writes, []);
});

for (const route of ["#questions/project", "#projects/project"]) test(`${route} permits a uniquely bound active same-project coordinator`, async t => {
  const issue = { ...decisionIssue(1, "Active coordinator"), viewer: "owner" };
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, getDecisionThreads: () => [{ id: "bound", projectId: "project" }] });
  await findControl(v.content, "Review decision").onclick();
  const submit = findControl(v.content, "Submit answer"); assert.equal(submit.disabled, false);
  v.content.querySelector("textarea").value = "yes"; await submit.onclick();
  const writes = v.sockets.flatMap(s => s.sent);
  assert.ok(writes.some(r => r.tag === "orchestration.dispatchCommand" && r.payload.threadId === "bound"));
  assert.ok(writes.some(r => r.tag === "issues.setState"));
});

test("missing comment pagination metadata fails closed", async t => {
  const issue = { ...decisionIssue(1, "Unknown history"), viewer: "owner" }; delete issue.commentsCursor;
  const v = await mountDecisionIssues(t, [issue]);
  await findControl(v.content, "Review decision").onclick();
  assert.match(v.text(), /full answer history is unavailable/i);
  assert.equal(findControl(v.content, "Submit answer"), undefined);
});

for (const [label, option, tag, expected] of [
  ["comment", "holdComment", "issues.comment", ["issues.comment"]],
  ["dispatch", "holdDispatch", "orchestration.dispatchCommand", ["issues.comment", "orchestration.dispatchCommand"]],
]) test(`incomplete comment history after ${label} stops remaining writes`, async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { [option]: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.writes.includes(tag)) await settle();
  v.issue.commentsCursor = "older-page"; gate.resolve(); await pending;
  assert.deepEqual(v.writes, expected);
});

for (const [label, olderAnswer] of [["matching", "yes"], ["conflicting", "no"]]) test(`incomplete history with an unseen ${label} older marker stops without pagination or writes`, async t => {
  const issue = { ...decisionIssue(1, "Older marker"), viewer: "owner", commentsCursor: "older-page", comments: Array.from({ length: 100 }, () => ({ author: { login: "someone" }, body: "ordinary" })) };
  const writes = [], older = [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\n" + olderAnswer }];
  const v = await mountDecisionIssues(t, [issue], { async handleRpc(tag) {
    writes.push(tag);
    if (tag === "issues.comments") return { _tag: "Success", value: { comments: older, nextCursor: "older-page" } };
    return { _tag: "Success", value: { sequence: 1 } };
  } });
  await findControl(v.content, "Review decision").onclick();
  assert.match(v.text(), /full answer history is unavailable/i);
  assert.equal(findControl(v.content, "Submit answer"), undefined);
  assert.deepEqual(writes, []);
});

for (const route of ["#questions/project", "#projects/project"]) {
  for (const [label, writable] of [["read-only", false], ["unknown", undefined]]) test(`${route} blocks ${label} issue scope at review`, async t => {
    const issue = { ...decisionIssue(1, "Scope"), viewer: "owner", writable };
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage });
    await findControl(v.content, "Review decision").onclick();
    assert.match(v.text(), /read-only/i); assert.equal(findControl(v.content, "Submit answer"), undefined);
  });
  test(`${route} stops a claimed decision when writable scope is lost`, async t => {
    const issue = { ...decisionIssue(1, "Scope changes"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers();
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, holdDecisionClaim: () => { started.resolve(); return gate.promise; } });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    const pending = findControl(v.content, "Submit answer").onclick(); await started.promise;
    issue.writable = false; gate.resolve(); await pending;
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
  });
  test(`${route} stops a claimed decision when the project is archived`, async t => {
    const issue = { ...decisionIssue(1, "Archived project"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers();
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, holdDecisionClaim: () => { started.resolve(); return gate.promise; } });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    const pending = findControl(v.content, "Submit answer").onclick(); await started.promise;
    v.advance(2, true); gate.resolve(); await pending;
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
  });
}

test("contradictory comment count blocks review", async t => {
  const issue = { ...decisionIssue(1, "Contradictory history"), viewer: "owner", commentCount: 1 };
  const v = await mountDecisionIssues(t, [issue]);
  await findControl(v.content, "Review decision").onclick();
  assert.match(v.text(), /full answer history is unavailable/i); assert.equal(findControl(v.content, "Submit answer"), undefined);
});

test("comment count becoming inconsistent during start blocks external writes", async t => {
  const gate = Promise.withResolvers(), v = await mountDecisionAnswer(t, { holdStart: gate.promise });
  const pending = findControl(v.content, "Submit answer").onclick();
  while (!v.httpReads.includes("/desk/api/decision/start")) await settle();
  v.issue.commentCount = 1; gate.resolve(); await pending;
  assert.deepEqual(v.writes, []);
});

for (const route of ["#questions/project", "#projects/project"]) for (const [stage, expected] of [["issues.comment", ["issues.comment"]], ["orchestration.dispatchCommand", ["issues.comment", "orchestration.dispatchCommand"]]]) test(`${route} stops remaining writes when scope becomes read-only during ${stage}`, async t => {
  const issue = { ...decisionIssue(1, "Scope during handoff"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers();
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, holdDecisionWrite: r => { if (r.tag === stage) { started.resolve(); return gate.promise; } } });
  await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
  const pending = findControl(v.content, "Submit answer").onclick(); await started.promise;
  issue.writable = false; gate.resolve(); await pending;
  const tags = v.sockets.flatMap(s => s.sent).map(r => r.tag).filter(tag => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(tag));
  assert.deepEqual(tags, expected);
});

for (const route of ["#questions/project", "#projects/project"]) {
  for (const kind of ["project", "thread"]) {
    test(`${route} blocks an active and archived duplicate ${kind} before claim`, async t => {
      const issue = { ...decisionIssue(1, "Duplicate identity"), viewer: "owner" }, extraProjects = [];
      const threads = [{ id: "bound", projectId: "project" }];
      if (kind === "project") extraProjects.push({ id: "project", title: "Archived", archivedAt: createdAt });
      else threads.push({ id: "bound", projectId: "other", archivedAt: createdAt });
      const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, extraProjects, getDecisionThreads: () => threads });
      await findControl(v.content, "Review decision").onclick();
      assert.equal(findControl(v.content, "Submit answer").disabled, true);
    });
    for (const stage of ["claim", "start", "issues.comment", "orchestration.dispatchCommand"]) test(`${route} stops after archived duplicate ${kind} arrives during ${stage}`, async t => {
      const issue = { ...decisionIssue(1, "Duplicate identity"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers(), extraProjects = [];
      const threads = [{ id: "bound", projectId: "project" }];
      const hold = () => { started.resolve(); return gate.promise; };
      const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, extraProjects, getDecisionThreads: () => threads,
        holdDecisionClaim: stage === "claim" ? hold : undefined, holdDecisionStart: stage === "start" ? hold : undefined, holdDecisionWrite: r => r.tag === stage ? hold() : undefined });
      await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
      const pending = findControl(v.content, "Submit answer").onclick(); await started.promise;
      if (kind === "project") extraProjects.push({ id: "project", title: "Archived", archivedAt: createdAt });
      else threads.push({ id: "bound", projectId: "other", archivedAt: createdAt });
      gate.resolve(); await pending;
      const tags = v.sockets.flatMap(s => s.sent).map(r => r.tag).filter(tag => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(tag));
      assert.deepEqual(tags, stage === "orchestration.dispatchCommand" ? ["issues.comment", "orchestration.dispatchCommand"] : stage === "issues.comment" ? ["issues.comment"] : []);
    });
  }
  for (const [label, receipt, close] of [["missing", {}, false], ["negative", { sequence: -1 }, false], ["valid", { sequence: 1 }, true]]) test(`${route} ${label} dispatch receipt ${close ? "permits" : "blocks"} close`, async t => {
    const issue = { ...decisionIssue(1, "Receipt check"), viewer: "owner" };
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, getDecisionDispatchReceipt: () => receipt });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    await findControl(v.content, "Submit answer").onclick();
    assert.equal(v.sockets.flatMap(s => s.sent).some(r => r.tag === "issues.setState"), close);
  });
  for (const stage of ["issues.comment", "orchestration.dispatchCommand"]) test(`${route} stops when saved marker is removed during ${stage}`, async t => {
    const issue = { ...decisionIssue(1, "Withdrawn answer"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers();
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage, holdDecisionWrite: r => { if (r.tag === stage) { started.resolve(); return gate.promise; } } });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    const pending = findControl(v.content, "Submit answer").onclick(); await started.promise;
    issue.comments[0].body = "Answer withdrawn"; gate.resolve(); await pending;
    const tags = v.sockets.flatMap(s => s.sent).map(r => r.tag).filter(tag => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(tag));
    assert.deepEqual(tags, stage === "issues.comment" ? ["issues.comment"] : ["issues.comment", "orchestration.dispatchCommand"]);
  });
}

for (const route of ["#questions/project", "#projects/project"]) for (const stage of ["claim", "start"]) test(`${route} refuses to recreate a previously observed marker removed during ${stage}`, async t => {
  const issue = { ...decisionIssue(1, "Saved answer"), viewer: "owner", comments: [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nyes" }], commentCount: 1 };
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), hold = () => { started.resolve(); return gate.promise; };
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
    getDecisionReservation: () => ({ answer: "yes", content: decisionFingerprint(issue), deliveryStarted: true }),
    holdDecisionClaim: stage === "claim" ? hold : undefined, holdDecisionStart: stage === "start" ? hold : undefined });
  await findControl(v.content, "Review decision").onclick();
  const pending = findControl(v.content, "Finish handoff").onclick(); await started.promise;
  issue.comments[0].body = "Answer withdrawn"; gate.resolve(); await pending;
  assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
});

test("dirty team setup cannot create threads after its project is archived", async t => {
  const v = await mountShellList(t, "#projects/project", undefined, { trackRoles: true, modelSelection: { provider: "codex", model: "fixture" }, holdCreate: () => {} });
  const role = v.content.querySelectorAll("input").find(x => x.placeholder === "Role, e.g. Coordinator"); role.value = "My draft";
  const setup = findControl(v.content, "Set up missing team roles");
  v.advance(2, true); v.emit({ kind: "project.updated", sequence: 2 }); await v.tick(500); await settle();
  assert.equal(role.value, "My draft"); await setup.onclick();
  assert.equal(v.sockets.flatMap(s => s.sent).filter(r => r.tag === "orchestration.dispatchCommand" && r.payload.type === "thread.create").length, 0);
});

test("dirty role assignment cannot bind an active thread after its project is archived", async t => {
  const v = await mountShellList(t, "#projects/project", undefined, { trackRoles: true, getDecisionThreads: () => [{ id: "active-thread", projectId: "project", title: "Active" }] });
  const role = v.content.querySelectorAll("input").find(x => x.placeholder === "Role, e.g. Coordinator"); role.value = "Coordinator";
  v.content.querySelector("select").value = "active-thread"; const assign = findControl(v.content, "Assign role");
  v.advance(2, true); v.emit({ kind: "project.updated", sequence: 2 }); await v.tick(500); await settle();
  assert.equal(role.value, "Coordinator"); await assign.onclick(); assert.deepEqual(v.roleAssignments, []);
});

for (const route of ["#questions/project", "#projects/project"]) test(`${route} finishes a saved answer when its marker remains unchanged`, async t => {
  const issue = { ...decisionIssue(1, "Saved answer"), viewer: "owner", comments: [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nyes" }], commentCount: 1 };
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
    getDecisionReservation: () => ({ answer: "yes", content: decisionFingerprint(issue), deliveryStarted: true }) });
  await findControl(v.content, "Review decision").onclick(); await findControl(v.content, "Finish handoff").onclick();
  const tags = v.sockets.flatMap(s => s.sent).map(r => r.tag).filter(tag => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(tag));
  assert.deepEqual(tags, ["orchestration.dispatchCommand", "issues.setState"]);
});

test("team setup refuses an active project with an archived duplicate identity", async t => {
  const v = await mountShellList(t, "#projects/project", undefined, { trackRoles: true, modelSelection: { provider: "codex", model: "fixture" }, holdCreate: () => {}, extraProjects: [{ id: "project", title: "old", archivedAt: createdAt }] });
  await findControl(v.content, "Set up missing team roles").onclick();
  assert.equal(v.sockets.flatMap(s => s.sent).filter(r => r.tag === "orchestration.dispatchCommand" && r.payload.type === "thread.create").length, 0);
});

test("manual role assignment refuses a duplicated selected thread identity", async t => {
  const v = await mountShellList(t, "#projects/project", undefined, { trackRoles: true, getDecisionThreads: () => [{ id: "active-thread", projectId: "project", title: "Active" }, { id: "active-thread", projectId: "other", archivedAt: createdAt }] });
  v.content.querySelectorAll("input").find(x => x.placeholder === "Role, e.g. Coordinator").value = "Coordinator";
  v.content.querySelector("select").value = "active-thread";
  await findControl(v.content, "Assign role").onclick(); assert.deepEqual(v.roleAssignments, []);
});

test("a legacy reservation without an environment stays quarantined in Questions", async (t) => {
  const issue = { ...decisionIssue(1, "Legacy answer"), viewer: "owner" };
  const view = await mountShellList(t, "#questions/project", undefined, {
    decisionFixture: issue, getWork: projectWorkPage,
    roles: [{ project: "project", role: "Coordinator", thread: "bound" }],
    getDecisionReservation: () => ({ answer: null, legacyUnassigned: true }),
  });
  await findControl(view.content, "Review decision").onclick();
  assert.match(view.text(), /older answer needs owner reconciliation/);
  assert.equal(findControl(view.content, "Finish handoff"), undefined);
  assert.equal(findControl(view.content, "Submit answer"), undefined);
});

for (const route of ["#questions/project", "#projects/project"]) {
  const writeTags = ["issues.comment", "orchestration.dispatchCommand", "issues.setState"];
  for (const [index, blocked] of writeTags.entries()) {
    test(`${route} refuses ${blocked} on a foreign ticket after a matching decision preflight`, async (t) => {
      const issue = { ...decisionIssue(1, "Switch during handoff"), viewer: "owner" };
      const held = Promise.withResolvers(), entered = Promise.withResolvers();
      let nextTicket = 0;
      const view = await mountShellList(t, route, undefined, {
        roles: [{ project: "project", role: "Coordinator", thread: "bound" }],
        decisionFixture: issue, getWork: projectWorkPage,
        holdDecisionStart: () => { nextTicket = 1; },
        holdTicket: () => {
          if (nextTicket > 0 && nextTicket++ === 2 + index * 2) {
            entered.resolve();
            return held.promise;
          }
        },
      });
      await findControl(view.content, "Review decision").onclick();
      view.content.querySelector("textarea").value = "yes";
      const submission = findControl(view.content, "Submit answer").onclick();
      await Promise.race([entered.promise, submission]);
      assert.equal(nextTicket, 3 + index * 2);
      view.switchEnvironment("B");
      held.resolve();
      await submission;
      const writes = view.sockets.filter(socket => socket.sent.some(frame => writeTags.includes(frame.tag)));
      assert.deepEqual(writes.map(socket => socket.sent.at(-1).tag), writeTags.slice(0, index));
      assert.ok(writes.every(socket => socket.sent[0].tag === "server.getConfig"));
      assert.match(view.text(), /T3 environment changed or could not be verified/);
    });
  }
}

for (const route of ["#questions/project", "#projects/project"]) {
  test(`${route} retries on the same card after the comment ticket fails before send`, async t => {
    const issue = { ...decisionIssue(1, "Ticket failure"), viewer: "owner" }; let afterStart = 0, failOnce = true;
    const v = await mountShellList(t, route, undefined, { decisionFixture: issue, getWork: projectWorkPage, roles: [{ project: "project", role: "Coordinator", thread: "bound" }],
      holdDecisionStart: () => { afterStart = 1; }, holdTicket: () => { if (afterStart > 0 && afterStart++ === 2 && failOnce) { failOnce = false; throw Error("fixture ticket unavailable"); } } });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    await findControl(v.content, "Submit answer").onclick();
    assert.equal(failOnce, false);
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
    await findControl(v.content, "Finish handoff").onclick();
    assert.deepEqual(v.sockets.flatMap(s => s.sent).map(r => r.tag).filter(tag => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(tag)), ["issues.comment", "orchestration.dispatchCommand", "issues.setState"]);
  });
  for (const stage of ["claim", "start"]) test(`${route} reopened started claim cannot restore a withdrawn marker after ${stage}`, async t => {
    const issue = { ...decisionIssue(1, "Saved answer"), viewer: "owner", comments: [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nyes" }], commentCount: 1 };
    const gate = Promise.withResolvers(), started = Promise.withResolvers(), hold = () => { started.resolve(); return gate.promise; };
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
      getDecisionReservation: () => ({ answer: "yes", content: decisionFingerprint(issue), deliveryStarted: true }), holdDecisionClaim: stage === "claim" ? hold : undefined, holdDecisionStart: stage === "start" ? hold : undefined });
    await findControl(v.content, "Review decision").onclick(); const pending = findControl(v.content, "Finish handoff").onclick(); await started.promise;
    issue.comments[0].body = "Answer withdrawn"; gate.resolve(); await pending;
    await v.refresh(); await settle(); await findControl(v.content, "Review decision").onclick();
    assert.match(v.text(), /cannot be safely matched/i); assert.equal(findControl(v.content, "Finish handoff"), undefined);
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
  });
}

for (const route of ["#questions/project", "#projects/project"]) {
  test(`${route} stale card cannot reclaim another reader's started delivery without a marker`, async t => {
    const issue = { ...decisionIssue(1, "Stale reader"), viewer: "owner" };
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
      getDecisionClaim: () => ({ lease: "fixture", priorStarted: true, priorPending: true, previousVersion: 1, claimVersion: 2, markerSeen: false }) });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    await findControl(v.content, "Submit answer").onclick();
    assert.match(v.text(), /cannot be safely matched/i);
    assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
  });
  test(`${route} persists a marker observed before the first claim across a remount`, async t => {
    const issue = { ...decisionIssue(1, "Observed before claim"), viewer: "owner" }, gate = Promise.withResolvers(), started = Promise.withResolvers();
    let stored = false;
    const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
      getDecisionReservation: () => stored ? { answer: "yes", content: decisionFingerprint(issue), deliveryStarted: false, markerSeen: true } : { answer: null },
      holdDecisionClaim: () => { started.resolve(); return gate.promise; },
      getDecisionClaim: input => { stored = input.markerObserved; return { lease: "fixture", priorStarted: false, priorPending: false, previousVersion: 0, claimVersion: 1, markerSeen: input.markerObserved }; } });
    await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
    issue.comments.push({ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nyes" }); issue.commentCount = 1;
    const pending = findControl(v.content, "Submit answer").onclick(); await started.promise;
    issue.comments[0].body = "withdrawn"; gate.resolve(); await pending;
    assert.equal(stored, true); await v.refresh(); await settle(); await findControl(v.content, "Review decision").onclick();
    assert.match(v.text(), /cannot be safely matched/i); assert.equal(findControl(v.content, "Finish handoff"), undefined);
  });
}

for (const route of ["#questions/project", "#projects/project"]) test(`${route} stale card respects an intervening persisted marker observation`, async t => {
  const issue = { ...decisionIssue(1, "Stale marker evidence"), viewer: "owner" };
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
    getDecisionClaim: () => ({ lease: "fixture", priorStarted: false, priorPending: false, previousVersion: 1, claimVersion: 2, markerSeen: true }) });
  await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
  await findControl(v.content, "Submit answer").onclick();
  assert.match(v.text(), /cannot be safely matched/i);
  assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
});

for (const route of ["#questions/project", "#projects/project"]) test(`${route} persists a post-claim marker before a target bootstrap failure`, async t => {
  const issue = { ...decisionIssue(1, "Marker after claim"), viewer: "owner" }; let markerSeen = false, claimed = false, failTarget = false;
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
    getDecisionReservation: () => claimed ? { answer: "yes", content: decisionFingerprint(issue), deliveryStarted: false, markerSeen } : { answer: null },
    getDecisionClaim: () => { claimed = true; issue.comments = [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nyes" }]; issue.commentCount = 1; failTarget = true; return { lease: "fixture", priorStarted: false, priorPending: false, previousVersion: 0, claimVersion: 1, markerSeen: false }; },
    onDecisionObserve: () => { markerSeen = true; }, holdBootstrap: () => { if (failTarget) { failTarget = false; throw Error("target read offline"); } } });
  await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
  await findControl(v.content, "Submit answer").onclick(); assert.equal(markerSeen, true);
  issue.comments = []; issue.commentCount = 0; await v.refresh(); await settle(); await findControl(v.content, "Review decision").onclick();
  assert.match(v.text(), /cannot be safely matched/i);
  assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
});

for (const route of ["#questions/project", "#projects/project"]) test(`${route} retains claim uncertainty if saving a newly observed marker fails`, async t => {
  const issue = { ...decisionIssue(1, "Observe offline"), viewer: "owner" }; let claimed = false;
  const v = await mountShellList(t, route, undefined, { roles: [{ project: "project", role: "Coordinator", thread: "bound" }], decisionFixture: issue, getWork: projectWorkPage,
    getDecisionReservation: () => claimed ? { answer: "yes", content: decisionFingerprint(issue), deliveryStarted: false, markerSeen: true } : { answer: null },
    getDecisionClaim: () => { claimed = true; issue.comments = [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\nyes" }]; issue.commentCount = 1; return { lease: "fixture", priorStarted: false, priorPending: false, previousVersion: 0, claimVersion: 1, markerSeen: false }; },
    onDecisionObserve: () => { throw Error("observation write failed"); } });
  await findControl(v.content, "Review decision").onclick(); v.content.querySelector("textarea").value = "yes";
  await findControl(v.content, "Submit answer").onclick();
  issue.comments = []; issue.commentCount = 0; await v.refresh(); await settle(); await findControl(v.content, "Review decision").onclick();
  assert.match(v.text(), /cannot be safely matched/i);
  assert.deepEqual(v.sockets.flatMap(s => s.sent).filter(r => ["issues.comment", "orchestration.dispatchCommand", "issues.setState"].includes(r.tag)), []);
});


test("Questions sends a verified cross-project handoff only when the owner presses Send to Approvals", async (t) => {
  const view = await mountApproval(t, { activityRoles: [
    { project: "home", role: "Approvals", thread: "approver", approvalAuthority: 1 },
    { project: "project", role: "Writer", thread: "worker" },
  ] });
  const activity = () => view.calls.filter((call) => call.route === "/desk/api/approval/activity");
  assert.deepEqual(activity(), []);
  const send = findControl(view.card, "Send to Approvals");
  assert.equal(send.hidden, false);
  assert.equal(send.disabled, false);
  await send.onclick();
  const [call] = activity();
  assert.match(call.body.reviewedCard, /^[a-f0-9]{64}$/);
  assert.deepEqual({ ...call.body, reviewedCard: undefined }, {
    expectedEnvironmentId: "fixture", projectId: "project", threadId: "worker",
    requestId: "request-1", approverThreadId: "approver", reviewedCard: undefined,
  });
  assert.match(view.text(view.card), /T3 recorded the handoff. Provider delivery is unverified/);
  assert.deepEqual(approvalPosts(view), []);
});


test("Questions preserves a long Claude ID on approval and handoff", async (t) => {
  const requestId = longApprovalId();
  const view = await mountApproval(t, { requestId, activityRoles: [
    { project: "home", role: "Approvals", thread: "approver", approvalAuthority: 1 },
    { project: "project", role: "Writer", thread: "worker" },
  ] });
  await findControl(view.card, "Send to Approvals").onclick();
  await findControl(view.card, "Deny this request").onclick();
  assert.equal(view.calls.find(call => call.route === "/desk/api/approval/activity").body.requestId, requestId);
  assert.equal(approvalPosts(view)[0].body.requestId, requestId);
  assert.ok(view.text(view.card).includes(requestId));
});

test("Questions leaves a request beyond the desk ID budget to native T3", async (t) => {
  const view = await mountApproval(t, { requestId: "x".repeat(8193) });
  assert.match(view.text(view.card), /Review approval in T3/);
  assert.equal(findControl(view.card, "Approve this request"), undefined);
  assert.equal(findControl(view.card, "Deny this request"), undefined);
  assert.deepEqual(approvalPosts(view), []);
});

test("embedded Projects keeps a role draft and iframe while reconciling a shell update", async t => {
  const view = await mountShellList(t, "#workspace", null, { strip: true });
  const projectPanel = view.elements.get("#desk-projects");
  const button = view.elements.get("#projects-toggle");
  const frame = view.workspace.querySelector("iframe");
  assert.equal(projectPanel.hidden, true);
  button.onclick();
  await view.tick(0);
  const project = [...projectPanel.descendants()].find(node => node.dataset.dashboardKey === "project:project");
  assert.ok(project);
  project.open = true;
  project.emit("toggle");
  await settle();
  const field = project.querySelector("input");
  field.value = "Reviewer 2";
  view.advance(2, false);
  view.emit({ kind: "event", sequence: 2 });
  await view.tick(500);
  await settle();
  assert.equal(project.querySelector("input"), field);
  assert.equal(field.value, "Reviewer 2");
  assert.equal(view.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  view.advance(3, true);
  view.emit({ kind: "event", sequence: 3 });
  await view.tick(500);
  await settle();
  assert.equal(projectPanel.contains(project), false);
  assert.equal(frame.srcAssignments.length, 1);
  view.advance(4, false);
  await reconnectProjectsShell(view, 4);
  assert.match(view.text(projectPanel), /Fixture project.*Fixture thread/);
  assert.equal(view.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  button.onclick();
  assert.equal(projectPanel.hidden, true);
});

for (const order of ["Projects first", "held Inbox read first", "held Inbox read first and Projects fails"])
for (const editor of order.endsWith("fails") ? ["idle"] : ["idle", "focused", "unsent draft"]) test(
  `Inbox consumes the shell rename with ${order} and editor state: ${editor}`,
  async t => {
    const held = Promise.withResolvers();
    let bootstraps = 0, holdNext = false, failNext = false;
    const v = await mountShellList(t, "#inbox", undefined, {
      strip: true,
      holdBootstrap() {
        bootstraps++;
        if (holdNext) { holdNext = false; return held.promise; }
        if (failNext) {
          failNext = false;
          return Response.json({ error: "Fixture Projects bootstrap unavailable" }, { status: 503 });
        }
      },
    });
    const streams = () => v.sockets.filter(s => !s.closed && s.sent.some(r => r.tag === "orchestration.subscribeShell"));
    const emit = (socket, item) => socket.onmessage({ data: JSON.stringify({
      _tag: "Chunk", requestId: "1", values: [item],
    }) });
    const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
    try {
      const [inboxStream] = streams(), frame = v.workspace.querySelector("iframe");
      toggle.onclick();
      await v.tick(0);
      const projectsStream = streams().find(s => s !== inboxStream);
      assert.ok(projectsStream);
      const name = () => v.content.querySelector("ol").querySelector("strong").textContent;
      const recipient = () => v.content.querySelector("select").querySelector("option").textContent;
      const draft = v.content.querySelector("textarea");
      if (editor === "focused") document.activeElement = draft;
      if (editor === "unsent draft") draft.value = "Unsent Inbox draft";
      assert.equal(name(), "Fixture thread");
      v.updateWorker({ title: "Renamed worker" });
      v.advance(2, false);
      const update = { kind: "thread.updated", sequence: 2 };
      const beforeOverlap = bootstraps;
      const inboxFirst = order.startsWith("held Inbox");
      const failedProjects = order.endsWith("fails");
      if (inboxFirst) {
        holdNext = true;
        emit(inboxStream, update);
        await v.tick(500);
        assert.equal(bootstraps, beforeOverlap + 1);
      }
      failNext = failedProjects;
      emit(projectsStream, update);
      await v.tick(500);
      await v.tick(0);
      if (inboxFirst) {
        assert.equal(bootstraps, beforeOverlap + 2);
        assert.doesNotMatch(v.text(panel), /Renamed worker/);
        held.resolve();
        await v.tick(0);
      }
      if (failedProjects) assert.doesNotMatch(v.text(panel), /Renamed worker/);
      else assert.match(v.text(panel), /Renamed worker/);
      assert.equal(name(), "Fixture thread");
      const beforeInbox = bootstraps;
      if (order === "Projects first") {
        emit(inboxStream, update);
        await v.tick(500);
        assert.equal(bootstraps, beforeInbox + 1);
      } else {
        await v.tick(2000);
        assert.equal(bootstraps, beforeInbox + (editor === "idle" ? 1 : 0));
      }
      await v.tick(0);
      if (editor !== "idle") {
        assert.equal(v.content.querySelector("textarea"), draft);
        assert.equal(draft.value, editor === "unsent draft" ? "Unsent Inbox draft" : "");
        if (editor === "focused") assert.equal(document.activeElement, draft);
        assert.equal(name(), "Fixture thread");
        const pause = findControl(v.content, "Refresh and discard unsent edits");
        assert.equal(pause.parent.hidden, false);
        draft.value = "";
        document.activeElement = null;
        v.events.get("input")?.();
        await v.tick(500);
      }
      assert.equal(name(), "Renamed worker");
      assert.match(recipient(), /Renamed worker/);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
      if (inboxFirst) {
        await v.tick(0);
        const settledReads = bootstraps;
        await v.tick(4000);
        assert.equal(bootstraps, settledReads);
      }
      if (editor === "idle") {
        const [currentInbox] = streams();
        const sameSequence = { kind: "snapshot", snapshot: { snapshotSequence: 2 } };
        const settledEditor = v.content.querySelector("textarea");
        const beforeReconnect = bootstraps;
        emit(currentInbox, sameSequence);
        await v.tick(500);
        assert.equal(bootstraps, beforeReconnect + 1);
        assert.equal(v.content.querySelector("textarea"), settledEditor);
        assert.equal(v.workspace.querySelector("iframe"), frame);
        settledEditor.value = "Old environment draft";
        document.activeElement = settledEditor;
        v.switchEnvironment("other-environment");
        v.updateWorker({ title: "Other environment worker" });
        const priorStreams = new Set(streams());
        currentInbox.onclose();
        await v.tick(1000);
        const reconnectedInbox = streams().find(s => !priorStreams.has(s));
        assert.ok(reconnectedInbox);
        emit(reconnectedInbox, sameSequence);
        await v.tick(500);
        assert.equal(name(), "Other environment worker");
        assert.match(recipient(), /Other environment worker/);
        assert.notEqual(v.content.querySelector("textarea"), settledEditor);
        const replacement = v.workspace.querySelector("iframe");
        assert.ok(replacement && replacement !== frame);
        assert.equal(replacement.srcAssignments.length, 1);
      }
    } finally {
      held.resolve();
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

for (const order of ["Projects first", "Inbox first"])
for (const editor of ["focused role input", "unfocused role draft"]) test(
  `Inbox pauses for an embedded Projects ${editor} with ${order}`,
  async t => {
    const v = await mountShellList(t, "#inbox", undefined, { strip: true });
    const streams = () => v.sockets.filter(s => !s.closed && s.sent.some(r => r.tag === "orchestration.subscribeShell"));
    const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
    try {
      const [inboxStream] = streams(), frame = v.workspace.querySelector("iframe");
      toggle.onclick();
      await v.tick(0);
      const projectsStream = streams().find(s => s !== inboxStream);
      assert.ok(projectsStream);
      const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
      project.open = true;
      project.emit("toggle");
      await settle();
      const field = project.querySelector("input");
      const draft = editor === "unfocused role draft" ? "Reviewer 2" : "";
      field.value = draft;
      if (!draft) document.activeElement = field;
      const inboxName = () => v.content.querySelector("ol").querySelector("strong").textContent;
      const pause = findControl(v.content, "Refresh and discard unsent edits").parent;
      assert.equal(pause.hidden, true);
      assert.equal(inboxName(), "Fixture thread");
      v.updateWorker({ title: "Renamed worker" });
      v.advance(2, false);
      const streamsInOrder = order === "Projects first" ? [projectsStream, inboxStream] : [inboxStream, projectsStream];
      for (const stream of streamsInOrder) {
        assert.ok(streams().includes(stream));
        stream.onmessage({ data: JSON.stringify({
          _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", sequence: 2 }],
        }) });
        await v.tick(500);
        await v.tick(0);
        assert.ok(panel.contains(field));
        assert.equal(field.value, draft);
        if (!draft) assert.equal(document.activeElement, field);
      }
      assert.match(v.text(panel), /Renamed worker/);
      assert.equal(inboxName(), "Fixture thread");
      assert.equal(pause.hidden, false);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
      field.value = "";
      document.activeElement = null;
      v.events.get(draft ? "input" : "focusout")?.();
      await v.tick(500);
      assert.equal(inboxName(), "Renamed worker");
      assert.equal(findControl(v.content, "Refresh and discard unsent edits").parent.hidden, true);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
    } finally {
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

for (const scenario of [
  "visible recorded answer", "collapsed recorded answer", "hidden recorded answer",
  "hidden edited answer", "focused editable answer", "pending recorded handoff",
]) test(`Inbox refresh ${scenario.endsWith("recorded answer") ? "continues with a CRLF" : "pauses for a"} ${scenario} in embedded Projects`, async t => {
  const recorded = !["hidden edited answer", "focused editable answer"].includes(scenario);
  const pending = scenario === "pending recorded handoff";
  const claimStarted = Promise.withResolvers(), allowClaim = Promise.withResolvers();
  const savedAnswer = "yes\r\nsecond line";
  const issue = { ...decisionIssue(1, "Saved answer"), viewer: "owner", comments: recorded
    ? [{ author: { login: "owner" }, body: "<!-- t3shepard-owner-answer -->\n" + savedAnswer }] : [] };
  issue.commentCount = issue.comments.length;
  const v = await mountShellList(t, "#inbox", undefined, {
    strip: true, roles: [{ project: "project", role: "Coordinator", thread: "bound" }],
    decisionFixture: issue, getWork: projectWorkPage,
    getDecisionReservation: () => recorded
      ? { answer: savedAnswer, content: decisionFingerprint(issue), deliveryStarted: true } : { answer: null },
    holdDecisionClaim: pending ? () => { claimStarted.resolve(); return allowClaim.promise; } : undefined,
  });
  const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
  let handoff;
  try {
    const inboxStream = v.sockets.find(s => s.sent.some(r => r.tag === "orchestration.subscribeShell"));
    const frame = v.workspace.querySelector("iframe");
    toggle.onclick();
    await v.tick(0);
    const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
    project.open = true;
    project.emit("toggle");
    await settle();
    await findControl(project, "Review decision").onclick();
    const field = project.querySelector("textarea");
    assert.ok(field);
    assert.equal(Boolean(field.readOnly), recorded);
    assert.equal(field.value, recorded ? "yes\nsecond line" : "");
    if (scenario === "hidden edited answer") field.value = "no";
    if (scenario === "focused editable answer") document.activeElement = field;
    if (pending) {
      const finish = findControl(project, "Finish handoff");
      handoff = finish.onclick();
      await claimStarted.promise;
      assert.equal(finish.dataset.actionPending, "true");
    }
    if (scenario.startsWith("collapsed")) {
      project.open = false;
      project.emit("toggle");
    }
    if (scenario.startsWith("hidden")) toggle.onclick();
    assert.ok(panel.contains(field));

    const inboxName = () => v.content.querySelector("ol").querySelector("strong").textContent;
    const pause = () => findControl(v.content, "Refresh and discard unsent edits").parent;
    assert.equal(inboxName(), "Fixture thread");
    v.updateWorker({ title: "Renamed worker" });
    v.advance(2, false);
    inboxStream.onmessage({ data: JSON.stringify({
      _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", sequence: 2 }],
    }) });
    await v.tick(500);
    if (!recorded || pending) {
      assert.equal(pause().hidden, false);
      assert.equal(inboxName(), "Fixture thread");
      assert.ok(panel.contains(field));
      if (scenario === "focused editable answer") assert.equal(document.activeElement, field);
      if (scenario === "hidden edited answer") assert.equal(field.value, "no");
      if (pending) {
        allowClaim.resolve();
        await handoff;
        const claim = fetch.mock.calls.find(call => call.arguments[0] === "/desk/api/decision/claim");
        assert.equal(JSON.parse(claim.arguments[1].body).answer, savedAnswer);
      } else {
        field.value = "";
        document.activeElement = null;
        v.events.get("input")?.();
      }
      await v.tick(500);
    }
    assert.equal(pause().hidden, true);
    assert.equal(inboxName(), "Renamed worker");
    assert.equal(v.workspace.querySelector("iframe"), frame);
    assert.equal(frame.srcAssignments.length, 1);
  } finally {
    allowClaim.resolve();
    await handoff;
    document.activeElement = null;
    if (!panel.hidden) toggle.onclick();
  }
});

for (const scenario of [
  "no initial answer", "collapsed native prefill", "hidden native prefill",
  "hidden native edit", "focused native input", "pending native submission",
]) test(`Inbox refresh ${scenario.endsWith("prefill") || scenario === "no initial answer" ? "continues with" : "pauses for"} ${scenario}`, async t => {
  const request = { id: "native-prefill", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const initialAnswer = scenario === "no initial answer" ? undefined : "  yes\r\nsecond line  ";
  const displayed = initialAnswer ? "  yessecond line  " : "";
  const edited = scenario === "hidden native edit", focused = scenario === "focused native input";
  const pending = scenario === "pending native submission";
  const receipt = Promise.withResolvers(), sent = Promise.withResolvers();
  const v = await mountShellList(t, "#inbox", undefined, {
    strip: true, pendingRequest: request,
    getProjection: projection => Response.json({ projection: {
      ...projection, turnItems: [{ type: "user_input_request", requestId: request.id,
        questions: [{ id: "answer", question: "Proceed?", allowCustomAnswer: true, initialAnswer, options: [] }] }],
    } }),
    decisionFixture: pending ? decisionIssue(7, "Fixture dispatch transport") : undefined,
    holdDecisionWrite: pending ? ({ payload }) => { sent.resolve(payload); return receipt.promise; } : undefined,
  });
  const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
  let submission;
  try {
    const inboxStream = v.sockets.find(s => s.sent.some(r => r.tag === "orchestration.subscribeShell"));
    const frame = v.workspace.querySelector("iframe");
    toggle.onclick();
    await v.tick(0);
    const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
    project.open = true;
    project.emit("toggle");
    await settle();
    await settle();
    const field = project.querySelectorAll("input").find(node => node.placeholder === "Your answer");
    assert.ok(field);
    assert.equal(field.value, displayed);
    if (edited) field.value = "A real edit";
    if (focused) document.activeElement = field;
    if (pending) {
      const submit = findControl(project, "Submit answer");
      submission = submit.onclick();
      const payload = await sent.promise;
      assert.equal(submit.dataset.actionPending, "true");
      assert.deepEqual({ ...payload, commandId: undefined }, {
        type: "runtime-request.respond", threadId: "worker", requestId: request.id,
        answers: { answer: "yessecond line" }, commandId: undefined,
      });
    }
    if (scenario.startsWith("collapsed")) {
      project.open = false;
      project.emit("toggle");
    }
    if (scenario.startsWith("hidden")) toggle.onclick();
    assert.ok(panel.contains(field));
    const inboxName = () => v.content.querySelector("ol").querySelector("strong").textContent;
    const pause = () => findControl(v.content, "Refresh and discard unsent edits").parent;
    v.updateWorker({ title: "Renamed worker" });
    v.advance(2, false);
    inboxStream.onmessage({ data: JSON.stringify({
      _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", sequence: 2 }],
    }) });
    await v.tick(500);
    if (edited || focused || pending) {
      assert.equal(pause().hidden, false);
      assert.equal(inboxName(), "Fixture thread");
      assert.ok(panel.contains(field));
      if (focused) assert.equal(document.activeElement, field);
      assert.equal(field.value, edited ? "A real edit" : displayed);
      if (pending) {
        receipt.resolve();
        await submission;
      } else {
        field.value = displayed;
        document.activeElement = null;
        v.events.get(edited ? "input" : "focusout")?.();
      }
      await v.tick(500);
    }
    assert.equal(pause().hidden, true);
    assert.equal(inboxName(), "Renamed worker");
    assert.equal(v.workspace.querySelector("iframe"), frame);
    assert.equal(frame.srcAssignments.length, 1);
  } finally {
    receipt.resolve();
    await submission;
    document.activeElement = null;
    if (!panel.hidden) toggle.onclick();
  }
});

test("embedded role actions require reselection when the selected thread disappears", async t => {
  const v = await mountShellList(t, "#projects/project", null, { strip: true, trackRoles: true });
  const panel = v.elements.get("#desk-projects");
  await v.tick(0);
  const select = panel.querySelector("select"), role = panel.querySelector("input");
  const assign = findControl(panel, "Assign role"), register = findControl(panel, "Register Approvals for all projects");
  select.value = "worker";
  select.emit("change");
  role.value = "Reviewer 2";
  assert.equal(assign.disabled, false);
  v.replaceWorker("replacement");
  v.advance(2, false);
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(500);
  await settle();
  await v.tick(0);
  assert.equal(select.value, "");
  assert.equal(role.value, "Reviewer 2");
  assert.equal(assign.disabled, true);
  assert.equal(register.disabled, true);
  await assign.onclick();
  await register.onclick();
  assert.deepEqual(v.roleAssignments, []);
  select.value = "replacement";
  select.emit("change");
  assert.equal(assign.disabled, false);
  assert.equal(register.disabled, false);
  v.elements.get("#projects-toggle").onclick();
});

test("persisted Questions restore opens one embedded shell stream and preserves the iframe", async t => {
  const v = await mountShellList(t, "#questions/project", null, { strip: true });
  assert.equal(v.href.hash, "#projects/project");
  const frame = v.workspace.querySelector("iframe");
  const activeStreams = () => v.sockets.filter(socket => !socket.closed &&
    socket.sent.some(request => request.tag === "orchestration.subscribeShell"));
  await v.tick(0);
  assert.equal(activeStreams().length, 1);
  v.events.get("pagehide")({ persisted: true });
  assert.equal(activeStreams().length, 0);
  v.events.get("pageshow")({ persisted: true });
  await v.tick(0);
  assert.equal(activeStreams().length, 1);
  v.advance(2, false);
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(500);
  await v.tick(0);
  assert.equal(activeStreams().length, 1);
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  v.elements.get("#projects-toggle").onclick();
});

test("collapsing the nested Projects group cancels its stream and prevents child reads until reopened", async t => {
  let hold = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const pending = { id: "pending", kind: "user_input", status: "pending",
    createdAt, responseCapability: { type: "message" } };
  const v = await mountShellList(t, "#projects/project", null, {
    strip: true, pendingRequest: pending,
    async getProjection(projection) {
      if (hold) await gate;
      return Response.json({ projection });
    },
  });
  await v.tick(0);
  hold = true;
  v.advance(2, false);
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(500);
  await v.tick(0);
  const child = v.sockets.findLast(socket => !socket.closed &&
    socket.sent.some(request => request.tag === "orchestration.getThreadProjection"));
  assert.ok(child, "The child projection must be in flight before closing its ancestor");
  const panel = v.elements.get("#desk-projects");
  const group = panel.querySelector("details");
  group.open = false;
  group.emit("toggle");
  assert.equal(child.closed, true);
  hold = false;
  release();
  assert.ok(v.sockets.filter(socket => socket.sent.some(request => request.tag === "orchestration.subscribeShell"))
    .every(socket => socket.closed));
  const before = v.sockets.flatMap(socket => socket.sent).length;
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(60_000);
  await v.tick(0);
  assert.equal(v.sockets.flatMap(socket => socket.sent).length, before);
  group.open = true;
  group.emit("toggle");
  await v.tick(0);
  assert.ok(v.sockets.flatMap(socket => socket.sent).length > before);
  v.elements.get("#projects-toggle").onclick();
});

for (const event of ["Projects toggle", "document hidden", "Memory accordion", "reopen before reply", "hide after count starts", "shell update", "none"]) test(
  `project Memory search ${event === "none" ? "publishes visible results and caches the count"
    : event === "shell update" ? "continues through an unrelated shell update" : "fences continuation on " + event}`,
  async t => {
    const searches = Promise.withResolvers(), count = Promise.withResolvers();
    const requests = [];
    let held = true;
    const hit = { chunk_id: 1, citation: "Fixture Memory citation", text: "Fixture Memory result" };
    const v = await mountShellList(t, "#projects/project", (path, body, signal) => {
      requests.push({ path, body, signal });
      if (path.endsWith("/projects")) return count.promise;
      return held ? searches.promise : { hits: [hit] };
    }, { strip: true });
    const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
    const counts = () => requests.filter(r => r.path.endsWith("/projects")).length;
    const staysVisible = event === "none" || event === "shell update";
    let flight;
    try {
      await v.tick(0);
      const memory = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:memory");
      const field = memory.querySelector("input");
      const frame = v.workspace.querySelector("iframe");
      field.value = "My search";
      flight = findControl(memory, "Search").onclick();
      assert.equal(requests.length, 3);
      assert.ok(requests.every(r => r.body.query === "My search" && typeof r.body.project === "string"));
      const setHidden = hidden => {
        document.visibilityState = hidden ? "hidden" : "visible";
        v.events.get("visibilitychange")();
      };
      if (event === "Projects toggle" || event === "reopen before reply") toggle.onclick();
      if (event === "reopen before reply") toggle.onclick();
      if (event === "document hidden") setHidden(true);
      if (event === "Memory accordion") { memory.open = false; memory.emit("toggle"); }
      if (event === "shell update") {
        v.updateWorker({ title: "Renamed worker" });
        v.advance(2, false);
        v.emit({ kind: "thread.updated", sequence: 2 });
        await v.tick(500);
        await v.tick(0);
        assert.match(v.text(panel), /Renamed worker/);
        assert.ok(requests.slice(0, 3).every(r => !r.signal.aborted));
      }
      searches.resolve({ hits: [hit] });
      await settle();
      if (event === "hide after count starts") {
        assert.equal(counts(), 1);
        setHidden(true);
      }
      count.resolve({ projects: [{ project: null, sessions: 7 }] });
      await flight;
      if (staysVisible) {
        assert.equal(counts(), 1);
        assert.match(v.text(memory), /Fixture Memory result.*7 sessions with no project/);
      } else {
        assert.equal(counts(), event === "hide after count starts" ? 1 : 0);
        assert.doesNotMatch(v.text(memory), /Fixture Memory result|7 sessions with no project/);
        if (event !== "hide after count starts")
          assert.ok(requests.slice(0, 3).every(r => r.signal.aborted));
      }
      if (panel.hidden) toggle.onclick();
      if (document.visibilityState === "hidden") {
        setHidden(false);
        await v.tick(0);
      }
      if (!memory.open) { memory.open = true; memory.emit("toggle"); }
      assert.equal(memory.querySelector("input"), field);
      assert.equal(field.value, "My search");
      held = false;
      await findControl(memory, "Search").onclick();
      assert.match(v.text(memory), /Fixture Memory result.*7 sessions with no project/);
      assert.equal(counts(), 1);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
    } finally {
      searches.resolve({ hits: [] });
      count.resolve({ projects: [] });
      await flight;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

test("same project metadata update refreshes Memory aliases, workspace disk, and repository destinations in place", async t => {
  const requests = [];
  const v = await mountShellList(t, "#projects/project", (path, body) => {
    if (path.endsWith("/projects")) return { projects: [] };
    requests.push(body);
    return { hits: [] };
  }, { strip: true });
  const panel = v.elements.get("#desk-projects");
  await v.tick(0);
  const original = panel.querySelector("div"); // The current disclosure survives reconciliation.
  const frame = v.workspace.querySelector("iframe");
  const field = label => panel.querySelectorAll("input").find(node => node.placeholder === label);
  const search = field("Search historical sessions"), role = field("Role, e.g. Coordinator");
  search.value = "retain query";
  role.value = "Reviewer 2";
  const metadataUpdate = async (sequence, fields) => {
    v.updateProject(fields);
    v.advance(sequence, false);
    v.emit({ kind: "thread.updated", sequence });
    await v.tick(500);
    await v.tick(0);
  };
  const repoLink = label => panel.querySelectorAll("a").find(node => node.textContent === label);
  await metadataUpdate(2, {
    repositoryIdentity: { provider: "github", owner: "first", name: "old-repository" },
  });
  assert.equal(repoLink("Repository knowledge").href, "https://github.com/first/old-repository#readme");
  await findControl(panel, "Search").onclick();
  assert.deepEqual(requests.map(body => body.project), ["Fixture project", "fixture-root", "old-repository"]);
  requests.length = 0;
  await metadataUpdate(3, {
    title: "Renamed project", workspaceRoot: "/workspace/new-root",
    workspaceDisk: { free: 1024, total: 2048, sampledAt: createdAt },
    repositoryIdentity: { provider: "github", owner: "second", name: "new-repository" },
  });
  assert.equal(repoLink("Repository knowledge").href, "https://github.com/second/new-repository#readme");
  assert.equal(repoLink("Open GitHub Issues").href, "https://github.com/second/new-repository/issues");
  assert.match(v.text(panel), /\/workspace\/new-root.*1\.0 KiB available of 2\.0 KiB on workspace filesystem/);
  assert.doesNotMatch(v.text(panel), /\/workspace\/fixture-root/);
  await findControl(panel, "Search").onclick();
  assert.deepEqual(requests, ["Renamed project", "new-root", "new-repository"]
    .map(project => ({ query: "retain query", limit: 20, project })));
  assert.equal(panel.querySelector("div"), original);
  assert.equal(field("Search historical sessions"), search);
  assert.equal(field("Role, e.g. Coordinator"), role);
  assert.equal(role.value, "Reviewer 2");
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  await metadataUpdate(4, { repositoryIdentity: null });
  assert.equal(repoLink("Repository knowledge").hidden, true);
  assert.equal(repoLink("Repository knowledge").getAttribute("href"), null);
  assert.equal(repoLink("Open GitHub Issues").getAttribute("href"), null);
  v.elements.get("#projects-toggle").onclick();
});

for (const scenario of ["default", "Supervised override", "existing Coordinator thread"]) {
  test(`team setup applies Coordinator permissions only to new threads: ${scenario}`, async t => {
    const roles = ["VP", "Researcher", "Reviewer 1", "Reviewer 2"]
      .map(role => ({ project: "project", role, thread: "existing-" + role }));
    const coordinatorId = "team-" + createHash("sha256").update("project/Coordinator").digest("hex").slice(0, 32);
    const existing = scenario === "existing Coordinator thread" ? [{
      id: coordinatorId, projectId: "project", title: "Existing Coordinator", runtimeMode: "approval-required",
    }] : [];
    const view = await mountShellList(t, "#projects/project", null, {
      strip: true, roles, extraThreads: existing,
      modelSelection: { model: "fixture", providerInstanceId: "fixture" }, holdCreate: () => {},
    });
    const panel = view.elements.get("#desk-projects");
    try {
      const label = panel.querySelectorAll("label").find(node => node.textContent.startsWith("New Coordinator permissions"));
      assert.ok(label);
      assert.equal(label.hidden, false);
      const select = label.querySelector("select");
      assert.deepEqual(select.querySelectorAll("option").map(option => [option.textContent, option.value]),
        [["Full access", "full-access"], ["Supervised", "approval-required"]]);
      assert.equal(select.value, "full-access");
      if (scenario === "Supervised override") select.value = "approval-required";
      await findControl(panel, "Set up missing team roles").onclick();
      const dispatches = view.sockets.flatMap(socket => socket.sent)
        .filter(frame => frame.tag === "orchestration.dispatchCommand")
        .map(frame => frame.payload);
      const expected = scenario === "existing Coordinator thread" ? [] : [
        ["Coordinator", scenario === "Supervised override" ? "approval-required" : "full-access"],
      ];
      assert.ok(dispatches.every(command => command.type === "thread.create"));
      assert.deepEqual(dispatches.map(command => [command.title, command.runtimeMode]),
        [...expected, ["Writer", "approval-required"]]);
      assert.equal(view.roleAssignments.find(binding => binding.role === "Coordinator")?.thread, coordinatorId);
    } finally {
      if (!panel.hidden) view.elements.get("#projects-toggle").onclick();
    }
  });
}

for (const hadDefault of [true, false]) test(
  hadDefault
    ? "embedded team setup retains its focused button and creates with the updated project default"
    : "embedded team setup becomes available and creates with the first thread's new model",
  async t => {
    const roles = ["VP", "Coordinator", "Writer", "Reviewer 1", "Reviewer 2"]
      .map(role => ({ project: "project", role, thread: "existing-" + role }));
    const oldModel = { providerInstanceId: "fixture", model: "model-a" };
    const newModel = { providerInstanceId: "fixture", model: "model-b" };
    const v = await mountShellList(t, "#projects/project", null, {
      strip: true, roles, modelSelection: hadDefault ? oldModel : undefined, holdCreate: () => {},
    });
    const panel = v.elements.get("#desk-projects");
    try {
      const setupControl = () => findControl(panel, "Set up missing team roles");
      const original = setupControl();
      let replaceSetup;
      if (hadDefault) {
        assert.ok(original);
        document.activeElement = original;
        replaceSetup = t.mock.method(original.parentNode, "replaceChildren");
        v.updateProject({ defaultModelSelection: newModel });
      } else {
        assert.equal(original, undefined);
        assert.match(v.text(panel), /Choose a default project model/);
        v.updateWorker({ modelSelection: newModel });
      }
      v.advance(2, false);
      v.emit({ kind: hadDefault ? "project.updated" : "thread.updated", sequence: 2 });
      await v.tick(500);
      await v.tick(0);
      const setup = setupControl();
      assert.ok(setup);
      assert.doesNotMatch(v.text(panel), /Choose a default project model/);
      if (hadDefault) {
        assert.equal(setup, original);
        assert.equal(document.activeElement, original);
        assert.equal(replaceSetup.mock.callCount(), 0);
        document.activeElement = null;
      }
      await setup.onclick();
      const threadId = "team-" + createHash("sha256").update("project/Researcher").digest("hex").slice(0, 32);
      assert.deepEqual(v.sockets.flatMap(s => s.sent)
        .filter(request => request.tag === "orchestration.dispatchCommand" && request.payload.type === "thread.create")
        .map(request => request.payload), [{
          type: "thread.create", commandId: "create-" + threadId, createdBy: "user", creationSource: "web",
          threadId, projectId: "project", title: "Researcher", modelSelection: newModel,
          runtimeMode: "approval-required", interactionMode: "default", branch: null, worktreePath: null,
        }]);
    } finally {
      document.activeElement = null;
      if (!panel.hidden) v.elements.get("#projects-toggle").onclick();
    }
  },
);

for (const winner of ["Projects shell read", "manual environment retry", "manual retry over a held Projects poll"])
for (const hadModel of [true, false]) test(
  hadModel
    ? `newer ${winner} supplies the team setup model after the older read drains`
    : `newer ${winner} enables team setup after the older read drains`,
  async t => {
    const older = Promise.withResolvers();
    let olderRead, holdNext = false, reads = 0;
    const oldModel = hadModel ? { providerInstanceId: "fixture", model: "model-a" } : undefined;
    const newModel = { providerInstanceId: "fixture", model: "model-b" };
    const roles = ["VP", "Coordinator", "Writer", "Reviewer 1", "Reviewer 2"]
      .map(role => ({ project: "project", role, thread: "existing-" + role }));
    const v = await mountShellList(t, "#inbox", null, {
      strip: true, roles, holdCreate: () => {},
      holdBootstrap() { reads++; if (holdNext) { holdNext = false; return older.promise; } },
    });
    const panel = v.elements.get("#desk-projects");
    const toggle = v.elements.get("#projects-toggle");
    const setupControl = () => findControl(panel, "Set up missing team roles");
    const creates = () => v.sockets.flatMap(s => s.sent)
      .filter(r => r.tag === "orchestration.dispatchCommand" && r.payload.type === "thread.create")
      .map(r => r.payload);
    try {
      const reverse = winner === "manual retry over a held Projects poll";
      v.updateWorker({ modelSelection: oldModel });
      toggle.onclick();
      await v.tick(0);
      const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
      project.open = true;
      project.emit("toggle");
      await settle();
      const frame = v.workspace.querySelector("iframe"), original = setupControl();
      const role = project.querySelector("input"), select = project.querySelector("select");
      const assign = findControl(project, "Assign role");
      select.value = "worker";
      select.emit("change");
      role.value = "Keep this draft";
      document.activeElement = original || role;
      const replaceSetup = original && t.mock.method(original.parentNode, "replaceChildren");
      assert.equal(Boolean(original), hadModel);
      assert.equal(assign.disabled, false);
      const before = reads;
      holdNext = true;
      if (!reverse) {
        olderRead = findControl(v.content, "Refresh").onclick();
        await settle();
        assert.equal(reads, before + 1);
      }
      v.updateWorker({ modelSelection: newModel });
      v.updateProject({ title: "Updated project" });
      v.advance(2, false);
      if (winner !== "manual environment retry") {
        v.emit({ kind: "thread.updated", sequence: 2 });
        await v.tick(500);
        await v.tick(0);
      }
      if (winner !== "Projects shell read") {
        assert.equal(reads, before + 1);
        const retry = findControl(project, "Retry environment check");
        assert.ok(retry);
        await retry.onclick();
      }
      assert.equal(reads, before + 2);
      assert.equal(assign.disabled, true);
      assert.equal(setupControl(), original);
      assert.equal(project.querySelector("summary").textContent, "Fixture project");
      await original?.onclick();
      assert.deepEqual(creates(), []);
      assert.deepEqual(v.roleAssignments, []);
      // Return A from the held read after the newer read has returned B.
      v.updateWorker({ modelSelection: oldModel });
      v.updateProject({ title: "Fixture project" });
      v.advance(1, false);
      older.resolve();
      await olderRead;
      await v.tick(0);
      assert.equal(reads, before + 2);
      const setup = setupControl();
      assert.ok(setup);
      assert.equal(assign.disabled, false);
      assert.equal(document.activeElement, original || role);
      if (original) {
        assert.equal(setup, original);
        assert.equal(replaceSetup.mock.callCount(), 0);
      }
      assert.equal(role.value, "Keep this draft");
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
      const acceptedTitle = project.querySelector("summary").textContent;
      document.activeElement = null;
      await setup.onclick();
      const threadId = "team-" + createHash("sha256").update("project/Researcher").digest("hex").slice(0, 32);
      assert.deepEqual(creates(), [{
        type: "thread.create", commandId: "create-" + threadId, createdBy: "user", creationSource: "web",
        threadId, projectId: "project", title: "Researcher", modelSelection: newModel,
        runtimeMode: "approval-required", interactionMode: "default", branch: null, worktreePath: null,
      }]);
      assert.equal(acceptedTitle, "Updated project");
    } finally {
      older.resolve();
      await olderRead;
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

test("closing Projects cancels the latest boundary and leaves Inbox send blocked until fresh verification", async t => {
  const older = Promise.withResolvers();
  let holdNext = false, reads = 0, olderRead, latestSignal;
  const v = await mountShellList(t, "#inbox", null, {
    strip: true,
    holdBootstrap(signal) {
      reads++;
      latestSignal = signal;
      if (holdNext) { holdNext = false; return older.promise; }
    },
  });
  const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
  try {
    toggle.onclick();
    await v.tick(0);
    const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
    const select = v.content.querySelector("select"), draft = v.content.querySelector("textarea");
    select.value = "worker";
    draft.value = "Keep this Inbox draft";
    const send = findControl(v.content, "Send"), refreshInbox = findControl(v.content, "Refresh");
    const before = reads;
    holdNext = true;
    olderRead = refreshInbox.onclick();
    await settle();
    assert.equal(reads, before + 1);
    v.updateProject({ title: "Uncommitted project" });
    v.advance(2, false);
    v.emit({ kind: "thread.updated", sequence: 2 });
    await v.tick(500);
    await v.tick(0);
    assert.equal(reads, before + 2);
    assert.equal(latestSignal.aborted, false);
    toggle.onclick();
    assert.equal(panel.hidden, true);
    assert.equal(latestSignal.aborted, true);
    older.resolve();
    await olderRead;
    await v.tick(0);
    assert.equal(reads, before + 2);
    assert.equal(project.querySelector("summary").textContent, "Fixture project");
    await send.onclick();
    assert.match(v.notice.textContent, /thread view changed/);
    assert.equal(v.sockets.flatMap(s => s.sent).some(r => r.payload?.type === "message.dispatch"), false);
    assert.equal(draft.value, "Keep this Inbox draft");
    v.updateProject({ title: "Verified project" });
    v.advance(3, false);
    await refreshInbox.onclick();
    await settle();
    assert.equal(reads, before + 3);
    assert.equal(project.querySelector("summary").textContent, "Verified project");
    assert.equal(v.content.querySelector("textarea"), draft);
    assert.equal(draft.value, "Keep this Inbox draft");
    draft.value = "";
    await send.onclick();
    assert.match(v.notice.textContent, /Choose a thread and enter a message/);
    assert.equal(v.sockets.flatMap(s => s.sent).some(r => r.payload?.type === "message.dispatch"), false);
  } finally {
    older.resolve();
    await olderRead;
    if (!panel.hidden) toggle.onclick();
  }
});

test("a new Host sample updates details without replacing the panel or touching the workspace frame", async t => {
  let reads = 0;
  const v = await mountShellList(t, "#workspace", null, {
    strip: true,
    getStatus: () => {
      reads++;
      return Response.json({ environmentId: "fixture", host: {
        name: "New Host sample", history: [{ time: Date.now(), cpu: 42, memory: 31 }],
      } });
    },
  });
  v.elements.get("#host-toggle").onclick();
  const panel = v.elements.get("#desk-host");
  assert.equal(panel.hidden, false);
  assert.match(v.text(panel), /Collecting samples/);
  const frame = v.workspace.querySelector("iframe");
  assert.ok(frame);
  const replacePanel = t.mock.method(panel, "replaceChildren");
  await v.tick(60_000);
  await settle();
  assert.equal(reads, 1);
  assert.match(v.text(panel), /New Host sample/);
  assert.match(v.text(panel), /42\.0%/);
  assert.equal(replacePanel.mock.callCount(), 0);
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
});

for (const newerRetry of [true, false]) test(
  newerRetry
    ? "an older Projects 403 after a verified retry preserves the focused draft and iframe"
    : "a current Projects 403 clears the paired owner panels and iframe",
  async t => {
    const denial = Promise.withResolvers();
    let holdNext = false, reads = 0;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      holdBootstrap() { reads++; if (holdNext) { holdNext = false; return denial.promise; } },
    });
    const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
    try {
      toggle.onclick();
      await v.tick(0);
      const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
      project.open = true;
      project.emit("toggle");
      await settle();
      const role = project.querySelector("input"), select = project.querySelector("select");
      const assign = findControl(project, "Assign role");
      const frame = v.workspace.querySelector("iframe");
      role.value = "Retain role draft";
      select.value = "worker";
      select.emit("change");
      document.activeElement = role;
      assert.equal(assign.disabled, false);
      const before = reads;
      holdNext = true;
      v.updateProject({ title: "Verified project" });
      v.advance(2, false);
      v.emit({ kind: "thread.updated", sequence: 2 });
      await v.tick(500);
      await v.tick(0);
      assert.equal(reads, before + 1);
      assert.equal(assign.disabled, true);
      if (newerRetry) {
        await findControl(project, "Retry environment check").onclick();
        assert.equal(reads, before + 2);
        assert.equal(assign.disabled, true);
      }
      denial.resolve(Response.json({ error: "An owner desk session is required." }, { status: 403 }));
      await v.tick(0);
      await settle();
      if (newerRetry) {
        assert.equal(panel.hidden, false);
        assert.equal(project.querySelector("summary").textContent, "Verified project");
        assert.equal(project.querySelector("input"), role);
        assert.equal(role.value, "Retain role draft");
        assert.equal(document.activeElement, role);
        assert.equal(assign.disabled, false);
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
        assert.doesNotMatch(v.text(), /Owner desk access required/);
      } else {
        assert.equal(v.elements.get("#desk-strip").hidden, true);
        assert.equal(panel.hidden, true);
        assert.equal(panel.contains(role), false);
        assert.equal(v.workspace.querySelector("iframe"), null);
        assert.match(v.text(), /Owner desk access required/);
        assert.doesNotMatch(v.text(), /Enter a pairing code/);
      }
      assert.deepEqual(v.roleAssignments, []);
    } finally {
      denial.resolve();
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

for (const caller of ["manual Inbox Refresh", "Inbox background read"])
for (const status of [401, 403])
for (const outcome of status === 403 ? ["current", "losing", "after pagehide"] : ["current", "losing"]) test(
  outcome === "current"
    ? `${caller} clears the owner desk on a current ${status}`
    : `${caller} ignores a ${status} ${outcome === "losing" ? "from a losing read" : outcome}`,
  async t => {
    const denial = Promise.withResolvers();
    let holdNext = false, reads = 0, manual;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      holdBootstrap() { reads++; if (holdNext) { holdNext = false; return denial.promise; } },
    });
    const inboxStream = v.sockets.find(s => s.sent.some(r => r.tag === "orchestration.subscribeShell"));
    const panel = v.elements.get("#desk-projects"), toggle = v.elements.get("#projects-toggle");
    try {
      toggle.onclick();
      await v.tick(0);
      const project = panel.querySelectorAll("details").find(node => node.dataset.dashboardKey === "project:project");
      project.open = true;
      project.emit("toggle");
      await settle();
      const draft = v.content.querySelector("textarea"), frame = v.workspace.querySelector("iframe");
      draft.value = "Keep my Inbox draft";
      document.activeElement = draft;
      assert.ok(frame);
      const before = reads;
      holdNext = true;
      v.advance(2, false);
      if (caller === "manual Inbox Refresh") {
        const refresh = findControl(v.content, "Refresh");
        assert.equal(refresh.hidden, false);
        manual = refresh.onclick();
        await settle();
      } else {
        inboxStream.onmessage({ data: JSON.stringify({
          _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", sequence: 2 }],
        }) });
        await v.tick(500);
      }
      assert.equal(reads, before + 1);
      if (outcome === "losing") {
        v.updateProject({ title: "Verified project" });
        await findControl(project, "Retry environment check").onclick();
        assert.equal(reads, before + 2);
      } else if (outcome === "after pagehide") {
        v.events.get("pagehide")({ persisted: true });
      }
      denial.resolve(Response.json({ error: "Fixture access denial" }, { status }));
      await manual;
      await v.tick(0);
      await v.tick(1500);
      assert.equal(reads, before + (outcome === "losing" ? 2 : 1));
      if (outcome !== "current") {
        assert.equal(panel.hidden, false);
        assert.equal(project.querySelector("summary").textContent,
          outcome === "losing" ? "Verified project" : "Fixture project");
        assert.equal(v.content.querySelector("textarea"), draft);
        assert.equal(draft.value, "Keep my Inbox draft");
        assert.equal(document.activeElement, draft);
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
        assert.doesNotMatch(v.notice.textContent, /Fixture access denial/);
      } else {
        assert.equal(v.elements.get("#desk-strip").hidden, true);
        assert.equal(panel.hidden, true);
        assert.equal(v.workspace.querySelector("iframe"), null);
        assert.match(v.text(), status === 403 ? /Owner desk access required/ : /Enter a pairing code/);
      }
    } finally {
      denial.resolve();
      await manual;
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

for (const status of [401, 403])
for (const outcome of status === 403 ? ["current", "stale", "stale after redraw", "canceled"] : ["current", "stale", "canceled"]) test(
  outcome === "current"
    ? `compact Host clears the owner desk on a current ${status}`
    : outcome === "stale after redraw"
      ? "compact Host ignores a stale 403 after Inbox redraw and preserves a new draft"
      : `compact Host ignores a ${status} from a ${outcome} sample`,
  async t => {
    const held = Promise.withResolvers();
    let signal, reads = 0;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      getStatus(statusSignal) { signal = statusSignal; reads++; return held.promise; },
    });
    try {
      v.elements.get("#host-toggle").onclick();
      const panel = v.elements.get("#desk-host"), frame = v.workspace.querySelector("iframe");
      let draft = v.content.querySelector("textarea");
      if (outcome !== "stale after redraw") {
        draft.value = "Keep this Inbox draft";
        document.activeElement = draft;
      }
      assert.ok(frame);
      await v.tick(60_000);
      assert.equal(reads, 1);
      assert.equal(signal.aborted, false);
      if (outcome.startsWith("stale")) {
        v.advance(2, false);
        await findControl(v.content, "Refresh").onclick();
        const refreshed = v.content.querySelector("textarea");
        if (outcome === "stale after redraw") {
          assert.notEqual(refreshed, draft);
          draft = refreshed;
          draft.value = "Keep this Inbox draft";
          document.activeElement = draft;
        } else {
          assert.equal(refreshed, draft);
        }
        assert.equal(signal.aborted, false);
      } else if (outcome === "canceled") {
        v.events.get("pagehide")({ persisted: true });
        assert.equal(signal.aborted, true);
      }
      held.resolve(Response.json({ error: "Fixture Host denial" }, { status }));
      await v.tick(0);
      await settle();
      if (outcome === "current") {
        assert.equal(v.elements.get("#desk-strip").hidden, true);
        assert.equal(panel.hidden, true);
        assert.equal(v.workspace.querySelector("iframe"), null);
        assert.match(v.text(), status === 403 ? /Owner desk access required/ : /Enter a pairing code/);
        await v.tick(60_000);
        assert.equal(reads, 1);
      } else {
        assert.equal(v.elements.get("#desk-strip").hidden, false);
        assert.equal(panel.hidden, false);
        assert.equal(v.content.querySelector("textarea"), draft);
        assert.equal(draft.value, "Keep this Inbox draft");
        assert.equal(document.activeElement, draft);
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
        assert.doesNotMatch(v.text(), /Owner desk access required|Enter a pairing code/);
      }
    } finally {
      held.resolve();
      document.activeElement = null;
    }
  },
);

for (const staleEnvironment of ["earlier-environment", "fixture"]) test(
  `compact Host ignores a superseded success from ${staleEnvironment} and preserves the new Inbox draft`,
  async t => {
    const held = Promise.withResolvers();
    let statusReads = 0, bootstraps = 0;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      getStatus() { statusReads++; return held.promise; },
      holdBootstrap() { bootstraps++; },
    });
    try {
      v.elements.get("#host-toggle").onclick();
      const panel = v.elements.get("#desk-host");
      const frame = v.workspace.querySelector("iframe");
      const originalDraft = v.content.querySelector("textarea");
      await v.tick(60_000);
      assert.equal(statusReads, 1);
      v.advance(2, false);
      const beforeRefresh = bootstraps;
      await findControl(v.content, "Refresh").onclick();
      assert.equal(bootstraps, beforeRefresh + 1);
      const draft = v.content.querySelector("textarea");
      assert.notEqual(draft, originalDraft);
      draft.value = "Draft entered after verification";
      document.activeElement = draft;
      held.resolve(Response.json({ environmentId: staleEnvironment, host: { name: "Superseded Host sample" } }));
      await v.tick(0);
      await settle();
      assert.equal(v.content.querySelector("textarea"), draft);
      assert.equal(draft.value, "Draft entered after verification");
      assert.equal(document.activeElement, draft);
      assert.equal(bootstraps, beforeRefresh + 1);
      assert.doesNotMatch(v.text(panel), /Superseded Host sample/);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.equal(frame.srcAssignments.length, 1);
    } finally {
      held.resolve();
      document.activeElement = null;
    }
  },
);

for (const source of ["Host", "Providers"])
for (const outcome of ["same environment", "newer snapshot with draft", "newer snapshot while idle", "environment switch", "unpaired desk", "owner denial", ...(source === "Providers" ? ["superseded mismatch"] : [])]) test(
  `${source} mismatch: ${{
    "same environment": "same-environment bootstrap preserves the focused Inbox draft and iframe",
    "newer snapshot with draft": "newer same-environment bootstrap pauses Inbox until the draft is cleared without a shell event",
    "newer snapshot while idle": "newer same-environment bootstrap updates idle Inbox without a shell event",
    "environment switch": "confirmed environment switch replaces the old draft and iframe",
    "unpaired desk": "confirmed unpair clears Inbox and shows pairing",
    "owner denial": "current owner denial clears Inbox and shows the access screen",
    "superseded mismatch": "newer verified bootstrap prevents a stale mismatch from redrawing Inbox",
  }[outcome]}`,
  async t => {
    const sample = Promise.withResolvers(), bootstrap = Promise.withResolvers();
    let holdTicket = false, holdBootstrap = false, bootstraps = 0, samples = 0, providerReads = 0;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      getStatus() { samples++; return sample.promise; },
      holdTicket() {
        if (!holdTicket) return;
        holdTicket = false;
        samples++;
        return sample.promise;
      },
      readProviderConfig() {
        return { environment: { environmentId: providerReads++ === 0 || outcome === "environment switch"
          ? "other-environment" : "fixture" }, providers: [] };
      },
      holdBootstrap() { bootstraps++; if (holdBootstrap) return bootstrap.promise; },
    });
    const host = source === "Host", panelName = host ? "host" : "providers";
    const toggle = v.elements.get("#" + panelName + "-toggle");
    const panel = v.elements.get("#desk-" + panelName);
    try {
      holdTicket = !host;
      toggle.onclick();
      await v.tick(host ? 60_000 : 0);
      assert.equal(samples, 1);
      const before = bootstraps;
      const frame = v.workspace.querySelector("iframe"), draft = v.content.querySelector("textarea");
      const advanced = outcome.startsWith("newer snapshot");
      const idle = outcome === "newer snapshot while idle";
      if (!idle) {
        draft.value = "Unsent Inbox edit";
        document.activeElement = draft;
      }
      const send = findControl(v.content, "Send");
      if (outcome === "superseded mismatch") {
        await findControl(v.content, "Refresh").onclick();
        assert.equal(bootstraps, before + 1);
      }
      holdBootstrap = true;
      sample.resolve(Response.json(host
        ? { environmentId: "other-environment", host: { name: "Unverified Host sample" } }
        : { ticket: "fixture" }));
      await v.tick(0);
      await settle();
      assert.equal(bootstraps, before + 1);
      assert.equal(v.content.querySelector("textarea"), draft);
      assert.equal(v.workspace.querySelector("iframe"), frame);
      assert.doesNotMatch(v.text(panel), /Unverified Host sample/);
      if (outcome !== "superseded mismatch") {
        await send.onclick();
        assert.match(v.notice.textContent, /thread view changed/);
      }
      if (outcome === "environment switch") v.switchEnvironment("other-environment");
      if (outcome === "unpaired desk") v.setPaired(false);
      if (advanced) {
        v.advance(2, false);
        v.updateWorker({ title: "Worker from verified bootstrap" });
      }
      holdBootstrap = false;
      bootstrap.resolve(outcome === "owner denial"
        ? Response.json({ error: "Fixture owner denial" }, { status: 403 }) : undefined);
      await v.tick(0);
      await settle();
      if (advanced) {
        assert.equal(v.content.querySelector("textarea"), draft);
        assert.match(v.text(), /Fixture thread/);
        const pause = findControl(v.content, "Refresh and discard unsent edits");
        assert.equal(pause.parent.hidden, idle);
        if (!idle) {
          const readsAtPause = bootstraps;
          await v.tick(2000);
          assert.equal(bootstraps, readsAtPause);
          assert.equal(v.content.querySelector("textarea"), draft);
          assert.equal(draft.value, "Unsent Inbox edit");
          assert.equal(document.activeElement, draft);
          draft.value = "";
          document.activeElement = null;
          v.events.get("input")?.();
        }
        await v.tick(500);
        assert.match(v.text(v.content.querySelector("ol")), /Worker from verified bootstrap/);
        assert.match(v.text(v.content.querySelector("select")), /Worker from verified bootstrap/);
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
      } else if (["same environment", "superseded mismatch"].includes(outcome)) {
        assert.equal(v.content.querySelector("textarea"), draft);
        assert.equal(draft.value, "Unsent Inbox edit");
        assert.equal(document.activeElement, draft);
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
        if (outcome === "same environment") {
          draft.value = "";
          await send.onclick();
          assert.match(v.notice.textContent, /Choose a thread and enter a message/);
        }
      } else if (outcome === "environment switch") {
        assert.notEqual(v.content.querySelector("textarea"), draft);
        const replacement = v.workspace.querySelector("iframe");
        assert.ok(replacement);
        assert.notEqual(replacement, frame);
        assert.equal(replacement.srcAssignments.length, 1);
      } else {
        assert.equal(v.content.querySelector("textarea"), null);
        assert.equal(v.workspace.querySelector("iframe"), null);
        assert.match(v.text(), outcome === "owner denial" ? /Owner desk access required/ : /Enter a pairing code/);
      }
      assert.equal(v.sockets.flatMap(s => s.sent).some(r => r.payload?.type === "message.dispatch"), false);
    } finally {
      sample.resolve();
      bootstrap.resolve();
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

for (const outcome of ["older bootstrap succeeds", "newer bootstrap fails", "newer bootstrap remains pending"]) test(
  `current Host 403 clears the owner desk when the ${outcome}`,
  async t => {
    const status = Promise.withResolvers(), bootstrap = Promise.withResolvers();
    let hold = false, statusReads = 0, bootstrapReads = 0, refresh;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      getStatus() { statusReads++; return status.promise; },
      holdBootstrap() { bootstrapReads++; if (hold) return bootstrap.promise; },
    });
    try {
      const before = bootstrapReads;
      const startBootstrap = async () => {
        hold = true;
        refresh = findControl(v.content, "Refresh").onclick();
        await settle();
        assert.equal(bootstrapReads, before + 1);
      };
      if (outcome === "older bootstrap succeeds") await startBootstrap();
      await v.tick(60_000);
      assert.equal(statusReads, 1);
      if (outcome !== "older bootstrap succeeds") await startBootstrap();
      if (outcome !== "newer bootstrap remains pending") {
        hold = false;
        bootstrap.resolve(outcome === "newer bootstrap fails"
          ? Response.json({ error: "Fixture unavailable" }, { status: 503 }) : undefined);
        await refresh;
      }
      assert.ok(v.workspace.querySelector("iframe"));
      status.resolve(Response.json({ error: "Fixture Host denial" }, { status: 403 }));
      await v.tick(0);
      assert.equal(v.workspace.querySelector("iframe"), null);
      assert.match(v.text(), /Owner desk access required/);
      hold = false;
      bootstrap.resolve();
      await refresh;
      assert.equal(v.workspace.querySelector("iframe"), null);
      assert.match(v.text(), /Owner desk access required/);
    } finally {
      status.resolve();
      bootstrap.resolve();
      await refresh;
    }
  },
);

for (const [status, outcome] of [[401, "current"], [401, "stale"], [401, "canceled"], [403, "panel only"]]) test(
  `Providers ticket ${status} handles the ${outcome} result without stale teardown`,
  async t => {
    const ticket = Promise.withResolvers();
    let held = false, signal;
    const v = await mountShellList(t, "#inbox", null, {
      strip: true,
      holdTicket(ticketSignal) {
        if (!held) return;
        held = false;
        signal = ticketSignal;
        return ticket.promise;
      },
    });
    const toggle = v.elements.get("#providers-toggle"), panel = v.elements.get("#desk-providers");
    try {
      const frame = v.workspace.querySelector("iframe"), draft = v.content.querySelector("textarea");
      draft.value = "Keep this Inbox draft";
      document.activeElement = draft;
      held = true;
      toggle.onclick();
      await v.tick(0);
      assert.equal(signal?.aborted, false);
      if (outcome === "stale") {
        await findControl(v.content, "Refresh").onclick();
        assert.equal(signal.aborted, false);
      } else if (outcome === "canceled") {
        toggle.onclick();
        assert.equal(signal.aborted, true);
      }
      ticket.resolve(Response.json({ error: "Fixture ticket denial" }, { status }));
      await v.tick(0);
      await settle();
      if (outcome === "current") {
        assert.equal(v.workspace.querySelector("iframe"), null);
        assert.equal(panel.hidden, true);
        assert.match(v.text(), /Enter a pairing code/);
      } else {
        assert.equal(v.workspace.querySelector("iframe"), frame);
        assert.equal(frame.srcAssignments.length, 1);
        assert.equal(v.content.querySelector("textarea"), draft);
        assert.equal(draft.value, "Keep this Inbox draft");
        assert.equal(document.activeElement, draft);
        assert.doesNotMatch(v.text(), /Enter a pairing code|Owner desk access required/);
        if (outcome === "panel only") assert.match(v.text(panel), /Credits and usage limits unavailable/);
      }
    } finally {
      ticket.resolve();
      document.activeElement = null;
      if (!panel.hidden) toggle.onclick();
    }
  },
);

test("a compact Host 403 clears the paired owner panels and stops their polling", async t => {
  let reads = 0;
  const v = await mountShellList(t, "#projects/project", null, { strip: true,
    getStatus: () => { reads++; return Response.json({ error: "An owner desk session is required." }, { status: 403 }); },
  });
  await v.tick(0);
  assert.equal(v.elements.get("#desk-projects").hidden, false);
  assert.ok(v.workspace.querySelector("iframe"));
  assert.match(v.text(v.elements.get("#desk-projects")), /Fixture project/);
  await v.tick(60_000);
  await settle();
  assert.equal(reads, 1);
  assert.equal(v.elements.get("#desk-strip").hidden, true);
  assert.equal(v.elements.get("#desk-projects").hidden, true);
  assert.equal(v.elements.get("#desk-projects").children.length, 0);
  assert.equal(v.workspace.querySelector("iframe"), null);
  assert.match(v.text(), /Owner desk access required/);
  assert.doesNotMatch(v.text(), /Enter a pairing code/);
  await v.tick(60_000);
  assert.equal(reads, 1);
});

test("same-environment Issues capability changes update fallback, totals, backlog and Questions without stale replies", async t => {
  let enabled = false, hold = false;
  const delayed = Promise.withResolvers();
  t.after(delayed.resolve);
  const issue = decisionIssue(71, "Capability probe");
  const blocker = decisionIssue(81, "Stale capability response");
  const page = entries => ({ entries, errors: [], trackers: [{ tracker: "github", configured: true }], nextCursors: {} });
  const responses = (fresh, stale) => hold ? delayed.promise.then(() => page(stale)) : page(fresh);
  const v = await mountShellList(t, "#projects/project", null, {
    strip: true, issuesEnabled: () => enabled, decisionFixture: issue,
    roles: [{ project: "project", role: "Coordinator", thread: "worker" }],
    getWork(tag) {
      return tag === "issues.list" ? responses([issue], [blocker]) : { entries: [], errors: [], providers: [{ configured: true }] };
    },
    getScopedPage({ projectId, state }) {
      return responses(projectId === "project" ? state === "closed" ? [decisionIssue(72, "Closed")] : [issue] : [], [blocker]);
    },
  });
  const panel = v.elements.get("#desk-projects"), frame = v.workspace.querySelector("iframe");
  const tags = () => v.sockets.flatMap(socket => socket.sent).filter(request => request.tag === "issues.list");
  const update = async sequence => {
    v.advance(sequence, false);
    v.emit({ kind: "thread.updated", sequence });
    await v.tick(500);
    await v.tick(0);
    await settle();
  };
  v.updateProject({ repositoryIdentity: { provider: "github", owner: "fixture", name: "repo" } });
  await v.tick(0);
  await update(2);
  const fallback = panel.querySelectorAll("a").find(node => node.textContent === "Open GitHub Issues");
  const role = panel.querySelectorAll("input").find(node => node.placeholder === "Role, e.g. Coordinator");
  role.value = "Reviewer 2";
  assert.equal(fallback.hidden, false);
  assert.match(v.text(panel), /Open and closed issue totals unavailable/);
  assert.equal(tags().length, 0);
  enabled = true;
  await reconnectProjectsShell(v, 2);
  assert.equal(fallback.hidden, true);
  assert.match(v.text(panel), /1 open · 1 closed/);
  const backlog = [...panel.descendants()].find(node => node.dataset.dashboardKey === "project:backlog");
  const questions = [...panel.descendants()].find(node => node.dataset.dashboardKey === "project:questions");
  assert.match(v.text(backlog), /Capability probe/);
  const card = questions.querySelectorAll("article").find(node => node.querySelector("h2")?.textContent === "Capability probe");
  assert.ok(card);
  assert.equal(card.hidden, false);
  const review = findControl(card, "Review decision");
  assert.equal(review.disabled, false);
  await review.onclick();
  const answer = card.querySelector("textarea"), submit = findControl(card, "Submit answer");
  assert.ok(answer);
  answer.value = "Unsaved decision draft";

  hold = true;
  await update(4);
  const old = v.sockets.filter(socket => !socket.closed && socket.sent.some(request => request.tag === "issues.list"));
  assert.ok(old.length >= 3, "hold the old Questions, totals or backlog requests before disabling");
  const readsBeforeDisable = tags().length;
  enabled = false;
  await update(5);
  assert.ok(old.every(socket => socket.closed));
  assert.equal(fallback.hidden, false);
  assert.match(v.text(panel), /Open and closed issue totals unavailable/);
  assert.doesNotMatch(v.text(backlog), /Capability probe/);
  assert.match(v.text(questions), /This T3 environment does not expose Issues/);
  assert.equal(card.hidden, true);
  assert.equal(submit.disabled, true);
  const writes = () => v.sockets.flatMap(socket => socket.sent)
    .filter(request => ["issues.comment", "issues.setState", "orchestration.dispatchCommand"].includes(request.tag)).length;
  await submit.onclick();
  assert.equal(writes(), 0);
  hold = false;
  delayed.resolve();
  await settle();
  assert.equal(tags().length, readsBeforeDisable);
  assert.doesNotMatch(v.text(panel), /Stale capability response/);
  assert.doesNotMatch(v.text(panel), /1 open · 1 closed/);

  enabled = true;
  await update(6);
  assert.equal(fallback.hidden, true);
  assert.equal(card.hidden, false);
  assert.equal(card.querySelector("textarea"), answer);
  assert.equal(answer.value, "Unsaved decision draft");
  assert.match(v.text(panel), /1 open · 1 closed/);
  assert.equal(role.value, "Reviewer 2");
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  v.elements.get("#projects-toggle").onclick();
});

test("embedded backlog follows a prepend and reorder while retaining row identity, focus, and iframe", async t => {
  const issue = (number, title) => ({ projectId: "project", number, title, url: "https://example.test/work/" + number });
  const a = issue(1, "Backlog A"), b = issue(2, "Backlog B"), c = issue(3, "Backlog C");
  let entries = [a, b];
  const v = await mountShellList(t, "#projects/project", null, {
    strip: true,
    getWork(tag, id) {
      return tag === "issues.list" && id === "project"
        ? { ...projectWorkPage(id), entries } : projectWorkPage(id);
    },
  });
  await v.tick(0);
  const panel = v.elements.get("#desk-projects"), frame = v.workspace.querySelector("iframe");
  const backlog = [...panel.descendants()].find(node => node.dataset.dashboardKey === "project:backlog");
  const links = () => backlog.querySelectorAll("a").filter(node => node.textContent.includes("Backlog "));
  const [linkA, linkB] = links();
  assert.deepEqual(links().map(node => node.textContent), ["#1 Backlog A", "#2 Backlog B"]);
  const role = panel.querySelectorAll("input").find(node => node.placeholder === "Role, e.g. Coordinator");
  role.value = "Reviewer 2";
  document.activeElement = linkB;
  entries = [c, b, a];
  v.advance(2, false);
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(500);
  await v.tick(0);
  const [linkC, retainedB, retainedA] = links();
  assert.deepEqual(links().map(node => node.textContent), ["#3 Backlog C", "#2 Backlog B", "#1 Backlog A"]);
  assert.equal(linkC.href, c.url);
  assert.equal(retainedB, linkB);
  assert.equal(retainedA, linkA);
  assert.equal(document.activeElement, linkB);
  assert.equal(role.value, "Reviewer 2");
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  document.activeElement = null;
  v.elements.get("#projects-toggle").onclick();
});

test("embedded Agents keeps the focused workspace link through same-ID thread metadata changes", async t => {
  const v = await mountShellList(t, "#projects/project", null, { strip: true, secondWorker: true });
  await v.tick(0);
  const panel = v.elements.get("#desk-projects"), frame = v.workspace.querySelector("iframe");
  const agents = [...panel.descendants()].find(node => node.dataset.dashboardKey === "project:agents");
  const workspaceLinks = () => agents.querySelectorAll("a").filter(node => node.href?.startsWith("#workspace/"));
  assert.deepEqual(workspaceLinks().map(node => node.href), ["#workspace/worker", "#workspace/worker2"]);
  const role = agents.querySelectorAll("input").find(node => node.placeholder === "Role, e.g. Coordinator");
  role.value = "Reviewer 2";
  const update = async (sequence, fields) => {
    v.updateWorker(fields);
    v.advance(sequence, false);
    v.emit({ kind: "thread.updated", sequence });
    await v.tick(500);
    await v.tick(0);
  };
  const a = { url: "https://example.test/issues/1", displayKey: "#1" };
  const b = { pullRequest: { url: "https://example.test/pulls/2" }, displayKey: "#2" };
  await update(2, { issues: [a], pullRequests: [b] });
  const attached = url => agents.querySelectorAll("a").find(node => node.href === url);
  const originalPr = attached(b.pullRequest.url);
  assert.ok(originalPr);

  const [workerLink, secondLink] = workspaceLinks();
  document.activeElement = workerLink;
  await update(3, { title: "Renamed worker", status: "running", issues: [], pullRequests: [{ ...b, displayKey: "PR #2" }] });
  const after = workspaceLinks();
  assert.deepEqual(after.map(node => node.href), ["#workspace/worker", "#workspace/worker2"]);
  assert.ok(after[0] === workerLink && after[1] === secondLink, "retained workspace link nodes must stay mounted");
  assert.equal(workerLink.textContent, "Renamed worker");
  assert.equal(workerLink.parentNode.querySelector("small").textContent, "running");
  assert.equal(document.activeElement, workerLink);
  assert.equal(attached(a.url), undefined);
  assert.equal(attached(b.pullRequest.url), originalPr);
  assert.equal(originalPr.textContent, "PR #2");
  assert.equal(role.value, "Reviewer 2");
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  document.activeElement = null;
  v.elements.get("#projects-toggle").onclick();
});

test("embedded registered role keeps its focused workspace link and updates the same thread title and model", async t => {
  const v = await mountShellList(t, "#projects/project", null, {
    strip: true, roles: [{ project: "project", role: "Coordinator", thread: "worker" }],
  });
  await v.tick(0);
  const panel = v.elements.get("#desk-projects"), frame = v.workspace.querySelector("iframe");
  const agents = [...panel.descendants()].find(node => node.dataset.dashboardKey === "project:agents");
  const workerLinks = () => agents.querySelectorAll("a").filter(node => node.href === "#workspace/worker");
  const [roleLink, threadLink] = workerLinks();
  assert.deepEqual(workerLinks().map(node => node.textContent), ["Fixture thread", "Fixture thread"]);
  const roleDraft = agents.querySelectorAll("input").find(node => node.placeholder === "Role, e.g. Coordinator");
  roleDraft.value = "Reviewer 2";
  document.activeElement = roleLink;
  v.updateWorker({ title: "New worker", modelSelection: { provider: "codex", model: "new-model" } });
  v.advance(2, false);
  v.emit({ kind: "thread.updated", sequence: 2 });
  await v.tick(500);
  await v.tick(0);
  const next = workerLinks();
  assert.deepEqual(next.map(node => node.textContent), ["New worker", "New worker"]);
  assert.equal(next[0], roleLink);
  assert.equal(next[1], threadLink);
  assert.match(roleLink.parentNode.querySelector("small").textContent, /codex · new-model/);
  assert.equal(document.activeElement, roleLink);
  assert.equal(roleDraft.value, "Reviewer 2");
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  document.activeElement = null;
  v.elements.get("#projects-toggle").onclick();
});

test("embedded Projects follows a shell prepend and reorder without detaching a focused project", async t => {
  const extraProjects = [{ id: "b", title: "Project B" }];
  let order = ["project", "b"];
  const v = await mountShellList(t, "#projects/project", null, {
    strip: true, extraProjects,
    orderProjects: projects => order.map(id => projects.find(project => project.id === id)),
  });
  await v.tick(0);
  const panel = v.elements.get("#desk-projects"), frame = v.workspace.querySelector("iframe");
  const projects = () => panel.querySelectorAll("details").filter(node => /^project:(project|b|c)$/.test(node.dataset.dashboardKey || ""));
  const keys = () => projects().map(node => node.dataset.dashboardKey);
  const [a, b] = projects();
  assert.deepEqual(keys(), ["project:project", "project:b"]);
  assert.equal(a.open, true);
  assert.equal(b.open, false);
  const role = a.querySelectorAll("input").find(node => node.placeholder === "Role, e.g. Coordinator");
  role.value = "Reviewer 2";
  document.activeElement = role;
  extraProjects.push({ id: "c", title: "Project C" });
  order = ["c", "b", "project"];
  v.advance(2, false);
  v.emit({ kind: "project.updated", sequence: 2 });
  await v.tick(500);
  await v.tick(0);
  assert.deepEqual(keys(), ["project:c", "project:b", "project:project"]);
  assert.equal(projects()[1], b);
  assert.equal(projects()[2], a);
  assert.equal(b.open, false);
  assert.equal(a.open, true);
  assert.equal(document.activeElement, role);
  assert.equal(role.value, "Reviewer 2");
  assert.equal(v.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.length, 1);
  document.activeElement = null;
  v.elements.get("#projects-toggle").onclick();
});

test("OpenCode Go usage updates only the visible Providers card and keeps the T3 iframe", async t => {
  let reads = 0;
  const v = await mountShellList(t, "#inbox", null, {
    strip: true,
    getGoUsage() {
      reads++;
      return Response.json({
        environmentId: "fixture",
        usage: {
          checkedAt: "2026-11-23T12:00:00Z",
          windows: { weekly: { usedPercent: reads, remainingPercent: 100 - reads, resetsAt: "2026-11-30T00:00:00Z" } },
        },
      });
    },
  });
  const frame = v.workspace.querySelector("iframe");
  const toggle = v.elements.get("#providers-toggle");
  const panel = v.elements.get("#desk-providers");
  assert.equal(reads, 0);
  toggle.onclick();
  try {
    await v.tick(0);
    assert.equal(reads, 1);
    assert.match(v.text(panel), /Weekly: 1% used · 99% left/);
    assert.doesNotMatch(v.text(panel), /Shared allowance for the desk host’s Go account/);
    assert.match(v.text(panel), /Rolling 5-hour usage unavailable/);
    assert.equal(v.workspace.querySelector("iframe"), frame);
    await v.tick(60_000);
    assert.equal(reads, 2);
    assert.match(v.text(panel), /Weekly: 2% used · 98% left/);
  } finally {
    toggle.onclick();
  }
  await v.tick(60_000);
  assert.equal(reads, 2);
  assert.equal(v.workspace.querySelector("iframe"), frame);
});

test("legacy Providers reads OpenCode Go usage only while open and visible", async t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => '{"providers":false}', setItem() {} },
  });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else delete globalThis.localStorage;
  });
  let reads = 0;
  const held = Promise.withResolvers();
  let pendingSignal;
  const v = await mountShellList(t, "#providers", null, {
    getGoUsage(signal) {
      reads++;
      const response = () => Response.json({
        environmentId: "fixture",
        usage: { checkedAt: "2026-11-23T12:00:00Z", windows: {
          weekly: { usedPercent: reads, remainingPercent: 100 - reads },
        } },
      });
      if (reads !== 3) return response();
      pendingSignal = signal;
      return held.promise.then(response);
    },
  });
  const panel = v.content.querySelector("#providers-panel");
  assert.equal(panel.open, false);
  await v.tick(60_000);
  assert.equal(reads, 0);

  panel.open = true;
  panel.emit("toggle");
  await v.tick(0);
  assert.match(v.text(panel), /Weekly: 1% used/);
  await v.tick(59_999);
  assert.equal(reads, 1);
  await v.tick(1);
  assert.match(v.text(panel), /Weekly: 2% used/);
  await v.tick(60_000);
  assert.equal(reads, 3);
  document.visibilityState = "hidden";
  v.events.get("visibilitychange")();
  assert.equal(pendingSignal.aborted, true);
  held.resolve();
  await v.tick(60_000);
  assert.equal(reads, 3);
  assert.match(v.text(panel), /Weekly: 2% used/);
  document.visibilityState = "visible";
  v.events.get("visibilitychange")();
  await v.tick(0);
  assert.match(v.text(panel), /Weekly: 4% used/);

  panel.open = false;
  panel.emit("toggle");
  await v.tick(60_000);
  assert.equal(reads, 4);
});


// Lane identity (#42) re-hosted in the dashboard: role, agent, model, effort key and runtime
// mode beside each thread entry; agent-name refresh and its status in the Projects panel.
const laneFields = { providerInstanceId: "shared", runtimeMode: "approval-required",
  modelSelection: { model: "gpt-5", options: [{ id: "effort", value: "high" }] } };
const laneIdentities = (name = "Agent A") => ({ shared: { id: "shared", driver: "pi", displayName: name } });
const coordinator = [{ project: "project", role: "Coordinator", thread: "worker" }];
const laneMount = async (t, route, options = {}) => {
  return mountShellList(t, route, undefined, { roles: coordinator, threadFields: laneFields, ...options });
};

test("Lane identity: Projects shows role, agent, model, effort key and runtime mode with a same-origin link", async (t) => {
  const view = await laneMount(t, "#projects", { identities: laneIdentities() });
  const text = view.text();
  assert.match(text, /Coordinator\s+· Agent A \(pi\) · gpt-5 · effort=high · approval-required/);
  const open = [...view.content.descendants()].find((node) => node.textContent === "Open in T3");
  assert.equal(open.href, view.href.origin + workspaceThreadPath("fixture", "worker"));
  assert.equal(open.target, "_blank");
});

test("Lane identity: Inbox shows the same identity from the bootstrap payload", async (t) => {
  const view = await laneMount(t, "#inbox", { identities: laneIdentities() });
  assert.match(view.text(), /Agent A \(pi\) · gpt-5 · effort=high · approval-required/);
});

test("Lane identity: an unlisted provider instance falls back to its id, never a guessed name", async (t) => {
  const view = await laneMount(t, "#projects", { identities: {} });
  assert.match(view.text(), /shared · gpt-5/);
  assert.doesNotMatch(view.text(), /Agent A/);
});

test("Lane identity: an in-session model change is noted and does not cross environments", async (t) => {
  const view = await laneMount(t, "#projects", { identities: laneIdentities() });
  assert.doesNotMatch(view.text(), /changed while this desk was open/);
  view.updateWorker({ modelSelection: { model: "gpt-6", options: [] } });
  view.advance(2, false);
  await view.refresh();
  assert.match(view.text(), /changed while this desk was open: was gpt-5 on shared → now gpt-6 on shared/);
  view.switchEnvironment("other-environment");
  view.updateWorker({ modelSelection: { model: "gpt-7", options: [] } });
  await view.refresh();
  assert.doesNotMatch(view.text(), /changed while this desk was open/);
});

test("Lane identity: Refresh agent names is a same-origin POST, then the normal bootstrap, and updates the status and names", async (t) => {
  let refreshes = 0, name = "Agent A";
  const view = await laneMount(t, "#projects", { identities: () => laneIdentities(name), onRefresh: () => { refreshes++; } });
  assert.match(view.text(), /Agent names checked 2026-11-21 12:00:00 UTC/);
  name = "Agent B";
  const button = [...view.content.descendants()].find((node) => node.textContent === "Refresh agent names");
  await button.onclick();
  await settle();
  assert.equal(refreshes, 1);
  assert.match(view.text(), /Agent B \(pi\)/);
  assert.doesNotMatch(view.text(), /Agent A/);
});

test("Lane identity: Refresh agent names pauses while the owner has unsent edits and keeps the draft", async (t) => {
  let refreshes = 0;
  const view = await laneMount(t, "#projects", { identities: laneIdentities(), onRefresh: () => { refreshes++; } });
  const draft = [...view.content.descendants()].find((node) => node.tag === "input");
  draft.value = "Coordinator draft";
  const button = [...view.content.descendants()].find((node) => node.textContent === "Refresh agent names");
  await button.onclick();
  await settle();
  assert.equal(refreshes, 1);
  assert.match(view.notice.textContent, /paused while you have unsent edits/);
  assert.equal(draft.value, "Coordinator draft");
  assert.ok(view.content.contains(draft), "the draft field is not replaced");
});

test("Lane identity: a stale names read cannot render after a newer foreground read for another environment", async (t) => {
  let release, label = "Old name";
  const view = await laneMount(t, "#projects", { identities: () => laneIdentities(label), holdRefresh: () => new Promise((resolve) => { release = resolve; }) });
  const button = [...view.content.descendants()].find((node) => node.textContent === "Refresh agent names");
  const pending = button.onclick();
  await settle();
  view.switchEnvironment("new-environment");
  label = "Fresh name";
  await view.refresh();
  assert.match(view.text(), /Fresh name/);
  label = "Stale name"; // what the held read's bootstrap would return once released
  release();
  await pending;
  await settle();
  assert.match(view.text(), /Fresh name/);
  assert.doesNotMatch(view.text(), /Stale name|Old name/);
});

const trackedFrame = (view, pathname = "/fixture/worker") => {
  const frame = view.workspace.querySelector("iframe");
  const contentWindow = frame.contentWindow;
  contentWindow.location.pathname = pathname;
  contentWindow.navigation = { handlers: new Map(), addEventListener(type, fn) { this.handlers.set(type, fn); } };
  return { frame, navigation: contentWindow.navigation, contentWindow };
};
const workspaceControl = (view, id) => view.workspace.querySelector("#" + id);
// The workspace no longer shows its navigation state. Returning to the workspace without naming a thread is what
// reconciles a document that committed before load without reloading anything. The pending monitor does the same on its
// 200 ms tick; the unit harness has no window.setTimeout, so that tick is exercised by the real-Chromium check in
// scripts/verify-workspace-browser.mjs (its monitor phase), and these tests read the frame's own state.
const reobserveWorkspace = async (view) => { view.href.hash = "#workspace"; await view.refresh(); };

// #109: the host-details area (and the workspace panel) carry none of the removed controls, in any workspace state.
const removedWorkspaceControls = ["workspace-external", "workspace-current", "workspace-identity", "workspace-pending", "workspace-stay", "workspace-retry"];
const removedWorkspaceText = /Open T3 in a tab|Current document|Open in T3|Navigation pending|Stay here|Retry destination|Destination unavailable|approval-required|effort=|Agent A \(pi\)/;
test("the host-details area and workspace panel carry no Open T3 in a tab, Current document, lane line or Open in T3 link", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities(), strip: true });
  const host = view.elements.get("#desk-host");
  const { frame, navigation } = trackedFrame(view);
  const audit = (when) => {
    for (const id of removedWorkspaceControls) {
      assert.equal(host.querySelector("#" + id), null, `${id} is not in the host-details area ${when}`);
      assert.equal(view.workspace.querySelector("#" + id), null, `${id} is not in the workspace panel ${when}`);
    }
    assert.doesNotMatch(view.text(host), removedWorkspaceText, "no removed text in the host-details area " + when);
    assert.doesNotMatch(view.text(view.workspace), removedWorkspaceText, "no removed text in the workspace panel " + when);
    assert.equal(host.querySelectorAll("a").filter((a) => /T3/.test(a.textContent)).length, 0, "no T3 link in the host-details area " + when);
  };
  audit("before load");
  frame.emit("load");
  audit("after load");
  navigation.handlers.get("navigate")({ destination: { url: "http://desk.test/fixture/other", sameDocument: false }, formData: null });
  audit("while a navigation is pending");
  view.elements.get("#host-toggle").onclick(); // open the host details
  assert.equal(host.hidden, false);
  audit("with the host details open");
  view.switchEnvironment("other-environment");
  await view.refresh();
  audit("after an environment change");
  assert.equal(view.workspace.querySelectorAll("iframe").length <= 1, true);
});

// --- Review HOLD (Reviewer 2, 7b4622b): commit-before-load, Stay continuity, ported race coverage ---
const commitDocument = (frame, pathname) => {
  const window = frame.contentWindow;
  const navigation = { handlers: new Map(), addEventListener(type, fn) { this.handlers.set(type, fn); } };
  window.document = {}; // a navigation commits a new document object before the iframe load event
  window.navigation = navigation;
  window.location.pathname = pathname;
  return navigation;
};

test("Workspace: a requested document that commits before load is current and tracked at once", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  const frame = view.workspace.querySelector("iframe");
  assert.equal(frame.dataset.pendingPath, "/fixture/worker");
  const navigation = commitDocument(frame, "/fixture/worker"); // commit; no load event yet
  await reobserveWorkspace(view); // returning to the workspace observes the commit
  assert.equal(frame.dataset.pendingPath, undefined);
  assert.equal(frame.dataset.unknownNavigation, undefined);
  assert.ok(navigation.handlers.has("navigate") && navigation.handlers.has("currententrychange"), "tracking is installed before load");
  navigation.handlers.get("navigate")({ destination: { url: "http://desk.test/fixture/other", sameDocument: false }, formData: null });
  assert.equal(frame.dataset.pendingPath, "/fixture/other", "a later in-frame navigation is tracked as pending");
});

test("Workspace: a document that commits at a different path than requested leaves the destination unknown", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  const frame = view.workspace.querySelector("iframe");
  const navigation = commitDocument(frame, "/fixture/redirected");
  await reobserveWorkspace(view);
  assert.equal(frame.dataset.pendingPath, undefined);
  assert.equal(frame.dataset.unknownNavigation, "true");
  assert.ok(navigation.handlers.has("navigate"), "the committed document is tracked");
});

// Names refresh (POST then bootstrap) under the current boundary-ticket and generation guards.
const namesButtonOf = (view) => [...view.content.descendants()].find((node) => node.textContent === "Refresh agent names");

test("Names refresh: a failing bootstrap after the POST reports the error, keeps the previous names and can be retried", async (t) => {
  let failGet = false, name = "Agent A";
  const view = await laneMount(t, "#projects", { identities: () => laneIdentities(name),
    holdBootstrap: () => failGet ? Response.json({ error: "bootstrap unavailable" }, { status: 503 }) : undefined });
  failGet = true; name = "Agent B";
  await namesButtonOf(view).onclick();
  await settle();
  assert.match(view.notice.textContent, /bootstrap unavailable/);
  assert.match(view.text(), /Agent A \(pi\)/, "the previous names stay on screen");
  failGet = false;
  await namesButtonOf(view).onclick();
  await settle();
  assert.match(view.text(), /Agent B \(pi\)/);
});

test("Names refresh: an unpaired POST clears the hidden workspace and shows pairing without a follow-up read", async (t) => {
  let gets = 0, unpaired = false;
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities(), holdBootstrap: () => { gets++; },
    holdRefresh: () => unpaired ? Response.json({ paired: false }) : undefined });
  trackedFrame(view).frame.emit("load");
  view.href.hash = "#projects";
  await view.refresh();
  assert.ok(view.workspace.querySelector("iframe"), "the workspace frame is retained, hidden");
  unpaired = true;
  const before = gets;
  await namesButtonOf(view).onclick();
  await settle();
  assert.match(view.text(), /Connect to your desk/);
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(gets, before, "the unpaired POST is final; no bootstrap GET follows");
});

test("Names refresh: discovering a new environment retires the old controls and the retained workspace", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  trackedFrame(view).frame.emit("load");
  view.href.hash = "#projects";
  await view.refresh();
  const oldRole = [...view.content.descendants()].find((node) => node.tag === "input");
  view.switchEnvironment("new-env");
  await namesButtonOf(view).onclick();
  await settle();
  assert.equal(view.content.contains(oldRole), false, "controls from the old environment are gone");
  assert.equal(view.workspace.querySelector("iframe"), null, "the old environment's workspace is discarded");
  assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/worker")));
});

test("Names refresh: an obsolete POST failure cannot overwrite what a newer foreground read shows", async (t) => {
  let release;
  const view = await laneMount(t, "#projects", { identities: laneIdentities(),
    holdRefresh: () => new Promise((resolve) => { release = () => resolve(Response.json({ error: "old POST failure" }, { status: 500 })); }) });
  const pending = namesButtonOf(view).onclick();
  await settle();
  await view.refresh(); // a newer foreground read supersedes the names read
  release();
  await pending;
  await settle();
  assert.doesNotMatch(view.notice.textContent, /old POST failure/);
  assert.match(view.text(), /Agent A \(pi\)/);
});

test("Names refresh: a current failure stays visible when an older shell read finishes later", async (t) => {
  let gate;
  const view = await laneMount(t, "#projects", { identities: laneIdentities(),
    holdBootstrap: () => gate?.promise, holdRefresh: () => Response.json({ error: "names failed" }, { status: 500 }) });
  gate = Promise.withResolvers();
  const held = gate;
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500); // the shell read starts and waits at the bootstrap
  gate = undefined;
  await namesButtonOf(view).onclick(); // a newer read fails at once
  assert.match(view.notice.textContent, /names failed/);
  held.resolve();
  await settle();
  await view.tick(1500);
  assert.match(view.notice.textContent, /names failed/, "the older read's result does not clear the newer failure");
});

test("Names refresh during a held team setup stops the setup safely: no role is assigned after the boundary changed", async (t) => {
  const roles = ["VP", "Coordinator", "Reviewer 1", "Reviewer 2"].map((role) => ({ project: "project", role, thread: "existing-" + role }));
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    roles, modelSelection: { model: "fixture", providerInstanceId: "fixture" }, identities: laneIdentities(), trackRoles: true,
    holdCreate: () => { if (hold) { started.resolve(); return held.promise; } },
  });
  hold = true;
  const setup = findControl(view.content, "Set up missing team roles").onclick();
  await started.promise;
  hold = false;
  await namesButtonOf(view).onclick(); // same environment, but a newer boundary read
  held.resolve();
  await setup;
  await settle();
  assert.deepEqual(view.roleAssignments, [], "the stale setup assigned nothing");
  assert.match(view.notice.textContent, /Environment or team setup changed|paused for verification/);
});

for (const [name, status, retainsFrame] of [["401 revalidates pairing and clears the workspace", 401, false], ["a transient 503 retains the workspace without revalidating pairing", 503, true]]) {
  test(`Shell stream ticket: ${name}`, async (t) => {
    let ticketStatus = 200, gets = 0;
    const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities(), holdBootstrap: () => { gets++; },
      holdTicket: () => ticketStatus === 200 ? undefined : Response.json({ error: "ticket" }, { status: ticketStatus }) });
    const { frame } = trackedFrame(view);
    frame.emit("load");
    view.href.hash = "#projects"; // legacy shell view keeps its stream; the workspace frame is retained hidden
    await view.refresh();
    await settle();
    const reads = gets;
    if (status === 401) view.setPaired(false);
    ticketStatus = status;
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    await view.tick(500);
    if (retainsFrame) {
      assert.equal(gets, reads, "a transient failure does not read the desk");
      assert.equal(view.workspace.querySelector("iframe"), frame);
    } else {
      assert.ok(gets > reads, "a refused ticket triggers a desk read");
      assert.match(view.text(), /Connect to your desk/);
      assert.equal(view.workspace.querySelector("iframe"), null);
    }
  });
}

test("Environment change discards the hidden generic workspace frame", async (t) => {
  const view = await laneMount(t, "#workspace", { identities: laneIdentities() });
  const frame = view.workspace.querySelector("iframe");
  assert.ok(frame);
  view.href.hash = "#projects";
  await view.refresh();
  view.switchEnvironment("new-env");
  await view.refresh();
  assert.equal(view.workspace.querySelector("iframe"), null);
});

// --- Ported lane race and workspace coverage (see docs/pr42-test-mapping.md) ---
const allowedReads = new Set(["/desk/api/bootstrap", "/api/auth/websocket-ticket/rpc"]);
const fetchedPaths = () => globalThis.fetch.mock.calls.map((call) => call.arguments[0]);

test("Lane identity: Inbox and an in-session model change use only the bootstrap read, never a per-row read", async (t) => {
  const view = await laneMount(t, "#inbox", { identities: laneIdentities() });
  view.updateWorker({ modelSelection: { model: "gpt-6", options: [] } });
  view.advance(2, false);
  await view.refresh();
  assert.match(view.text(), /changed while this desk was open: was gpt-5 on shared → now gpt-6 on shared/);
  assert.ok(fetchedPaths().every((path) => allowedReads.has(path)), "unexpected reads: " + fetchedPaths().filter((path) => !allowedReads.has(path)));
});

test("Inbox drawer from the previous environment is discarded on an environment switch", async (t) => {
  const view = await mountInbox(t, [inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 })],
    { projection: () => ({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "hello there" }] }) });
  const toggle = findControl(inboxRows(view)[0], "Messages (4)");
  await toggle.onclick();
  await settle();
  assert.match(view.text(), /hello there/);
  view.switchEnvironment("other-environment");
  await view.refresh();
  assert.doesNotMatch(view.text(), /hello there/, "the old environment's drawer text is gone");
  assert.equal(findControl(inboxRows(view)[0], "Messages (4)").getAttribute("aria-expanded"), "false");
});

test("Inbox: a late drawer projection cannot appear after an environment switch", async (t) => {
  let release;
  const view = await mountInbox(t, [inboxThread("alpha", "Alpha thread", { minutes: 5, updatedMinutes: 5, text: "alpha body", itemCount: 4 })],
    { projection: () => new Promise((resolve) => { release = () => resolve({ messages: [{ id: "m1", role: "user", createdAt: new Date().toISOString(), text: "late text" }] }); }) });
  const pending = findControl(inboxRows(view)[0], "Messages (4)").onclick();
  await settle();
  view.switchEnvironment("other-environment");
  await view.refresh();
  release();
  await pending;
  await settle();
  assert.doesNotMatch(view.text(), /late text/);
});

test("Workspace: an explicit return supersedes a different pending navigation", async (t) => {
  const other = { id: "other", projectId: "project", title: "Other thread", status: "idle", updatedAt: "2026-11-18T00:00:00Z", ...laneFields };
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities(), extraThreads: [other] });
  const { frame, navigation } = trackedFrame(view, "/fixture/worker");
  frame.emit("load");
  view.href.hash = "#workspace/other";
  await view.refresh();
  assert.equal(frame.srcAssignments.at(-1), "/fixture/other");
  navigation.handlers.get("currententrychange")(); // the old document replaces its state while navigation is pending
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  view.href.hash = "#workspace/worker";
  await view.refresh();
  assert.deepEqual(frame.srcAssignments.slice(-2), ["/fixture/other", "/fixture/worker"]);
  assert.equal(frame.dataset.pendingPath, "/fixture/worker", "the explicit return is the pending destination");
  frame.emit("load");
  assert.equal(frame.dataset.pendingPath, undefined, "its load settles it");
});

test("Workspace: the initial request stays pending while its attached document is unchanged, and re-renders do not re-assign src", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  const frame = view.workspace.querySelector("iframe");
  assert.equal(frame.dataset.pendingPath, "/fixture/worker");
  const count = frame.srcAssignments.length;
  await reobserveWorkspace(view);
  await reobserveWorkspace(view);
  assert.equal(frame.dataset.pendingPath, "/fixture/worker", "an unchanged attached document is still the pending request");
  assert.equal(frame.srcAssignments.length, count, "re-rendering the same route never reloads the frame");
});

test("Workspace: a newer internal navigation replaces the pending destination and an old document cannot", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  const { frame, navigation } = trackedFrame(view);
  frame.emit("load");
  const navigate = navigation.handlers.get("navigate");
  navigate({ destination: { url: "http://desk.test/fixture/first", sameDocument: false }, formData: null });
  navigate({ destination: { url: "http://desk.test/fixture/latest", sameDocument: false }, formData: null });
  assert.equal(frame.dataset.pendingPath, "/fixture/latest");
  frame.contentWindow.navigation = { addEventListener() {} }; // a newer document owns the frame now
  navigate({ destination: { url: "http://desk.test/fixture/stale", sameDocument: false }, formData: null });
  assert.equal(frame.dataset.pendingPath, "/fixture/latest", "the old document's events cannot replace the destination");
});

for (const url of ["http://desk.test/pull-requests?repository=fixture&number=42", "http://desk.test/fixture/worker?view=changes", "http://desk.test/fixture/worker#details", "http://desk.test/fixture/worker/"]) {
  test(`Workspace: an unrepresentable navigation to ${url} is tracked as unknown, not as a pending destination`, async (t) => {
    const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
    const { frame, navigation } = trackedFrame(view);
    frame.emit("load");
    navigation.handlers.get("navigate")({ destination: { url, sameDocument: false }, formData: null });
    assert.equal(frame.dataset.pendingPath, undefined);
    assert.equal(frame.dataset.unknownNavigation, "true");
  });
}

test("Environment change discards the open generic workspace frame", async (t) => {
  const view = await laneMount(t, "#workspace", { identities: laneIdentities() });
  const old = view.workspace.querySelector("iframe");
  assert.ok(old);
  view.switchEnvironment("new-env");
  await view.refresh();
  const replacement = view.workspace.querySelector("iframe");
  assert.notEqual(replacement, old, "the old environment's frame is not reused");
  assert.equal(view.workspace.querySelectorAll("iframe").length, 1);
});

test("Names refresh with the same environment does not cancel a pending Workspace navigation", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  const { frame, navigation } = trackedFrame(view);
  frame.emit("load");
  navigation.handlers.get("navigate")({ destination: { url: "http://desk.test/fixture/other", sameDocument: false }, formData: null });
  view.href.hash = "#projects";
  await view.refresh();
  await namesButtonOf(view).onclick();
  await settle();
  assert.equal(view.workspace.querySelector("iframe"), frame);
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  assert.equal(frame.srcAssignments.filter((src) => src === "/fixture/other").length, 0, "the names refresh navigated nothing");
});

test("Names refresh: role edits made during the read are preserved and the render is paused", async (t) => {
  let gate;
  const view = await laneMount(t, "#projects", { identities: laneIdentities(), holdRefresh: () => gate?.promise });
  const draft = [...view.content.descendants()].find((node) => node.tag === "input");
  gate = Promise.withResolvers();
  const pending = namesButtonOf(view).onclick();
  await settle();
  draft.value = "typed during the read";
  gate.resolve();
  await pending;
  await settle();
  assert.equal(draft.value, "typed during the read");
  assert.ok(view.content.contains(draft));
  assert.match(view.notice.textContent, /paused while you have unsent edits/);
});

test("Names refresh: a newer names read fences an older held shell read", async (t) => {
  let shellGate, label = "Old name";
  const view = await laneMount(t, "#projects", { identities: () => laneIdentities(label), holdBootstrap: () => shellGate?.promise });
  shellGate = Promise.withResolvers();
  const held = shellGate;
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500); // the shell read starts and waits at the bootstrap
  shellGate = undefined;
  label = "Names win";
  await namesButtonOf(view).onclick();
  await settle();
  label = "Stale shell name"; // what the held shell read would return once released
  held.resolve();
  await settle();
  await view.tick(1500);
  assert.match(view.text(), /Names win/);
  assert.doesNotMatch(view.text(), /Stale shell name/);
});

test("Names refresh: a shell update that arrives during a pending names read waits for it and never overwrites it", async (t) => {
  let namesGate, label = "Old name";
  const view = await laneMount(t, "#projects", { identities: () => laneIdentities(label), holdRefresh: () => namesGate?.promise });
  namesGate = Promise.withResolvers();
  const names = namesButtonOf(view).onclick();
  await settle();
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  label = "Newest name";
  await view.tick(500);
  assert.doesNotMatch(view.text(), /Newest name/, "the pending names action pauses the shell refresh");
  namesGate.resolve();
  await names;
  await settle();
  await view.tick(2000);
  assert.match(view.text(), /Newest name/, "the deferred shell update applies afterwards");
});

test("Team setup stops after a held role reply and an environment recovery", async (t) => {
  const roles = ["VP", "Coordinator", "Reviewer 1", "Reviewer 2"].map((role) => ({ project: "project", role, thread: "existing-" + role }));
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const view = await mountShellList(t, "#projects/project", undefined, {
    roles, modelSelection: { model: "fixture", providerInstanceId: "fixture" }, trackRoles: true, holdCreate: () => undefined,
    holdRole: () => { if (hold) { started.resolve(); return held.promise; } },
  });
  hold = true;
  const setup = findControl(view.content, "Set up missing team roles").onclick();
  await started.promise;
  hold = false;
  view.switchEnvironment("recovered-env");
  await view.refresh();
  held.resolve();
  await setup;
  await settle();
  const creates = view.sockets.flatMap((socket) => socket.sent).filter((item) => item.payload?.type === "thread.create");
  assert.equal(creates.length, 1, "only the first missing role's thread was created; the second never starts after recovery");
  assert.equal(view.roleAssignments.length, 1, "no role is assigned after the held reply once the environment changed");
});

test("Workspace: an explicit navigation applies the requested route after a held read, and a shell update during the read changes nothing meanwhile", async (t) => {
  let gate;
  const view = await laneMount(t, "#workspace", { identities: laneIdentities(), holdBootstrap: () => gate?.promise });
  const frame = view.workspace.querySelector("iframe");
  frame.emit("load");
  assert.deepEqual(frame.srcAssignments, ["/"], "the generic workspace opens the T3 root");
  gate = Promise.withResolvers();
  const held = gate;
  view.href.hash = "#workspace/worker";
  const navigation = view.refresh(); // the explicit destination's bootstrap read is held
  await settle();
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.deepEqual(frame.srcAssignments, ["/"], "nothing navigates the frame while the read is held");
  gate = undefined;
  held.resolve();
  await navigation;
  await settle();
  await view.tick(1000);
  assert.deepEqual(frame.srcAssignments, ["/", "/fixture/worker"], "the requested route is applied once, after the read");
  assert.equal(view.workspace.querySelector("iframe"), frame, "the same frame is reused");
  assert.equal(view.href.hash, "#workspace/worker");
});

test("Workspace: an initial request whose committed document is unreadable is terminal and never re-enters", async (t) => {
  const view = await laneMount(t, "#workspace/worker", { identities: laneIdentities() });
  const frame = view.workspace.querySelector("iframe");
  assert.equal(frame.dataset.pendingPath, "/fixture/worker", "the request is pending while it is attached");
  const window = frame.contentWindow, denied = () => { throw new DOMException("Blocked a frame from accessing a cross-origin frame.", "SecurityError"); };
  // Chromium commits the redirected, sandboxed (opaque-origin) document before load; the desk can read neither its document nor its location.
  Object.defineProperty(window, "document", { get: denied, configurable: true });
  Object.defineProperty(window, "location", { get: denied, configurable: true });
  for (let i = 0; i < 3; i++) await reobserveWorkspace(view); // no RangeError, however often the workspace is returned to
  assert.equal(frame.dataset.pendingPath, undefined);
  assert.equal(frame.dataset.unknownNavigation, "true");
  assert.equal(frame.srcAssignments.length, 1, "nothing navigates a destination that is unknown");
  // A new explicit request ends the terminal state.
  Object.defineProperty(window, "document", { value: {}, configurable: true });
  Object.defineProperty(window, "location", { value: { pathname: "/fixture/other", search: "", hash: "", href: "http://desk.test/fixture/other" }, configurable: true });
  view.href.hash = "#workspace/other";
  await view.refresh();
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  assert.equal(frame.srcAssignments.at(-1), "/fixture/other");
});

test("the legacy Play bookmark opens the strip panel without requesting or linking the legacy target", async t => {
  const calls = [];
  let environmentId = "fixture";
  t.mock.method(globalThis, "fetch", async route => {
    calls.push(route);
    if (route !== "/desk/api/bootstrap") return Response.json({}, { status: 404 });
    return Response.json({
      paired: true, env: { environmentId, orchestrationProtocolVersion: 2, capabilities: { issues: false } },
      desk: { roles: [], browserPlay: true, play: "http://127.0.0.1:8787/game" },
      shell: { projects: [], threads: [] },
    });
  });
  const view = await mountQuestions(t, "#play", true);
  await view.refresh();
  const panel = view.elements.get("#desk-play"), toggle = view.elements.get("#play-toggle");
  const play = panel.querySelector("iframe"), workspace = view.workspace.querySelector("iframe");
  assert.equal(view.href.hash, "#workspace");
  assert.equal(view.content.hidden, true);
  assert.equal(panel.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(play.src, "/desk/play/");
  assert.equal(panel.querySelector("a"), null);
  assert.ok(!calls.some(path => path === "/desk/api/status" || path.includes("play/refresh") || path.includes("8787")));
  assert.ok(workspace);
  await view.refresh();
  assert.equal(panel.querySelector("iframe"), play, "refresh does not restart the game");
  toggle.onclick();
  assert.equal(panel.hidden, true);
  assert.equal(panel.querySelector("iframe"), null, "closing destroys the game context");
  assert.equal(view.workspace.querySelector("iframe"), workspace);
  const checkbox = view.elements.get("#play-check");
  document.hasFocus = () => true;
  checkbox.focus = () => assert.fail("scripted activation must not claim gameplay focus");
  checkbox.checked = true;
  checkbox.onchange?.({ isTrusted: true });
  assert.equal(panel.hidden, true, "a browser-generated change cannot authorize Play");
  checkbox.onclick({ isTrusted: false });
  assert.equal(panel.hidden, false);
  assert.notEqual(panel.querySelector("iframe"), play);
  environmentId = "different";
  await view.refresh();
  assert.equal(panel.hidden, true);
  assert.equal(panel.querySelector("iframe"), null, "an environment change stops Play");
});

test("unprovisioned Play opens in the strip without an iframe or external fallback", async t => {
  t.mock.method(globalThis, "fetch", async route => {
    assert.equal(route, "/desk/api/bootstrap");
    return Response.json({
      paired: true, env: { environmentId: "fixture", orchestrationProtocolVersion: 2, capabilities: { issues: false } },
      desk: { roles: [], play: "http://127.0.0.1:8787/game" },
      shell: { projects: [], threads: [] },
    });
  });
  const view = await mountQuestions(t, "#workspace", true);
  await view.refresh();
  const panel = view.elements.get("#desk-play");
  view.elements.get("#play-toggle").onclick();
  assert.match(view.text(panel), /private runtime and game files/);
  assert.equal(panel.querySelector("iframe"), null);
  assert.equal(panel.querySelector("a"), null);
});

// --- Host pressure and free space (issue #11) ---
const monitorFixture = (over = {}) => ({
  now: Date.parse("2026-11-24T12:00:30.000Z"), intervalMs: 30000,
  pressure: { state: "ok", source: "/proc/pressure", sampledAt: Date.parse("2026-11-24T12:00:20.000Z"), ageMs: 10000, stale: false, staleAfterMs: 90000,
    cpu: { some: { avg10: 1.5, avg60: 0.8 } }, memory: { some: { avg10: 0.2, avg60: 0.1 } }, io: { some: { avg10: 12, avg60: 7.25 } } },
  load: { state: "ok", source: "/proc/loadavg", sampledAt: Date.parse("2026-11-24T12:00:20.000Z"), ageMs: 10000, stale: false, staleAfterMs: 90000, load1: 0.52, load5: 0.58, load15: 0.59, cpus: 8 },
  space: { state: "ok", source: "statfs", sampledAt: Date.parse("2026-11-24T12:00:20.000Z"), ageMs: 10000, stale: false, staleAfterMs: 90000, problems: [],
    roots: [{ path: "/", total: 4 * 1024 ** 3, free: 1024 ** 3, available: 1024 ** 3, ramBacked: false, fsType: null }, { path: "/tmp", total: 8 * 1024 ** 3, free: 4 * 1024 ** 3, available: 4 * 1024 ** 3, ramBacked: true, fsType: "tmpfs" }] },
  ...over,
});
const monitorCards = (view, root = view.content) => [...root.descendants()].filter((node) => node.tag === "article" && node.dataset.state);

test("Host: the Projects panel shows each reading with its source, sample time and state", async (t) => {
  const view = await mountShellList(t, "#projects", undefined, { hostMonitor: monitorFixture() });
  const cards = monitorCards(view);
  assert.deepEqual(cards.map((card) => card.dataset.state), ["ok", "ok", "ok"]);
  const text = view.text();
  assert.match(text, /Source: \/proc\/pressure · sampled 12:00:20 UTC/);
  assert.match(text, /CPU: some avg10 1\.5% · avg60 0\.8%/);
  assert.match(text, /0\.52 · 0\.58 · 0\.59 \(1 \/ 5 \/ 15 min\) on 8 CPUs/);
  assert.match(text, /\/tmp \(RAM-backed tmpfs\): 4\.0 GiB available of 8\.0 GiB · 50% occupied/);
  assert.doesNotMatch(text, /Largest \/tmp|big-dir/, "no /tmp consumers section");
});

test("Host: stale and unavailable readings are marked and carry no numbers", async (t) => {
  const view = await mountShellList(t, "#projects", undefined, { hostMonitor: monitorFixture({
    pressure: { state: "unavailable", source: "/proc/pressure", sampledAt: Date.parse("2026-11-24T12:00:20.000Z"), reason: "Pressure stall information is not available on this host." },
    load: { ...monitorFixture().load, stale: true, ageMs: 200000 },
  }) });
  assert.deepEqual(monitorCards(view).map((card) => card.dataset.state), ["unavailable", "stale", "ok"]);
  assert.match(view.text(monitorCards(view)[0]), /Pressure stall information is not available on this host\./);
  assert.doesNotMatch(view.text(monitorCards(view)[0]), /avg10/);
  assert.match(view.text(monitorCards(view)[1]), /· stale/);
});

test("Host: a desk that sends no monitor is shown as unavailable", async (t) => {
  const view = await mountShellList(t, "#projects");
  assert.deepEqual(monitorCards(view).map((card) => card.dataset.state), ["unavailable"]);
  assert.match(view.text(monitorCards(view)[0]), /This desk did not report host pressure\./);
});

test("Host: the compact strip's details show the same readings when opened", async (t) => {
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, hostMonitor: monitorFixture() });
  view.elements.get("#host-toggle").onclick();
  assert.equal(view.elements.get("#desk-host").hidden, false);
  const cards = monitorCards(view, view.elements.get("#host-detail-metrics"));
  assert.deepEqual(cards.map((card) => card.dataset.state), ["ok", "ok", "ok"]);
  assert.match(view.text(view.elements.get("#host-detail-metrics")), /Source: statfs · sampled 12:00:20 UTC/);
});

test("Host: an open panel turns its readings stale when the desk stops refreshing, without any new render", async (t) => {
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, hostMonitor: monitorFixture(),
    getStatus: () => Response.json({ error: "status unavailable" }, { status: 503 }) });
  const realNow = performance.now();
  let clock = realNow;
  t.mock.method(performance, "now", () => clock);
  view.elements.get("#host-toggle").onclick();
  await settle(); // opening the panel starts one status read, which the fixture fails
  const metrics = view.elements.get("#host-detail-metrics");
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["ok", "ok", "ok"]);
  clock = realNow + 100_000; // beyond the 90 s bound for pressure, load and space
  await view.tick(15_000);
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["stale", "stale", "stale"]);
  assert.match(view.text(metrics), /· stale/);
  await settle();
});

test("Host: aging stops when the page goes away (no timer left behind) and resumes when it returns", async (t) => {
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, hostMonitor: monitorFixture(),
    getStatus: () => Response.json({ error: "status unavailable" }, { status: 503 }) });
  const realNow = performance.now();
  let clock = realNow;
  t.mock.method(performance, "now", () => clock);
  view.elements.get("#host-toggle").onclick();
  await settle();
  const metrics = view.elements.get("#host-detail-metrics");
  view.events.get("pagehide")();
  clock = realNow + 100_000;
  await view.tick(15_000);
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["ok", "ok", "ok"], "no recheck while the page is away");
  view.events.get("pageshow")({ persisted: false });
  await view.tick(15_000);
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["stale", "stale", "stale"], "aging resumes on return");
  await settle();
});

test("Host: a wall-clock rollback in the page cannot freeze aging; the age comes from the monotonic clock, including across pagehide and pageshow", async (t) => {
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, hostMonitor: monitorFixture(),
    getStatus: () => Response.json({ error: "status unavailable" }, { status: 503 }) });
  const wall0 = Date.now(), mono0 = performance.now();
  let wall = wall0, mono = mono0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  view.elements.get("#host-toggle").onclick();
  await settle();
  const metrics = view.elements.get("#host-detail-metrics");
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["ok", "ok", "ok"]);
  wall = wall0 - 300_000; mono = mono0 + 91_000; // the wall clock steps back five minutes; 91 s really pass
  await view.tick(15_000);
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["stale", "stale", "stale"], "stale at 91 s although Date.now went backwards");
  await settle();
});

test("Host: a sleep (wall clock advances, monotonic clock pauses) turns the readings stale on wake", async (t) => {
  const view = await mountShellList(t, "#inbox", undefined, { strip: true, hostMonitor: monitorFixture(),
    getStatus: () => Response.json({ error: "status unavailable" }, { status: 503 }) });
  const wall0 = Date.now(), mono0 = performance.now();
  let wall = wall0, mono = mono0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  view.elements.get("#host-toggle").onclick();
  await settle();
  const metrics = view.elements.get("#host-detail-metrics");
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["ok", "ok", "ok"]);
  wall = wall0 + 6 * 3_600_000; mono = mono0 + 20_000; // six hours asleep, twenty monotonic seconds
  await view.tick(15_000);
  assert.deepEqual(monitorCards(view, metrics).map((card) => card.dataset.state), ["stale", "stale", "stale"]);
  await settle();
});

// --- Questions retired from top navigation (issue #104, docs/decisions/2026-11-23-retire-questions-view.md) ---
const retiredNavRoutes = ["#projects", "#workspace", "#questions", "#memory", "#inbox"];
for (const route of retiredNavRoutes) {
  test("top navigation has no Questions tab or badge on " + route, async (t) => {
    const pendingRequest = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
    const view = await mountShellList(t, route, (path) => (path.endsWith("/sessions") ? { sessions: [] } : {}), { pendingRequest });
    await settle();
    const tabs = view.nav.querySelectorAll("a");
    assert.deepEqual(tabs.map((tab) => tab.href), ["#projects", "#workspace"], "exactly Projects and Workspace");
    // The fake DOM's textContent does not aggregate children, so the anchors are read one by one: a badge or any other
    // suffix on any tab would change its exact label.
    assert.deepEqual(tabs.map((tab) => tab.textContent), ["Projects", "Workspace"], "exact tab labels, no badge on any tab");
  });
}

test("the Questions audit link sits beside Memory, goes to #questions-audit, and carries no badge", async (t) => {
  const pendingRequest = { id: "q", kind: "permission", status: "pending", createdAt, responseCapability: { type: "live", providerSessionId: "fixture-provider" } };
  const view = await mountShellList(t, "#projects", undefined, { pendingRequest });
  await settle();
  const links = view.content.querySelectorAll("a");
  const memory = links.findIndex((anchor) => anchor.textContent === "Memory — all projects");
  assert.ok(memory >= 0, "the Memory link is there");
  assert.equal(links[memory + 1].textContent, "Questions audit", "the audit link is the next link after Memory");
  assert.equal(links[memory + 1].href, "#questions-audit");
  assert.ok(!view.nav.querySelectorAll("a").some((anchor) => /^#questions/.test(anchor.href)), "and it is not in the navigation");
  assert.doesNotMatch(links[memory + 1].textContent, /\d|\(|…/, "the audit link carries no count");
});

test("the audit link opens the standalone audit; the retained #questions route still shows the preserved question data", async (t) => {
  const pendingRequest = { id: "q", kind: "user_input", status: "pending", createdAt, responseCapability: { type: "message" } };
  const getProjection = (projection) => Response.json({ projection: {
    ...projection, turnItems: [{ type: "user_input_request", requestId: "q", questions: [{ id: "answer", question: "Proceed?" }] }],
  } });
  const view = await mountShellList(t, "#projects", undefined, { pendingRequest, getProjection });
  await settle();
  const audit = view.content.querySelectorAll("a").find((anchor) => anchor.textContent === "Questions audit");
  assert.ok(audit);
  view.href.hash = audit.href; // following the link
  await view.refresh();
  await settle(); await settle();
  assert.equal(view.content.querySelector("h1")?.textContent, "Questions audit", "the standalone audit renders");
  assert.match(view.text(), /Proceed\?/, "the pending native question is listed");
  assert.equal(view.content.querySelectorAll("input").length, 0, "read-only");
  assert.deepEqual(view.nav.querySelectorAll("a").map((tab) => tab.href), ["#projects", "#workspace"], "the route does not bring the tab back");
  assert.deepEqual(view.nav.querySelectorAll("a").filter((tab) => tab["aria-current"] === "page").map((tab) => tab.href), ["#projects"], "Projects stays current");
  view.href.hash = "#questions";
  await view.refresh();
  await settle();
  assert.equal(view.content.querySelector("h1")?.textContent, "Questions", "the retained route still renders the answerable view");
  assert.ok(view.content.querySelectorAll("input").some((input) => input.placeholder === "Your answer"), "and can still be answered");
});

// --- Questions audit: standalone, read-only, cross-project (issue #107) ---
const auditProjection = (projection) => {
  const id = projection.thread.id;
  const pending = projection.runtimeRequests[0];
  const items = [{ type: "user_input_request", requestId: pending.id, questions: [{ id: "a", question: "Which format?" }] }];
  const requests = [pending];
  if (id === "worker") {
    requests.push({ id: "done", kind: "user_input", status: "resolved", createdAt: "2026-11-20T10:00:00.000Z", responseCapability: { type: "message" } },
      { id: "gone", kind: "user_input", status: "cancelled", createdAt: "2026-11-19T10:00:00.000Z", responseCapability: { type: "message" } });
    items.push({ type: "user_input_request", requestId: "done", questions: [{ id: "a", question: "Ship on Friday?" }], questionAnswer: { a: "Yes, ship it" } },
      { type: "user_input_request", requestId: "gone", questions: [{ id: "a", question: "Rename the repo?" }] });
  } else {
    requests.push({ id: "other-done", kind: "user_input", status: "resolved", createdAt: "2026-11-21T10:00:00.000Z", resolvedAt: "2026-11-21T11:00:00.000Z", responseCapability: { type: "message" } });
    // T3's own recorded shape: an envelope with the answers, the question text and (empty) attachments.
    items.push({ type: "user_input_request", requestId: "other-done", questions: [], questionAnswer: { requestId: "other-done", answers: { choice: "Proceed" }, attachmentsByQuestionId: {}, questionTextById: { choice: "Use SQLite?" } } });
  }
  return Response.json({ projection: { ...projection, runtimeRequests: requests, turnItems: items } });
};
const auditPending = { id: "q", kind: "user_input", status: "pending", createdAt: "2026-11-22T10:00:00.000Z", responseCapability: { type: "message" } };
async function mountAudit(t, route, extra = {}) {
  let view;
  t.after(() => { // an open embedded Projects panel keeps a shell socket; close it before the fixture's teardown check
    document.activeElement = null;
    if (view && !view.elements.get("#desk-projects").hidden) view.elements.get("#projects-toggle").onclick();
  });
  view = await mountShellList(t, route, undefined, { strip: true, pendingRequest: auditPending, secondWorker: true, secondProject: "other",
    extraProjects: [{ id: "other", title: "Other project" }], getProjection: auditProjection, ...extra });
  return view;
}
const auditCards = (view) => view.content.querySelectorAll("article").filter((card) => card.dataset.auditStatus);

test("Questions audit: one click from the production strip layout opens a standalone cross-project view like Memory", async (t) => {
  const view = await mountAudit(t, "#projects");
  await settle();
  const panel = view.elements.get("#desk-projects");
  if (panel.hidden) view.elements.get("#projects-toggle").onclick();
  await settle();
  const audit = panel.querySelectorAll("a").find((anchor) => anchor.textContent === "Questions audit");
  assert.equal(audit.href, "#questions-audit");
  view.href.hash = audit.href; // the one click
  await view.refresh();
  await settle(); await settle();
  assert.equal(view.href.hash, "#questions-audit", "the hash is not rewritten to #projects");
  assert.equal(view.content.hidden, false, "the standalone content area is shown, like Memory");
  // Like Memory, a panel the owner had open stays as they left it; the audit is the content area, not the panel.
  assert.equal(view.content.querySelector("h1")?.textContent, "Questions audit");
  const cards = auditCards(view);
  assert.equal(cards.length, 5, "pending, answered and closed questions across both projects, without selecting a project");
  const text = view.text(view.content);
  for (const expected of ["Fixture project", "Other project", "Which format?", "Ship on Friday?", "Rename the repo?", "Use SQLite?", "a: Yes, ship it", "choice: Proceed"]) assert.ok(text.includes(expected), expected + " in " + text);
  assert.deepEqual(cards.map((card) => card.dataset.auditStatus).sort(), ["answered", "answered", "closed", "pending", "pending"]);
  assert.equal((text.match(/Asked /g) || []).length, 5, "each row says when it was asked");
  assert.match(text, /Answered \S/, "and an answered row says when T3 recorded the answer");
});

test("Questions audit is read-only: no inputs, no submit, no response or dispatch is sent", async (t) => {
  const view = await mountAudit(t, "#questions-audit");
  await settle(); await settle();
  assert.equal(auditCards(view).length, 5);
  assert.equal(view.content.querySelectorAll("input").length + view.content.querySelectorAll("textarea").length + view.content.querySelectorAll("select").length, 0, "no fields");
  const buttons = view.content.querySelectorAll("button").map((button) => button.textContent);
  assert.deepEqual(buttons, ["Reload audit"], "the only control reloads the read");
  const frames = view.sockets.flatMap((socket) => socket.sent);
  assert.ok(!frames.some((frame) => /respond|dispatchCommand/.test(JSON.stringify(frame))), "nothing is dispatched");
});

test("Questions audit lists every recorded answer and shows a thread that cannot be read without hiding the rest", async (t) => {
  const view = await mountAudit(t, "#questions-audit", { getProjection: (projection) => {
    if (projection.thread.id === "worker2") throw new Error("projection offline");
    return auditProjection(projection);
  } });
  await settle(); await settle();
  const text = view.text(view.content);
  assert.equal(auditCards(view).length, 3, "the readable thread's questions are still listed");
  assert.match(text, /could not be read/);
  assert.match(text, /projection offline/);
  assert.match(text, /a: Yes, ship it/);
});

test("Questions audit leaves the #questions route and its data alone", async (t) => {
  const view = await mountAudit(t, "#questions-audit");
  await settle(); await settle();
  view.href.hash = "#questions/project";
  await view.refresh(); await settle();
  assert.equal(view.href.hash, "#projects/project", "the retained route still returns to the embedded Projects panel");
  assert.match(view.text(view.elements.get("#desk-projects")), /Which format\?/, "the pending question is still there to answer");
});

// Coverage: archived threads and replaced bindings are read; what is omitted is stated, not implied away.
const archivedAnswer = { requestId: "old-a", answers: { choice: "Yes" }, attachmentsByQuestionId: {}, questionTextById: { choice: "Archive it?" } };
function historyProjection(id) {
  const thread = (projectId, title, archivedAt) => ({ id, projectId, title, ...(archivedAt ? { archivedAt } : {}) });
  if (id === "archived-vp") {
    return Response.json({ projection: { thread: thread("project", "Old VP", "2026-11-15T00:00:00.000Z"),
      runtimeRequests: [{ id: "old-a", kind: "user_input", status: "resolved", createdAt: "2026-11-10T09:00:00.000Z", resolvedAt: "2026-11-10T09:30:00.000Z" }],
      turnItems: [{ type: "user_input_request", requestId: "old-a", questions: [], questionAnswer: archivedAnswer }] } });
  }
  if (id === "replaced-coord") {
    return Response.json({ projection: { thread: thread("other", "Old coordinator"),
      runtimeRequests: [{ id: "rc", kind: "user_input", status: "resolved", createdAt: "2026-11-12T09:00:00.000Z", resolvedAt: "2026-11-12T09:10:00.000Z", answers: { a: "Hold" } }],
      turnItems: [{ type: "user_input_request", requestId: "rc", questions: [{ id: "a", question: "Hold the release?" }] }] } });
  }
  if (id === "unreadable") return new Response("nope", { status: 500 });
  return null;
}
const mountHistory = (t, extra = {}) => mountAudit(t, "#questions-audit", {
  archivedThreads: [
    { id: "archived-vp", projectId: "project", title: "Old VP", archivedAt: "2026-11-15T00:00:00.000Z" },
    { id: "unreadable", projectId: "project", title: "Broken archived", archivedAt: "2026-11-14T00:00:00.000Z" },
  ],
  extraThreads: [{ id: "replaced-coord", projectId: "other", title: "Old coordinator" }],
  roleHistory: [
    { project: "project", role: "VP", thread: "archived-vp", since: "2026-11-01", until: "2026-11-14" },
    { project: "other", role: "Coordinator", thread: "replaced-coord", since: "2026-11-01", until: "2026-11-13" },
    { project: "project", role: "Coordinator", thread: "unreadable", since: "2026-11-01", until: "2026-11-12" },
    { project: "project", role: "VP", thread: "deleted-thread", since: "2026-11-01", until: "2026-11-11" },
    { project: "project", role: "Writer", thread: "writer-thread", since: "2026-11-01", until: "2026-11-11" },
  ],
  projectionFor: historyProjection, ...extra,
});

test("Questions audit includes archived threads and replaced bindings, and says exactly what it covers and omits", async (t) => {
  const view = await mountHistory(t);
  await settle(); await settle();
  const text = view.text(view.content);
  assert.match(text, /Old VP \(archived thread\)/, "an archived thread's question is listed and labelled");
  assert.match(text, /Archive it\?/, "its question text comes from the recorded envelope");
  assert.match(text, /choice: Yes/);
  assert.match(text, /Old coordinator/, "a replaced binding's non-archived thread is listed");
  assert.match(text, /Hold the release\?/);
  assert.match(text, /a: Hold/, "answers recorded on the request itself are shown");
  // The coverage note names what is and is not included.
  assert.match(text, /Read: threads bound to VP or Coordinator now, threads from the 4 replaced bindings the desk remembers \(newest 500\), threads with a pending request, and then the 300 most recently active other threads, archived ones included\./);
  assert.match(text, /Not read: older threads beyond that limit, bound or past-bound threads T3 no longer lists \(1 thread not found\), owner-decision GitHub issues and coordinator reports\./);
  assert.match(text, /not a complete record of every question ever asked/);
  assert.ok(!/writer-thread/.test(text), "a Writer binding is not an owner-facing role and is not read");
});

test("Questions audit counts only threads that were actually read and says how many failed or were not found", async (t) => {
  const view = await mountHistory(t);
  await settle(); await settle();
  const text = view.text(view.content);
  // worker + worker2 (pending), archived-vp, replaced-coord and unreadable are read attempts (3 of them from replaced
  // bindings, 2 archived); deleted-thread is not found; the unreadable one fails.
  assert.match(text, /from 4 of 5 threads read \(2 archived, 0 ordinary threads beyond the bound and pending ones\)/, text);
  assert.match(text, /1 thread could not be read/);
  assert.match(text, /1 not found in T3/);
  assert.match(text, /Broken archived/, "the unreadable thread is named");
});

// Ordinary threads: a question answered in a Worker/Reviewer/Writer thread stays in the audit.
const workerAnswered = { requestId: "wq", answers: { choice: "Option B" }, attachmentsByQuestionId: {}, questionTextById: { choice: "Which option?" } };
const ordinaryProjection = (id) => {
  if (id !== "ordinary-worker" && !id.startsWith("busy-")) return null;
  const common = { id, projectId: "project", title: id };
  if (id === "ordinary-worker") {
    return Response.json({ projection: { thread: common, runtimeRequests: [{ id: "wq", kind: "user_input", status: "resolved", createdAt: "2026-11-18T09:00:00.000Z", resolvedAt: "2026-11-18T09:20:00.000Z" }],
      turnItems: [{ type: "user_input_request", requestId: "wq", questions: [], questionAnswer: workerAnswered }] } });
  }
  return Response.json({ projection: { thread: common, runtimeRequests: [], turnItems: [] } });
};

test("Questions audit keeps a question answered in an ordinary Worker thread that is neither bound nor pending", async (t) => {
  const view = await mountAudit(t, "#questions-audit", {
    extraThreads: [{ id: "ordinary-worker", projectId: "project", title: "Ordinary worker", updatedAt: "2026-11-18T10:00:00.000Z" }],
    projectionFor: ordinaryProjection,
  });
  await settle(); await settle();
  const text = view.text(view.content);
  assert.match(text, /Ordinary worker/, "the ordinary thread is read although it is not VP or Coordinator and has nothing pending");
  assert.match(text, /Which option\?/);
  assert.match(text, /choice: Option B/, "its recorded answer stays visible after the owner answered it");
  assert.match(text, /1 ordinary threads? beyond the bound and pending ones/);
});

test("Questions audit reads at most the newest 300 ordinary threads, counts the rest as not read, and never reads more than six at once", async (t) => {
  const many = Array.from({ length: 330 }, (_, i) => ({ id: "busy-" + String(i).padStart(3, "0"), projectId: "project", title: "busy " + i, updatedAt: "2026-11-" + String(1 + Math.floor(i / 20)).padStart(2, "0") + "T00:00:" + String(i % 60).padStart(2, "0") + ".000Z" }));
  // Distinct threads in flight: the fixture's RPC layer can deliver a request twice, which is not the audit's concurrency.
  const inFlightIds = new Map();
  let peak = 0;
  const readIds = new Set();
  const held = [];
  // The mount waits for the first render, which waits for the reads, so the reads are released while it is pending.
  let mounted = false;
  const mounting = mountAudit(t, "#questions-audit", { extraThreads: many, projectionFor: (id) => {
    const response = ordinaryProjection(id);
    if (!response) return null;
    readIds.add(id);
    inFlightIds.set(id, (inFlightIds.get(id) ?? 0) + 1); peak = Math.max(peak, inFlightIds.size);
    return new Promise((resolve) => held.push(() => { const n = inFlightIds.get(id) - 1; if (n) inFlightIds.set(id, n); else inFlightIds.delete(id); resolve(response); }));
  } }).then((view) => { mounted = true; return view; });
  for (let i = 0; i < 20000 && !mounted; i++) {
    await settle();
    for (const release of held.splice(0, 1)) release(); // one read finishes at a time, so the pool refills continuously
  }
  const view = await mounting;
  await settle();
  const text = view.text(view.content);
  assert.match(text, /30 older threads not read \(limit\)/, "330 ordinary threads: 300 read, 30 counted as not read");
  assert.ok(peak <= 6, "at most six distinct threads were being read at once (peak " + peak + ")");
  assert.equal(readIds.size, 300, "exactly the 300 newest ordinary threads were read");
  assert.ok(readIds.has("busy-329") && !readIds.has("busy-029"), "newest first: the 30 oldest are the ones left out");
});

test("Questions audit: overlapping reloads never leave more than six raw projection calls open, because a new run aborts the old one", async (t) => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: "busy-" + String(i).padStart(3, "0"), projectId: "project", title: "busy " + i, updatedAt: "2026-11-" + String(1 + (i % 28)).padStart(2, "0") + "T00:00:00.000Z" }));
  const held = [];
  let view, peakRaw = 0;
  // Raw calls: every audit socket that is open and has sent a projection request, duplicates and aborted runs included.
  const rawOpen = () => view ? view.sockets.filter((s) => !s.closed && s.sent.some((r) => r.tag === "orchestration.getThreadProjection" && r.payload.threadId.startsWith("busy-"))).length : 0;
  let mounted = false;
  const mounting = mountAudit(t, "#questions-audit", { extraThreads: many, projectionFor: (id) => {
    const response = ordinaryProjection(id);
    if (!response) return null;
    peakRaw = Math.max(peakRaw, rawOpen());
    return new Promise((resolve) => held.push(() => resolve(response)));
  } }).then((v) => { view = v; mounted = true; return v; });
  for (let i = 0; i < 20000 && !mounted; i++) { await settle(); for (const release of held.splice(0, 1)) release(); }
  await mounting;
  peakRaw = 0;
  // Three overlapping runs in a row, each started while the previous one still has reads in flight.
  const runs = [];
  for (let n = 0; n < 3; n++) {
    runs.push(view.refresh());
    for (let i = 0; i < 40 && rawOpen() < 6; i++) await settle(); // wait until this run has its six in flight
    peakRaw = Math.max(peakRaw, rawOpen());
  }
  for (let i = 0; i < 20000; i++) { // let the last run finish
    await settle();
    peakRaw = Math.max(peakRaw, rawOpen());
    for (const release of held.splice(0, 1)) release();
    if (!view.content.querySelectorAll("button").length) continue;
    if (/\d+ questions? from/.test(view.text(view.content))) break;
  }
  await Promise.allSettled(runs);
  assert.ok(peakRaw >= 1, "reads were in flight");
  assert.ok(peakRaw <= 6, "raw open projection sockets stayed within the pool size across superseded runs (peak " + peakRaw + ")");
  assert.equal(view.sockets.filter((s) => !s.closed && s.sent.some((r) => r.tag === "orchestration.getThreadProjection")).length <= 6, true);
});

test("Questions audit reads an old archived thread that still holds a pending request, even past the ordinary-thread cap", async (t) => {
  const many = Array.from({ length: 310 }, (_, i) => ({ id: "busy-" + String(i).padStart(3, "0"), projectId: "project", title: "busy " + i, updatedAt: "2026-11-20T00:00:00." + String(i).padStart(3, "0") + "Z" }));
  const projectionFor = (id) => {
    if (id === "old-pending") return Response.json({ projection: { thread: { id, projectId: "project", title: "Old archived", archivedAt: "2026-01-02T00:00:00.000Z" },
      runtimeRequests: [{ id: "op", kind: "user_input", status: "pending", createdAt: "2026-01-01T00:00:00.000Z", responseCapability: { type: "message" } }],
      turnItems: [{ type: "user_input_request", requestId: "op", questions: [{ id: "a", question: "Still waiting?" }] }] } });
    return ordinaryProjection(id);
  };
  const view = await mountAudit(t, "#questions-audit", {
    extraThreads: many,
    archivedThreads: [{ id: "old-pending", projectId: "project", title: "Old archived", archivedAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", pendingRuntimeRequest: { id: "op", kind: "user_input", status: "pending", createdAt: "2026-01-01T00:00:00.000Z" } }],
    projectionFor,
  });
  await settle(); await settle();
  const text = view.text(view.content);
  assert.match(text, /Still waiting\?/, "the old archived thread with a pending request was read as a priority thread");
  assert.match(text, /Old archived \(archived thread\)/);
});

// --- Decisions view (issue #76): read-only, opted-in projects' committed records ---
const sha = "abcdef0123456789abcdef0123456789abcdef01";
const decisionRecord = (over = {}) => ({ file: "2026-11-24-example.md", date: "2026-11-24", title: "Example decision", state: "active",
  raw: "# Example decision\n\n- Project: demo\n- Decided by: owner, 2026-11-24\n- Answer (verbatim): \"Yes, do it\"\n", ...over });
const decisionsResponse = (projects, extra = {}) => Response.json({ environmentId: "fixture", optInError: null, projects, unknownOptIns: [], ...extra });
const optedProject = { id: "project", title: "Fixture project", optedIn: true, status: "ok", commit: sha, records: [
  decisionRecord(), decisionRecord({ file: "2026-11-20-old.md", date: "2026-11-20", title: "Old decision", state: "superseded", raw: "# Old decision\n- Answer (verbatim): \"No\"\n" }),
  decisionRecord({ file: "2026-11-19-loose.md", date: "2026-11-19", title: "loose", state: "unspecified", raw: "Free text with no shape." })], skipped: 2, truncated: false };

test("Decisions: a link beside Memory opens a standalone read-only view of the opted-in projects' committed records", async (t) => {
  const calls = [];
  let view;
  t.after(() => { document.activeElement = null; if (view && !view.elements.get("#desk-projects").hidden) view.elements.get("#projects-toggle").onclick(); }); // an open panel holds a shell socket
  view = await mountShellList(t, "#projects", undefined, { strip: true, getDecisions: (options) => { calls.push(options?.method ?? "GET"); return decisionsResponse([optedProject, { id: "other", title: "Other project", optedIn: false }]); } });
  await settle();
  const panel = view.elements.get("#desk-projects");
  if (panel.hidden) view.elements.get("#projects-toggle").onclick();
  await settle();
  const links = panel.querySelectorAll("a");
  const memory = links.findIndex((anchor) => anchor.textContent === "Memory — all projects");
  assert.deepEqual(links.slice(memory, memory + 3).map((a) => a.textContent), ["Memory — all projects", "Questions audit", "Decisions"]);
  const link = links[memory + 2];
  assert.equal(link.href, "#decisions");
  view.href.hash = link.href;
  await view.refresh(); await settle(); await settle();
  assert.equal(view.href.hash, "#decisions", "the hash is not rewritten to #projects");
  assert.equal(view.content.hidden, false, "the standalone content area is shown, like Memory");
  assert.equal(view.content.querySelector("h1")?.textContent, "Decisions");
  const text = view.text(view.content);
  assert.match(text, /1 of 2 projects opted in/);
  assert.match(text, new RegExp("3 committed records · read at commit " + sha));
  assert.doesNotMatch(text, /branch|detached/i, "no branch name or state is shown anywhere");
  assert.match(text, /2 files skipped/);
  for (const expected of ["Example decision", "Old decision", "2026-11-24 · active · 2026-11-24-example.md", "2026-11-20 · superseded", "- Answer (verbatim): \"Yes, do it\"", "Free text with no shape."]) assert.ok(text.includes(expected), expected);
  assert.match(text, /Other project[\s\S]*Not opted in\. Its decision records, if any, are not read\./);
  assert.deepEqual(view.content.querySelectorAll("article").map((a) => a.dataset.decisionState), ["active", "superseded", "unspecified"]);
  assert.equal(view.content.querySelectorAll("input").length + view.content.querySelectorAll("textarea").length + view.content.querySelectorAll("select").length, 0, "no fields");
  assert.deepEqual(view.content.querySelectorAll("button").map((b) => b.textContent), ["Reload decisions"], "the only control reloads the read");
  assert.deepEqual(view.nav.querySelectorAll("a").map((a) => a.href), ["#projects", "#workspace"], "no navigation tab was added");
  assert.deepEqual(view.nav.querySelectorAll("a").filter((a) => a["aria-current"] === "page").map((a) => a.href), ["#projects"]);
  assert.ok(calls.length >= 1 && calls.every((method) => method === "GET"), "only GET reads: " + calls.join(","));
});

test("Decisions: the page shows the commit sha each project was read at and never a branch", async (t) => {
  const mk = (id, commit) => ({ ...optedProject, id, title: "P " + id, commit, records: [], skipped: 0 });
  const other = "0123456789abcdef0123456789abcdef01234567";
  const view = await mountShellList(t, "#decisions", undefined, { getDecisions: () => decisionsResponse([mk("a", sha), mk("b", other)]) });
  await settle(); await settle();
  const text = view.text(view.content);
  assert.ok(text.includes("read at commit " + sha) && text.includes("read at commit " + other), "each project's own sha, in full");
  assert.doesNotMatch(text, /branch|detached|unknown/i);
});

test("Decisions: each record is its exact raw text in a pre-wrapped element, with tabs, blank lines, indentation and markup characters intact", async (t) => {
  const raw = "# Decision\n- Answer (verbatim): First paragraph.\n\n  \tIndented <literal> & text.\n    A line with spaces.\n  Last paragraph.\n- Scope: synthetic\n";
  const view = await mountShellList(t, "#decisions", undefined, { getDecisions: () => decisionsResponse([{ ...optedProject, records: [decisionRecord({ raw })] }]) });
  await settle(); await settle();
  const pres = view.content.querySelectorAll("pre");
  assert.equal(pres.length, 1, "one raw block per record");
  assert.equal(pres[0].textContent, raw, "exactly the record's text: textContent, so markup characters are text, not HTML");
  assert.match(pres[0].className, /\bdecision-raw\b/, "styled pre-wrap, in the original order");
  assert.equal(view.content.querySelectorAll("p").filter((p) => /decision-field/.test(p.className)).length, 0, "no parsed answer fields");
});

test("Decisions: every non-ok status, an unusable opt-in file and unknown opt-ins are stated, never shown as empty success", async (t) => {
  const mk = (status) => ({ id: status, title: "P " + status, optedIn: true, status });
  const view = await mountShellList(t, "#decisions", undefined, { getDecisions: () => decisionsResponse(
    ["no-decisions", "no-commits", "not-a-repository", "unreadable"].map(mk), { optInError: "The opt-in file is not valid JSON.", unknownOptIns: ["ghost-project"] }) });
  await settle(); await settle();
  const text = view.text(view.content);
  assert.match(text, /the opt-in file could not be used, so no project is opted in: The opt-in file is not valid JSON\./);
  assert.match(text, /no committed docs\/decisions folder/);
  assert.match(text, /no commits yet/);
  assert.match(text, /not the top of a git repository/);
  assert.match(text, /could not be read/);
  assert.match(text, /Opted in but not found among this environment's projects: ghost-project/);
  assert.equal(view.content.querySelectorAll("article").length, 0);
});

test("Decisions: no opted-in project says so and shows only names; the route works without the strip layout", async (t) => {
  const view = await mountShellList(t, "#decisions", undefined, { getDecisions: () => decisionsResponse([{ id: "project", title: "Fixture project", optedIn: false }]) });
  await settle(); await settle();
  const text = view.text(view.content);
  assert.match(text, /0 of 1 projects opted in/);
  assert.match(text, /Not opted in\./);
  assert.equal(view.content.querySelectorAll("article").length, 0);
});


test("Gemini orders quota, credits, key state and unheaded CLI usage while keeping independent failures", async t => {
  const checkedAt = "2026-11-26T00:00:00Z";
  const reset = "2026-11-30T00:00:00.000Z";
  const cliUsage = { requests: 1, total: 18, input: 12, output: 6, cached: 0, thoughts: 0 };
  const geminiStatus = { key: { state: "working", serviceTier: "standard" },
    cli: { state: "recorded", day: cliUsage, week: cliUsage, all: cliUsage,
      models: [{ model: "gemini-test", ...cliUsage }] } };
  let reads = 0;
  const view = await mountShellList(t, "#inbox", undefined, {
    strip: true,
    providers: [{ instanceId: "antigravity", driver: "antigravity", enabled: true,
      auth: { status: "authenticated", type: "oauth-personal" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } } }],
    getGeminiStatus: () => Response.json({ environmentId: "fixture", usage: geminiStatus }),
    getAntigravityQuota: () => {
      reads++;
      if (reads === 1) return Response.json({ environmentId: "fixture", usage: { state: "checking" } });
      if (reads === 5) return Response.json({ error: "Request failed." }, { status: 503 });
      return Response.json({ environmentId: "fixture", usage: { state: "checked",
        quota: reads === 6 ? { state: "unavailable" } : { state: "reported", checkedAt, windows: [
          { window: "5h", remainingFraction: 1, resetsAt: null },
          { window: "weekly", remainingFraction: 0.75, resetsAt: reset },
        ] },
        refreshing: reads === 3,
        aiCredits: reads === 4 ? { state: "unavailable" }
          : { state: "reported", balance: 0, checkedAt: "2026-11-26T00:00:15Z" },
      } });
    },
  });
  const toggle = view.elements.get("#providers-toggle");
  assert.equal(reads, 0);
  toggle.onclick();
  try {
    await view.tick(0);
    const panel = view.elements.get("#desk-providers");
    assert.match(view.text(panel), /Checking Antigravity quota…/);
    assert.doesNotMatch(view.text(panel), /Antigravity CLI Gemini quota unavailable|T3 Antigravity reports no Gemini quota/);
    await view.tick(2_999);
    assert.equal(reads, 1);
    await view.tick(1);
    const card = [...panel.children[0].querySelectorAll("article")].at(-1);
    const lines = [...card.children].map(node => node.textContent);
    assert.deepEqual(lines.slice(0, 5), [
      "Gemini",
      "Gemini weekly: 25% used · 75% left · resets " + new Date(reset).toLocaleString(),
      "Gemini five-hour: 0% used · 100% left · reset time unavailable",
      "Antigravity AI credits: 0",
      "API key: working · standard tier",
    ]);
    assert.match(lines[5], /^Gemini CLI · Last 24 hours: 18 tokens · 1 requests/);
    assert.match(lines[6], /^Gemini CLI · Last 7 days: 18 tokens · 1 requests/);
    assert.match(lines[7], /^gemini-test: 18 tokens · 1 requests/);
    assert.deepEqual(lines.slice(8), ["Open Google AI Studio",
      "Antigravity checked " + new Date(checkedAt).toLocaleString()]);
    for (const removed of [
      "Usage recorded by the Gemini CLI on this host",
      "Prepaid balance: Google shows it only in AI Studio (Dashboard, Billing); it offers no API for it.",
      "Antigravity CLI · signed-in Google account",
    ]) assert.ok(!lines.includes(removed), "unexpected row " + removed);
    assert.doesNotMatch(view.text(panel), /Quota read|Antigravity AI credits: 0 · read|T3 Antigravity reports no Gemini quota/);
    await view.tick(60_000);
    assert.match(view.text(panel), /Checking Antigravity quota…/);
    assert.match(view.text(panel), /Antigravity AI credits: 0/);
    await view.tick(3_000);
    assert.match(view.text(panel), /Antigravity AI credit balance unavailable/);
    assert.doesNotMatch(view.text(panel), /Antigravity AI credits: 0/);
    assert.match(view.text(panel), /Gemini weekly: 25% used · 75% left/);
    assert.match(view.text(panel), /API key: working · standard tier/);
    await view.tick(60_000);
    assert.match(view.text(panel), /Antigravity CLI Gemini quota unavailable/);
    assert.match(view.text(panel), /Antigravity AI credit balance unavailable/);
    assert.doesNotMatch(view.text(panel), /Checking Antigravity quota|Antigravity CLI · signed-in Google account|Gemini weekly: 25% used/);
    await view.tick(60_000);
    assert.match(view.text(panel), /Antigravity CLI Gemini quota unavailable/);
    assert.match(view.text(panel), /Antigravity AI credits: 0/);
    assert.match(view.text(panel), /API key: working · standard tier/);
    assert.doesNotMatch(view.text(panel), /Gemini weekly: 25% used|Antigravity AI credit balance unavailable/);
  } finally {
    toggle.onclick();
  }
  await view.tick(60_000);
  assert.equal(reads, 6);
});
