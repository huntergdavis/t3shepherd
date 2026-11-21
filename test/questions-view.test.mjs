import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { setImmediate as settle } from "node:timers/promises";
import { DESK_FETCH_ABORT_MS, NATIVE_QUESTIONS_DEADLINE_MS, readDesk } from "../public/t3.js";
import t3Answer from "./fixtures/t3-runtime-answer.json" with { type: "json" };

class Element {
  children = [];
  dataset = {};
  hidden = false;
  disabled = false;
  value = "";
  defaultValue = "";

  constructor(tag, text = "") {
    this.tag = tag;
    this.textContent = text;
    this.listeners = new Map();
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

  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name] ?? null; }
  addEventListener(event, handler) { this.listeners.set(event, handler); }

  matches(selector) {
    return selector.split(", ").some((kind) =>
      kind === "button:disabled" ? this.tag === "button" && this.disabled :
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
async function mountQuestions(t, hash = "#questions/project") {
  const content = new Element("section");
  const workspace = new Element("section");
  const notice = new Element("p");
  const elements = new Map([
    ["#content", content], ["#workspace", workspace],
    ["nav", new Element("nav")], ["#notice", notice],
  ]);
  const events = new Map();
  const href = {
    origin: "http://desk.test",
    href: "http://desk.test/desk/" + hash,
    hash,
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
  return { content, workspace, notice, nav: elements.get("nav"), refresh: events.get("hashchange"), text, href, events };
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
  {
    failedDetail, listErrors = [], listFailure, getDetail = (issue) => issue,
    threads = [], getProjection, handleRpc, handleAnswerApi,
  } = {},
) {
  const httpReads = [];
  t.mock.method(globalThis, "fetch", async (route, options) => {
    httpReads.push(route);
    if (route === "/desk/api/bootstrap") return Response.json({
      paired: true,
      env: { orchestrationProtocolVersion: 2, capabilities: { issues: true } },
      desk: { roles: [{ project: "project", role: "Coordinator", thread: "bound" }] },
      shell: { projects: [{ id: "project", title: "Project" }], threads },
    });
    if (getProjection && route === "/api/orchestration/threads/" + threads[0]?.id) {
      const projection = await getProjection();
      return projection instanceof Response ? projection : Response.json({ projection });
    }
    if (handleAnswerApi && route.startsWith("/desk/api/decision/"))
      return handleAnswerApi(route, JSON.parse(options.body));
    if (route === "/api/auth/websocket-ticket/rpc")
      return Response.json({ ticket: "fixture" });
    assert.equal(route, "/desk/api/decision/read");
    return Response.json({ answer: null });
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let view;
  mountShellFixture(t, {
    getView: () => view,
    extra: () => [httpReads.length],
    delivery: "sync",
    reply: async ({ id, tag, payload }) => {
      let exit;
      if (tag === "issues.list") {
        if (!payload.projectId) return { _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { entries: [], errors: [], trackers: [], nextCursors: {} } } };
        assert.equal(payload.projectId, "project");
        exit = listFailure?.() ?? { _tag: "Success", value: {
          entries: issues,
          trackers: [{ tracker: "github", configured: true }],
          errors: listErrors,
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
      return { _tag: "Exit", requestId: id, exit };
    },
  });
  view = await mountQuestions(t);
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

async function mountNativeAnswer(t, responseCapability, answerReply) {
  const { requestId, threadId } = t3Answer.request.payload;
  const request = {
    id: requestId, kind: "user_input", status: "pending", createdAt, responseCapability,
  };
  const thread = { id: threadId, projectId: "project", title: "Worker", pendingRuntimeRequest: request };
  const commands = [];
  const view = await mountDecisionIssues(t, [], {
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

async function mountDecisionAnswer(t, { failRelease, failComment, answerMismatch } = {}) {
  const issue = { ...decisionIssue(1, "Decision answer"), viewer: "owner" };
  const writes = [];
  const claims = [];
  const view = await mountDecisionIssues(t, [issue], {
    handleAnswerApi(route, payload) {
      if (route.endsWith("/read")) {
        return Response.json({ answer: answerMismatch && claims.length ? "Saved answer" : null });
      }
      if (route.endsWith("/claim")) {
        claims.push(payload.answer);
        if (answerMismatch && claims.length === 1) {
          issue.comments.push({
            author: { login: issue.viewer },
            body: "<!-- t3shepard-owner-answer -->\nSaved answer",
          });
          return Response.json(
            { error: "An answer has already been recorded. Refresh Questions to see it." },
            { status: 409 },
          );
        }
        return Response.json({ lease: "fixture-lease" });
      }
      assert.equal(route, "/desk/api/decision/release");
      if (failRelease) throw new Error("Release connection lost");
      return Response.json({ released: true });
    },
    handleRpc(tag) {
      writes.push(tag);
      if (failComment && tag === "issues.comment")
        return { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "Comment rejected" } }] };
      return { _tag: "Success", value: { sequence: 42 } };
    },
  });
  await findControl(view.content, "Review decision").onclick();
  const textarea = [...view.content.descendants()].find((node) => node.tag === "textarea");
  textarea.value = "Current answer";
  return { ...view, claims, writes, textarea };
}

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
  if (request.tag !== "pullRequests.list") return null;
  return {
    _tag: "Exit",
    requestId: request.id,
    exit: { _tag: "Success", value: { entries: [], errors: [] } },
  };
}

// One teardown guard for every shell-bearing mount (mountShellList, mountInbox):
// navigate away, then prove that no socket outlives the test and that no RPC starts
// after a fake timer tick. #45 fixed one mount and the class came back through
// another, so the guard is written once and used by all of them.
function guardRpcTeardown(t, { getView, sockets, activity, restore, away = null, oneWay = /^(orchestration\.subscribe|$)/ }) {
  t.after(async () => {
    try {
    const view = getView();
    if (!view) return;
    if (away) {
      // Only mounts whose route teardown is known to be clean drive the app here.
      view.href.hash = away;
      await view.refresh();
    }
    await settle();
    // The leak this guard exists for, asserted directly: a request/reply call the
    // fixture never answered would keep the real socket (and the page) waiting forever.
    const missed = [
      ...new Set(
        sockets.flatMap((socket) =>
          socket.sent
            .map((request) => request.tag)
            .filter((tag) => typeof tag === "string" && tag !== "" && !oneWay.test(tag) && !socket.answered.has(tag)),
        ),
      ),
    ];
    assert.deepEqual(missed, [], `every fixture call was answered (never answered: ${missed.join(", ")})`);
    const stopped = activity();
    assert.equal(sockets.filter((socket) => !socket.closed).length, 0, "app closes fixture sockets on teardown");
    // The fake socket stays installed here: it is restored only after the tick, so a
    // late app timer cannot fall through to the real WebSocket and dial out.
    t.mock.timers.tick(30000);
    await settle();
    assert.deepEqual(activity(), stopped, "Shell and project RPC activity must stop before DOM teardown");
    } finally {
      for (const socket of sockets) if (!socket.closed) socket.close();
      restore();
    }
  });
}

test("fixture teardown restores WebSocket after failed setup or cleanup assertion", async () => {
  for (const hasView of [false, true]) {
    let hook, restored = false;
    const socket = { closed: false, sent: [], close() { this.closed = true; } };
    const fakeTest = { after(fn) { hook = fn; }, mock: { timers: { tick() {} } } };
    guardRpcTeardown(fakeTest, {
      getView: () => hasView ? {} : null, sockets: [socket], activity: () => [],
      restore: () => { restored = true; },
    });
    if (hasView) await assert.rejects(hook(), /app closes fixture sockets/);
    else await hook();
    assert.equal(restored, true);
    assert.equal(socket.closed, true);
  }
});

// The one way to install a fake orchestrator socket. It answers pullRequests.list
// — the subscription a project render makes — records anything left unanswered, and
// registers the teardown guard in the same call, so a mount cannot obtain the socket
// fake without the guard and a forgotten reply fails in seconds naming the tag.
function mountShellFixture(
  t,
  {
    getView,
    extra = () => [],
    reply = pullRequestsExit,
    delivery = "microtask",
    away = "#play",
    // Never answered by design: subscriptions stream, and a blank tag is not a call.
    oneWay = /^(orchestration\.subscribe|$)/,
  } = {},
) {
  const sockets = [];
  let nextOpenGate;
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    sent = [];
    answered = new Set();
    constructor() {
      sockets.push(this);
      const gate = nextOpenGate;
      nextOpenGate = null;
      if (gate) gate.promise.then(() => this.onopen?.());
      else queueMicrotask(() => this.onopen?.());
    }
    send(message) {
      const request = JSON.parse(message);
      this.sent.push(request);
      const record = (exit) => {
        if (!exit) return;
        this.answered.add(request.tag);
        const payload = { data: JSON.stringify(exit) };
        if (delivery === "sync") this.onmessage?.(payload);
        else queueMicrotask(() => this.onmessage?.(payload));
      };
      const exit = reply(request, this);
      if (exit && typeof exit.then === "function") exit.then(record, () => {});
      else record(exit);
    }
    close() { this.closed = true; }
  };
  guardRpcTeardown(t, {
    getView,
    sockets,
    oneWay,
    away,
    restore: () => { globalThis.WebSocket = originalWebSocket; },
    activity: () => [sockets.length, ...sockets.map((socket) => socket.sent.length), ...extra()],
  });
  return { sockets, holdNextOpen() { nextOpenGate = Promise.withResolvers(); return nextOpenGate; } };
}

test("one fixture owns the fake socket and the teardown guard", () => {
  // The fail-safe for the leak class that recurred three times: a fifth mount cannot
  // hand-wire a socket fake or skip the guard without turning this red.
  const source = readFileSync(new URL("./questions-view.test.mjs", import.meta.url), "utf8");
  assert.equal(
    (source.match(/globalThis\.WebSocket = class/g) || []).length,
    1,
    "exactly one place installs a fake socket, and it is mountShellFixture",
  );
  assert.equal(
    (source.match(/^  guardRpcTeardown\(/gm) || []).length,
    1,
    "the teardown guard is registered in exactly one place, and it is mountShellFixture",
  );
  assert.equal(
    (source.match(/mountShellFixture\(t, \{/g) || []).length,
    4,
    "four mounts (shell list, inbox, lanes, decision issues) all go through the fixture",
  );
});

async function mountShellList(t, route, recall, { roles = [], unbound = false, getWork, getGlobalWork } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  let view;
  const { sockets } = mountShellFixture(t, {
    getView: () => view, extra: () => [reads], away: "#play",
    reply(request) {
      if (!getWork || !["issues.list", "pullRequests.list"].includes(request.tag)) return pullRequestsExit(request);
      const page = request.payload.projectId
        ? getWork(request.tag, request.payload.projectId, environmentId)
        : getGlobalWork?.(environmentId) ?? { entries: [], errors: [], trackers: [], nextCursors: {} };
      return Promise.resolve(page).then((value) => ({
        _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value },
      }));
    },
  });
  const project = {
    id: "project", title: "Fixture project", workspaceRoot: "/workspace/fixture-root",
    repositoryIdentity: { name: "fixture-repo" },
  };
  const thread = {
    id: "worker", projectId: project.id, title: "Fixture thread",
    updatedAt: createdAt, status: "idle",
  };
  let sequence = 1;
  let environmentId = "fixture";
  let paired = true;
  let heldGet = null;
  let archived = false;
  t.mock.method(globalThis, "fetch", async (path, options) => {
    reads++;
    if (path.startsWith("/desk/api/memory/") && recall) {
      const result = recall(path, JSON.parse(options.body));
      return result instanceof Response ? result : Response.json(result);
    }
    if (path === "/api/auth/websocket-ticket/rpc")
      return Response.json({ ticket: "fixture" });
    assert.equal(path, "/desk/api/bootstrap");
    const archivedAt = archived ? createdAt : null;
    const body = {
      paired,
      env: { environmentId, orchestrationProtocolVersion: 2, capabilities: { issues: Boolean(getWork) } },
      desk: { roles, host: { name: "fixture", load: 0, free: 1, total: 1 } },
      shell: {
        snapshotSequence: sequence,
        projects: [
          { ...project, archivedAt },
          ...(getWork ? [{ id: "other", title: "Other project" }] : []),
        ],
        threads: [{ ...thread, archivedAt, projectId: unbound ? "removed" : project.id }],
      },
    };
    if ((options?.method || "GET") === "GET" && heldGet) {
      const gate = heldGet; heldGet = null;
      await gate.promise;
    }
    return Response.json(body);
  });
  view = await mountQuestions(t, route);
  await view.refresh();
  await settle();
  return {
    ...view,
    sockets,
    reads() { return reads; },
    switchEnvironment(id) { environmentId = id; },
    unpair() { paired = false; },
    holdNextGet() { heldGet = Promise.withResolvers(); return heldGet; },
    advance(next, isArchived) { sequence = next; archived = isArchived; },
    emit(item) {
      const stream = sockets.findLast((socket) =>
        socket.sent.some((frame) => frame.tag === "orchestration.subscribeShell"));
      stream?.onmessage?.({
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
    name: "the external link follows the matching live thread without assigning iframe src",
    pathname: "/fixture/current", thread: "current", assignments: [],
  },
  {
    name: "workspace navigation assigns iframe src once and links to the requested thread",
    pathname: "/fixture/current", thread: "old", assignments: ["/fixture/old"],
  },
  {
    name: "the external link follows the trailing-slash resume without assigning iframe src",
    pathname: "/fixture/current/", thread: "current", assignments: [],
  },
]) {
  test(name, async (t) => {
    const view = await mountShellList(t, "#workspace/old");
    const frame = view.workspace.querySelector("iframe");
    assert.deepEqual(frame.srcAssignments, ["/fixture/old"]);
    frame.contentWindow.location.pathname = pathname;
    frame.listeners.get("load")();

    view.href.hash = "#workspace/" + thread;
    await view.refresh();

    assert.equal(view.workspace.querySelector("iframe"), frame);
    assert.deepEqual(frame.srcAssignments.slice(1), assignments);
    assert.equal(
      view.workspace.querySelector("#workspace-external")?.href,
      view.href.origin + pathname,
      "The external workspace link is stale.",
    );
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
  assert.equal(view.sockets[0].sent[0].tag, "orchestration.subscribeShell");
  assert.deepEqual(view.sockets[0].sent[1], { _tag: "Ack", requestId: "1" });

  view.sockets[0].onclose();
  view.advance(3, false);
  await view.tick(1000);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 3 } });
  await view.tick(500);
  assert.match(view.text(), /Fixture project.*1 threads/);

  view.href.hash = "#workspace";
  await view.refresh();
  const frame = view.workspace.querySelector("iframe");
  assert.ok(frame);
  assert.ok(!view.sockets.at(-1).closed, "Workspace keeps shell updates active");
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

test("explicit Inbox discard survives a superseding same-environment reconnect", async (t) => {
  const view = await mountShellList(t, "#inbox");
  const draft = view.content.querySelector("textarea");
  draft.value = "discard me";
  view.advance(2, false);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  const gate = view.holdNextGet();
  const pending = findControl(view.content, "Refresh and discard unsent edits").onclick();
  try {
    await settle();
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 2 } });
    await view.tick(500);
    gate.resolve();
    await pending;
    assert.notEqual(view.content.querySelector("textarea"), draft);
    assert.equal(view.content.querySelector("textarea").value, "");
  } finally { gate.resolve(); await pending; }
});

test("the stylesheet keeps hidden elements hidden despite component display rules", () => {
  const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(css, /(?:^|})\s*\[hidden\]\s*\{[^}]*\bdisplay:\s*none\s*!important\s*;/);
});

async function mountNativeTimeout(t, fetchProjection) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const approval = { id: "request", kind: "permission", status: "pending", createdAt };
  const thread = { id: "worker", projectId: "project", title: "Worker", pendingRuntimeRequest: approval };
  const started = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (route, options) => {
    if (route === "/desk/api/bootstrap") {
      return Response.json({
        paired: true,
        env: { orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles: [] },
        shell: { projects: [{ id: "project", title: "Project" }], threads: [thread] },
      });
    }
    assert.equal(route, "/api/orchestration/threads/worker");
    started.resolve();
    return fetchProjection(options.signal, { thread, runtimeRequests: [approval], turnItems: [] });
  });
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

test("retained Memory and Inbox routes keep the four tabs and mark Projects current", async (t) => {
  const view = await mountShellList(t, "#memory", (path) =>
    path.endsWith("/sessions") ? { sessions: [] } : {});
  assert.equal(view.content.querySelector("h1")?.textContent, "Memory");
  for (const route of ["#memory", "#inbox"]) {
    view.href.hash = route;
    await view.refresh();
    const tabs = view.nav.querySelectorAll("a");
    assert.deepEqual(tabs.map((tab) => tab.href), ["#questions", "#projects", "#workspace", "#play"]);
    assert.deepEqual(tabs.filter((tab) => tab["aria-current"] === "page").map((tab) => tab.href), ["#projects"]);
  }
});

for (const role of [null, "Coordinator", "vp"]) {
  test("global project links and VP row links with binding " + (role ?? "absent"), async (t) => {
    const roles = role ? [{ project: "project", thread: "worker", role }] : [];
    const view = await mountShellList(t, "#projects", undefined, { roles });
    const globalLinks = () => view.content.querySelectorAll("a").filter((anchor) =>
      ["All threads", "Memory — all projects"].includes(anchor.textContent));
    assert.deepEqual(globalLinks().map((anchor) => anchor.href), ["#memory", "#inbox"]);
    view.href.hash = "#projects/project";
    await view.refresh();
    assert.deepEqual(globalLinks().map((anchor) => anchor.href), role === "vp" ? ["#memory", "#inbox"] : []);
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

async function mountApproval(t, { respond } = {}) {
  const approval = { id: "request-1", kind: "permission", status: "pending", createdAt };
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
        env: { orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles: [] },
        shell: { projects: [{ id: "project", title: "Project" }], threads: [thread] },
      });
    if (route === "/api/orchestration/threads/worker")
      return Response.json({ projection: { thread, runtimeRequests: [approval], turnItems: [] } });
    if (route === "/desk/api/approval")
      return respond
        ? respond(calls.at(-1).body)
        : Response.json({ outcome: "accepted", auditId: 41, decision: calls.at(-1).body.decision, sequence: 12 });
    throw new Error("unexpected fetch: " + route);
  });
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

test("pressing Approve sends one per-request accept for that request only", async (t) => {
  const view = await mountApproval(t);
  await findControl(view.card, "Approve this request").onclick();
  const posts = approvalPosts(view);
  assert.equal(posts.length, 1, "exactly one decision is sent");
  assert.deepEqual(posts[0].body, {
    threadId: "worker",
    requestId: "request-1",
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
  assert.deepEqual(posts[0].body, {
    threadId: "worker",
    requestId: "request-1",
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
  const bounded = [];
  let reads = 0;
  let sequence = 1;
  let environmentId = "fixture", paired = true;
  let view;
  const projects = [{ id: "project", title: "Fixture project" }];
  const { sockets } = mountShellFixture(t, {
    getView: () => view,
    extra: () => [reads, bounded.length],
    away: "#play",
  });
  t.mock.method(globalThis, "fetch", async (route) => {
    reads++;
    if (route === "/api/auth/websocket-ticket/rpc")
      return Response.json({ ticket: "fixture" });
    if (route === "/desk/api/bootstrap")
      return Response.json({
        paired,
        env: { environmentId, orchestrationProtocolVersion: 2, capabilities: { issues: false } },
        desk: { roles, host: { name: "fixture", load: 0, free: 1, total: 1 } },
        shell: { snapshotSequence: sequence, projects, threads },
      });
    const match = /^\/api\/orchestration\/threads\/([^/]+)\/bounded$/.exec(route);
    if (match) {
      const id = decodeURIComponent(match[1]);
      bounded.push(id);
      return Response.json({ projection: await projection(id) });
    }
    throw new Error("unexpected fetch: " + route);
  });
  view = await mountQuestions(t, "#inbox");
  await view.refresh();
  await settle();
  return {
    ...view,
    bounded,
    sockets,
    switchEnvironment(id) { environmentId = id; },
    setPaired(value) { paired = value; },
    advance(next) { sequence = next; },
    emit(item) {
      const stream = sockets.findLast((socket) =>
        socket.sent.some((frame) => frame.tag === "orchestration.subscribeShell"));
      stream?.onmessage?.({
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

for (const unpair of [false, true]) {
  test(`Inbox discards previous environment drawer on ${unpair ? 'unpair' : 'environment switch'}`, async (t) => {
    const view = await mountInbox(t, [inboxThread("alpha", "Alpha", { minutes: 1, updatedMinutes: 1, text: "hi", itemCount: 1 })], {
      projection: () => ({ messages: [{ id: "m", role: "user", createdAt: new Date().toISOString(), text: "old private message" }] }),
    });
    await findControl(inboxRows(view)[0], "Messages (1)").onclick();
    await settle();
    assert.match(view.text(), /old private message/);
    if (unpair) { view.setPaired(false); await view.refresh(); view.setPaired(true); }
    else view.switchEnvironment("new-env");
    await view.refresh();
    assert.doesNotMatch(view.text(), /old private message/);
    assert.equal(inboxRows(view)[0].querySelector("section").hidden, true);
  });
}

test("a late drawer response cannot appear after an environment switch", async (t) => {
  const old = Promise.withResolvers();
  const view = await mountInbox(t, [inboxThread("alpha", "Alpha", { minutes: 1, updatedMinutes: 1, text: "hi", itemCount: 1 })], { projection: () => old.promise });
  const pending = findControl(inboxRows(view)[0], "Messages (1)").onclick();
  await settle();
  view.switchEnvironment("new-env");
  await view.refresh();
  old.resolve({ messages: [{ id: "old", role: "user", createdAt: new Date().toISOString(), text: "late old message" }] });
  await pending;
  await settle();
  assert.doesNotMatch(view.text(), /late old message/);
  assert.equal(inboxRows(view)[0].querySelector("section").hidden, true);
});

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
// ---- Lane identity (issue #9) ----

const laneIdentities = {
  "pilot-pi": { id: "pilot-pi", driver: "pi", displayName: "Pilot Pi" },
  "pilot-codex-recall": {
    id: "pilot-codex-recall",
    driver: "codex",
    displayName: "Codex with Sheep Recall",
  },
};

const laneThread = (over = {}) => ({
  id: "coordinator",
  projectId: "project",
  title: "Coordinator",
  status: "idle",
  updatedAt: "2026-11-19T09:00:00.000Z",
  providerInstanceId: "pilot-pi",
  modelSelection: {
    instanceId: "pilot-pi",
    model: "opencode-go/deepseek-v4.1-flash",
    options: [{ id: "thinking", value: "high" }, { id: "serviceTier", value: "default" }],
  },
  runtimeMode: "approval-required",
  itemCount: 3,
  latestVisibleMessage: { id: "m1", role: "user", text: "hello", updatedAt: "2026-11-19T09:00:00.000Z" },
  ...over,
});

async function mountLanes(t, { route = "#inbox", threads, identities = laneIdentities, reply = pullRequestsExit, roleReply } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetches = [];
  let sequence = 1;
  let environmentId = "fixture";
  let paired = true, ticketStatus = 200, bootstrapStatus = 200, postStatus = 200, projectionFailure = false, postUnpaired = false;
  let view;
  const projects = [{ id: "project", title: "Fixture project" }];
  const { sockets, holdNextOpen } = mountShellFixture(t, { getView: () => view, extra: () => [fetches.length], reply });
  const calls = [];
  let ticketGate;
  let nextBootstrapGate;
  t.mock.method(globalThis, "fetch", async (path, options = {}) => {
    fetches.push(path);
    calls.push({ path, method: options.method || "GET" });
    if (path === "/desk/api/role" && roleReply) return roleReply(options);
    if (path === "/api/auth/websocket-ticket/rpc") {
      const gate = ticketGate;
      ticketGate = null;
      if (gate) { gate.started.resolve(); await gate.release.promise; }
      return Response.json({ ticket: "fixture" }, { status: ticketStatus });
    }
    if (path.startsWith("/api/orchestration/threads/") && projectionFailure)
      return Response.json({ error: "unavailable" }, { status: 503 });
    assert.ok(path.startsWith("/desk/api/bootstrap"), "unexpected fetch: " + path);
    if (options.method === "POST" && postUnpaired) return Response.json({ paired: false });
    if (options.method === "POST") {
      const response = postStatus === 200 ? Response.json({ refreshed: true, env: { environmentId } }) : Response.json({ error: "old failure" }, { status: postStatus });
      if (nextBootstrapGate?.method === "POST") { const gate = nextBootstrapGate; nextBootstrapGate = null; gate.started.resolve(); await gate.release.promise; }
      return response;
    }
    const response = bootstrapStatus !== 200 ? Response.json({ error: "unavailable" }, { status: bootstrapStatus }) : Response.json({
      paired,
      env: { environmentId, orchestrationProtocolVersion: 2, capabilities: { issues: false } },
      desk: {
        roles: [{ project: "project", role: "Coordinator", thread: "coordinator" }],
        host: { name: "fixture", load: 0, free: 1, total: 1 },
        identities,
        identitiesCheckedAt: "2026-11-19T09:00:00.000Z",
        identitiesError: null,
      },
      shell: { snapshotSequence: sequence, projects, threads },
    });
    if (nextBootstrapGate?.method === "GET") { const gate = nextBootstrapGate; nextBootstrapGate = null; gate.started.resolve(); await gate.release.promise; }
    return response;
  });
  view = await mountQuestions(t, route);
  await view.refresh();
  await settle();
  return {
    ...view,
    fetches,
    calls,
    sockets,
    holdNextOpen,
    holdNextTicket() { ticketGate = { started: Promise.withResolvers(), release: Promise.withResolvers() }; return ticketGate; },
    holdNextBootstrap(method) { nextBootstrapGate = { method, started: Promise.withResolvers(), release: Promise.withResolvers() }; return nextBootstrapGate; },
    switchEnvironment(id) { environmentId = id; },
    unpair() { paired = false; },
    setTicketStatus(status) { ticketStatus = status; },
    setBootstrapStatus(status) { bootstrapStatus = status; },
    setPostStatus(status) { postStatus = status; },
    setPostUnpaired() { postUnpaired = true; },
    failProjection() { projectionFailure = true; },
    advance(next) { sequence = next; },
    emit(item) {
      const stream = sockets.findLast((socket) =>
        !socket.closed && socket.sent.some((frame) => frame.tag === "orchestration.subscribeShell"));
      stream?.onmessage?.({
        data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [item] }),
      });
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

const laneLines = (view) =>
  [...view.content.descendants()].filter(
    (node) =>
      node.tag === "p" &&
      /Pilot Pi|Codex with Sheep Recall/.test(view.text(node)),
  );

test("Projects shows role, agent, model, effort key and runtime mode for a lane", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  const line = laneLines(view)[0];
  assert.ok(line, "the lane line is rendered");
  assert.match(view.text(line), /Coordinator/);
  assert.match(view.text(line), /Pilot Pi \(pi\)/);
  assert.match(view.text(line), /opencode-go\/deepseek-v4\.1-flash/);
  assert.match(view.text(line), /thinking=high/);
  assert.match(view.text(line), /approval-required/);
  // Only the first pair is in the row body; the rest live in the raw title.
  assert.doesNotMatch(view.text(line), /serviceTier/);
  assert.equal(line.getAttribute("title"), "Options: thinking=high serviceTier=default");
  // The control is wired: pressing it re-projects through the gated POST, then
  // re-reads the bootstrap. Paused? No draft here, so the render is synchronous.
  view.calls.length = 0;
  await findControl(view.content, "Refresh agent names").onclick();
  await settle();
  assert.deepEqual(
    view.calls
      .filter((call) => call.path === "/desk/api/bootstrap")
      .map((call) => call.method),
    ["POST", "GET"],
    "the control asks the desk to re-project, then re-reads the filtered projection",
  );
});

test("a delayed agent-name refresh cannot restore a stale paired snapshot", async (t) => {
  const view = await mountShellList(t, "#projects/project");
  const gate = view.holdNextGet();
  const pending = findControl(view.content, "Refresh agent names").onclick();
  await settle();
  view.unpair();
  await view.refresh();
  assert.match(view.text(), /Connect to your desk/);
  gate.resolve();
  await pending;
  assert.match(view.text(), /Connect to your desk/);
  assert.doesNotMatch(view.text(), /Fixture project|Coordinator/);
});

for (const beforeRead of [true, false]) {
  test(`agent-name refresh preserves role edits made ${beforeRead ? "before" : "during"} the read`, async (t) => {
    const view = await mountShellList(t, "#projects/project");
    const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
    assert.ok(role);
    if (beforeRead) role.value = "Unsent role";
    const gate = view.holdNextGet();
    const pending = findControl(view.content, "Refresh agent names").onclick();
    await settle();
    if (!beforeRead) role.value = "Unsent role";
    gate.resolve();
    await pending;
    assert.ok(view.content.contains(role));
    assert.equal(role.value, "Unsent role");
    assert.match(view.text(view.notice), /paused/);
  });
}

test("Inbox shows the lane identity from the bootstrap payload with no extra read", async (t) => {
  const view = await mountLanes(t, { threads: [laneThread()] });
  const line = laneLines(view)[0];
  assert.ok(line);
  assert.match(view.text(line), /Pilot Pi \(pi\)/);
  assert.match(view.text(line), /thinking=high/);
  // Identity rides the shell payload: no settings fetch, no per-thread read.
  assert.ok(
    !view.fetches.some(
      (path) => path.includes("/bounded") || path.includes("/api/orchestration/threads/"),
    ),
    "no per-row reads",
  );
  assert.ok(
    view.fetches.every(
      (path) =>
        path === "/api/auth/websocket-ticket/rpc" ||
        path.startsWith("/desk/api/bootstrap"),
    ),
    "only the desk's own bootstrap and the shell ticket are read",
  );
});

test("the workspace row shows the lane identity and leaves the iframe alone", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  const identity = view.workspace.querySelector("#workspace-identity");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  assert.ok(identity, "the workspace row is rendered");
  assert.match(view.text(identity), /Pilot Pi \(pi\)/);
  assert.match(view.text(identity), /thinking=high/);
  // Folded into the existing link row: the panel still holds exactly row + iframe.
  assert.equal(view.workspace.children.length, 2, "no new block above the iframe");
  assert.equal(view.workspace.children[1].tag, "iframe");
  assert.deepEqual(frame.srcAssignments, ["/fixture/coordinator"]);
  await view.refresh();
  assert.equal(view.workspace.querySelector("iframe"), frame, "the iframe element is kept");
  assert.deepEqual(frame.srcAssignments, ["/fixture/coordinator"], "the iframe src is not re-assigned");
});

test("workspace updates its current lane in place and closes its shell subscription on exit", async (t) => {
  const worker = laneThread({ id: "worker", title: "Worker", modelSelection: { model: "old-worker" } });
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread(), worker] });
  const frame = view.workspace.querySelector("iframe");
  const listeners = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  frame.contentWindow.location.pathname = "/fixture/worker";
  listeners.get("currententrychange")();
  const stream = view.sockets.findLast((socket) => socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
  assert.ok(stream, "Workspace subscribes to shell updates");
  worker.modelSelection = { model: "new-worker" };
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.match(view.text(view.workspace), /new-worker/);
  assert.equal(view.workspace.querySelector("iframe"), frame);
  assert.deepEqual(frame.srcAssignments, ["/fixture/coordinator"], "background refresh preserves frame navigation");
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/worker");
  view.href.hash = "#play";
  await view.refresh();
  assert.ok(stream.closed, "leaving Workspace closes its subscription");
});

test("detached workspace callbacks cannot change the new environment's identity", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
  const oldFrame = view.workspace.querySelector("iframe");
  const oldLink = view.workspace.querySelector("#workspace-external");
  const listeners = new Map();
  oldFrame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  oldFrame.contentWindow.location.pathname = "/fixture/coordinator";
  oldFrame.listeners.get("load")();
  const staleNavigation = listeners.get("currententrychange");
  view.switchEnvironment("new-env");
  await view.refresh();
  const frame = view.workspace.querySelector("iframe");
  assert.notEqual(frame, oldFrame);
  frame.contentWindow.location.pathname = "/new-env/coordinator";
  frame.listeners.get("load")();
  const identity = view.workspace.querySelector("#workspace-identity");
  const link = view.workspace.querySelector("#workspace-external");
  assert.match(view.text(identity), /Pilot Pi/);
  const before = view.text(identity), href = link.href;
  staleNavigation();
  oldFrame.listeners.get("load")();
  oldLink.listeners.get("focus")();
  assert.equal(view.text(identity), before);
  assert.equal(link.href, href);
  frame.contentWindow.location.pathname = "/new-env/missing";
  frame.listeners.get("load")();
  assert.match(view.text(identity), /unavailable/, "current frame callbacks still update identity");
});

for (const hidden of [false, true]) {
  test(`ticket 401 revalidates pairing and clears ${hidden ? "hidden" : "open"} workspace`, async (t) => {
    const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
    const frame = view.workspace.querySelector("iframe");
    frame.contentWindow.location.pathname = "/fixture/coordinator";
    frame.listeners.get("load")();
    if (hidden) { view.href.hash = "#projects"; await view.refresh(); }
    view.unpair();
    view.setTicketStatus(401);
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    await view.tick(500);
    assert.equal(view.workspace.querySelector("iframe"), null);
    assert.equal(view.workspace.querySelector("#workspace-external"), null);
    assert.match(view.text(), /pair/i);
  });

  test(`environment reconnect discards ${hidden ? "hidden" : "open"} generic workspace frame`, async (t) => {
    const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
    const oldFrame = view.workspace.querySelector("iframe");
    const oldLink = view.workspace.querySelector("#workspace-external");
    oldFrame.contentWindow.location.pathname = "/fixture/coordinator";
    oldFrame.listeners.get("load")();
    assert.equal(oldLink.href, "http://desk.test/fixture/coordinator");
    if (hidden) {
      view.href.hash = "#projects";
      await view.refresh();
    }
    view.switchEnvironment("new-env");
    const stream = view.sockets.findLast((socket) => !socket.closed &&
      socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    if (hidden) {
      assert.equal(view.workspace.querySelector("iframe"), null, "hidden old frame is removed on environment change");
      view.href.hash = "#workspace";
      await view.refresh();
    }
    const frame = view.workspace.querySelector("iframe");
    const link = view.workspace.querySelector("#workspace-external");
    assert.notEqual(frame, oldFrame);
    assert.notEqual(link, oldLink);
    assert.deepEqual(frame.srcAssignments, ["/"]);
    assert.equal(link.href, "http://desk.test/");
    assert.doesNotMatch(view.text(view.workspace), /Pilot Pi/);
  });
}

test("transient shell ticket failure retains the workspace without revalidating pairing", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  const bootstraps = () => view.fetches.filter((path) => path.startsWith("/desk/api/bootstrap")).length;
  const before = bootstraps();
  view.setTicketStatus(503);
  const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
  stream.closed = true;
  stream.onclose();
  await view.tick(1000);
  await view.tick(500);
  assert.equal(bootstraps(), before);
  assert.equal(view.workspace.querySelector("iframe"), frame);
});

test("new environment bootstrap invalidates workspace before failed question projection", async (t) => {
  const thread = laneThread();
  const view = await mountLanes(t, { route: "#workspace", threads: [thread] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  thread.pendingRuntimeRequest = { requestId: "pending" };
  view.failProjection();
  view.switchEnvironment("new-env");
  const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
  stream.closed = true;
  stream.onclose();
  await view.tick(1000);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  await view.tick(500);
  assert.ok(view.fetches.some((path) => path.startsWith("/api/orchestration/threads/")));
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(view.workspace.querySelector("#workspace-external"), null);
  thread.pendingRuntimeRequest = null;
  view.switchEnvironment("fixture");
  await view.tick(1500);
  assert.ok(view.workspace.querySelector("iframe"), "same-sequence recovery restores Workspace");
  assert.notEqual(view.workspace.querySelector("iframe"), frame);
  assert.equal(view.workspace.hidden, false);
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/");
});

test("changed bootstrap retires old Projects controls across projection failures and recovers", async (t) => {
  const thread = laneThread();
  const view = await mountLanes(t, { route: "#workspace", threads: [thread] });
  view.href.hash = "#projects/project";
  await view.refresh();
  const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
  role.value = "Old draft";
  const assign = findControl(view.content, "Assign role");
  assert.ok(assign);
  thread.pendingRuntimeRequest = { requestId: "pending" };
  view.failProjection();
  view.switchEnvironment("new-env");
  const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
  stream.closed = true;
  stream.onclose();
  await view.tick(1000);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  await view.tick(500);
  for (let i = 0; i < 2; i++) await view.tick(1500);
  assert.ok(view.fetches.filter((path) => path.startsWith("/api/orchestration/threads/")).length >= 3);
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(view.content.contains(role), false);
  assert.equal(view.content.contains(assign), false);
  assert.match(view.text(), /Revalidating desk connection/);
  thread.pendingRuntimeRequest = null;
  await view.tick(1500);
  assert.doesNotMatch(view.text(), /Revalidating desk connection/);
  assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
});

test("foreground bootstrap error discards frame before a failed new-environment projection and recovery", async (t) => {
  const thread = laneThread();
  const view = await mountLanes(t, { route: "#workspace", threads: [thread] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  view.setBootstrapStatus(503);
  await view.refresh();
  assert.match(view.text(), /Desk unavailable/);
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(view.workspace.querySelector("#workspace-external"), null);
  view.setBootstrapStatus(200);
  view.switchEnvironment("new-env");
  thread.pendingRuntimeRequest = { requestId: "pending" };
  view.failProjection();
  await view.refresh();
  assert.ok(view.fetches.some((path) => path.startsWith("/api/orchestration/threads/")));
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(view.workspace.querySelector("#workspace-external"), null);
  thread.pendingRuntimeRequest = null;
  await view.refresh();
  assert.notEqual(view.workspace.querySelector("iframe"), frame);
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/");
  assert.equal(view.workspace.hidden, false);
});

test("agent-name bootstrap invalidates hidden workspace before failed question projection", async (t) => {
  const thread = laneThread();
  const view = await mountLanes(t, { route: "#workspace", threads: [thread] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  view.href.hash = "#projects/project";
  await view.refresh();
  thread.pendingRuntimeRequest = { requestId: "pending" };
  view.failProjection();
  view.switchEnvironment("new-env");
  await findControl(view.content, "Refresh agent names").onclick();
  assert.ok(view.fetches.some((path) => path.startsWith("/api/orchestration/threads/")));
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(view.workspace.querySelector("#workspace-external"), null);
  const retry = findControl(view.content, "Retry");
  assert.ok(retry, "the revalidation view offers an explicit retry");
  thread.pendingRuntimeRequest = null;
  await retry.onclick();
  assert.doesNotMatch(view.text(), /Revalidating desk connection/);
  assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
});

test("team setup does not assign a role after its environment is retired", async (t) => {
  const receipt = Promise.withResolvers();
  const started = Promise.withResolvers();
  const thread = laneThread();
  const view = await mountLanes(t, {
    route: "#projects/project", threads: [thread],
    reply(request) {
      if (request.tag === "orchestration.dispatchCommand") { started.resolve(); return receipt.promise; }
      return pullRequestsExit(request);
    },
  });
  const setup = findControl(view.content, "Set up missing team roles");
  const pending = setup.onclick();
  try {
    await started.promise;
    assert.ok(view.sockets.some((socket) => socket.sent.some((item) => item.tag === "orchestration.dispatchCommand")));
    thread.pendingRuntimeRequest = { requestId: "pending" };
    view.failProjection();
    view.switchEnvironment("new-env");
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    assert.match(view.text(), /Revalidating desk connection/);
    receipt.resolve({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {} } });
    await pending;
    assert.equal(view.calls.filter((call) => call.path === "/desk/api/role").length, 0);
    assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => item.tag === "orchestration.dispatchCommand").length, 1);
  } finally {
    receipt.resolve({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {} } });
    await pending;
  }
});

test("team setup cannot continue after a held role reply and new environment recovery", async (t) => {
  const receipt = Promise.withResolvers(), started = Promise.withResolvers();
  const thread = laneThread();
  const view = await mountLanes(t, {
    route: "#projects/project", threads: [thread],
    reply(request) {
      if (request.tag === "orchestration.dispatchCommand")
        return { _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value: {} } };
      return pullRequestsExit(request);
    },
    roleReply() { started.resolve(); return receipt.promise; },
  });
  const pending = findControl(view.content, "Set up missing team roles").onclick();
  try {
    await started.promise;
    thread.pendingRuntimeRequest = { requestId: "pending" };
    view.failProjection();
    view.switchEnvironment("new-env");
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    assert.match(view.text(), /Revalidating desk connection/);
    thread.pendingRuntimeRequest = null;
    await findControl(view.content, "Retry").onclick();
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
    receipt.resolve(Response.json({ ok: true }));
    await pending;
    assert.equal(view.calls.filter((call) => call.path === "/desk/api/role").length, 1);
    assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => item.tag === "orchestration.dispatchCommand").length, 1);
  } finally {
    receipt.resolve(Response.json({ ok: true }));
    await pending;
  }
});

for (const { stage, target } of [
  { stage: "ticket", target: "new" },
  { stage: "ticket", target: "unpaired" },
  { stage: "ticket", target: "same" },
  { stage: "open", target: "new" },
]) {
  test(`Inbox send held at ${stage} ${target === "same" ? "continues in the same environment" : "stops after " + target}`, async (t) => {
    const view = await mountLanes(t, {
      route: "#inbox", threads: [laneThread()],
      reply(request) {
        if (request.tag === "orchestration.dispatchCommand")
          return { _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value: {} } };
        return pullRequestsExit(request);
      },
    });
    const box = view.content.querySelector("textarea");
    box.value = "private A message";
    view.content.querySelector("select").value = "coordinator";
    const gate = stage === "ticket" ? view.holdNextTicket() : view.holdNextOpen();
    const pending = findControl(view.content, "Send").onclick();
    try {
      if (stage === "ticket") await gate.started.promise;
      else await settle();
      if (target === "new") view.switchEnvironment("new-env");
      if (target === "unpaired") view.unpair();
      const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
      stream.closed = true;
      stream.onclose();
      await view.tick(1000);
      view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
      await view.tick(500);
      if (target !== "same") assert.equal(view.content.contains(box), false);
      if (stage === "ticket") gate.release.resolve(); else gate.resolve();
      await pending;
      const sends = view.sockets.flatMap((socket) => socket.sent).filter((item) => item.tag === "orchestration.dispatchCommand" && item.payload.type === "message.dispatch");
      assert.equal(sends.length, target === "same" ? 1 : 0);
      if (target !== "same") assert.doesNotMatch(view.text(view.notice), /Sent to/);
    } finally {
      if (stage === "ticket") gate.release.resolve(); else gate.resolve();
      await pending;
    }
  });
}

test("newer same-environment names read fences an older shell bootstrap", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
  role.value = "A draft";
  view.switchEnvironment("new-env");
  const gate = view.holdNextBootstrap("GET");
  const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
  stream.closed = true;
  stream.onclose();
  try {
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    await gate.started.promise;
    view.switchEnvironment("fixture");
    await findControl(view.content, "Refresh agent names").onclick();
    gate.release.resolve();
    await settle();
    assert.ok(view.content.contains(role));
    assert.equal(role.value, "A draft");
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/fixture/coordinator")));
  } finally { gate.release.resolve(); }
});

test("newer same-environment shell observation fences an older names POST", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  view.href.hash = "#projects/project";
  await view.refresh();
  view.switchEnvironment("new-env");
  const gate = view.holdNextBootstrap("POST");
  const pending = findControl(view.content, "Refresh agent names").onclick();
  try {
    await gate.started.promise;
    view.switchEnvironment("fixture");
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    view.setBootstrapStatus(503);
    gate.release.resolve();
    await pending;
    assert.equal(view.workspace.querySelector("iframe"), frame);
    assert.doesNotMatch(view.text(), /Revalidating desk connection/);
  } finally { gate.release.resolve(); await pending; }
});

for (const status of [200, 503]) {
  test(`obsolete foreground ${status} preserves a newer names observation and draft`, async (t) => {
    const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
    const frame = view.workspace.querySelector("iframe");
    view.href.hash = "#projects/project";
    await view.refresh();
    const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
    role.value = "A draft";
    view.switchEnvironment("new-env");
    view.setBootstrapStatus(status);
    const gate = view.holdNextBootstrap("GET");
    const old = view.refresh();
    try {
      await gate.started.promise;
      view.switchEnvironment("fixture");
      view.setBootstrapStatus(200);
      await findControl(view.content, "Refresh agent names").onclick();
      gate.release.resolve();
      await old;
      assert.ok(view.content.contains(role));
      assert.equal(role.value, "A draft");
      assert.equal(view.workspace.querySelector("iframe"), frame);
      assert.doesNotMatch(view.text(), /Desk unavailable/);
      assert.ok(view.sockets.some((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell")));
    } finally { gate.release.resolve(); await old; }
  });
}

for (const method of ["POST", "GET"]) for (const status of [200, 503]) {
  test(`obsolete names ${method} ${status} cannot overwrite newer foreground notice`, async (t) => {
    const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
    if (method === "POST") view.setPostStatus(status); else view.setBootstrapStatus(status);
    const gate = view.holdNextBootstrap(method);
    const old = findControl(view.content, "Refresh agent names").onclick();
    try {
      await gate.started.promise;
      view.switchEnvironment("new-env");
      view.setPostStatus(200);
      view.setBootstrapStatus(200);
      await view.refresh();
      view.notice.textContent = "Current notice";
      gate.release.resolve();
      await old;
      assert.equal(view.notice.textContent, "Current notice");
      assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
    } finally { gate.release.resolve(); await old; }
  });
}

test("newer pending names observation reconciles after older shell environment transition", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  view.switchEnvironment("new-env");
  const oldGate = view.holdNextBootstrap("GET");
  const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
  stream.closed = true;
  stream.onclose();
  await view.tick(1000);
  view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
  await view.tick(500);
  await oldGate.started.promise;
  view.switchEnvironment("fixture");
  const newGate = view.holdNextBootstrap("POST");
  const newer = findControl(view.content, "Refresh agent names").onclick();
  try {
    await newGate.started.promise;
    oldGate.release.resolve();
    await settle();
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
    newGate.release.resolve();
    await newer;
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/fixture/coordinator")));
  } finally { oldGate.release.resolve(); newGate.release.resolve(); await newer; }
});

for (const status of [200, 503]) {
  test(`newer foreground ${status} survives an older shell environment render`, async (t) => {
    const route = status === 200 ? "#projects/project" : "#workspace";
    const view = await mountLanes(t, { route, threads: [laneThread()] });
    view.switchEnvironment("new-env");
    const oldGate = view.holdNextBootstrap("GET");
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    await oldGate.started.promise;
    view.switchEnvironment("fixture");
    view.setBootstrapStatus(status);
    const newGate = view.holdNextBootstrap("GET");
    const newer = view.refresh();
    try {
      await newGate.started.promise;
      oldGate.release.resolve();
      await settle();
      newGate.release.resolve();
      await newer;
      if (status === 200)
        assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/fixture/coordinator")));
      else assert.match(view.text(), /Desk unavailable/);
    } finally { oldGate.release.resolve(); newGate.release.resolve(); await newer; }
  });
}

test("shell refresh fulfills an explicit Workspace destination while navigation read is pending", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/";
  frame.listeners.get("load")();
  view.href.hash = "#workspace/coordinator";
  const gate = view.holdNextBootstrap("GET");
  const navigation = view.refresh();
  try {
    await gate.started.promise;
    view.advance(2);
    view.emit({ kind: "thread.updated", sequence: 2 });
    await view.tick(500);
    assert.equal(frame.srcAssignments.at(-1), "/fixture/coordinator");
    gate.release.resolve();
    await navigation;
    assert.equal(view.workspace.querySelector("iframe"), frame);
    assert.equal(frame.srcAssignments.at(-1), "/fixture/coordinator");
  } finally { gate.release.resolve(); await navigation; }
});

test("newer shell observation reconciles after older names GET renders", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  view.switchEnvironment("new-env");
  const oldGate = view.holdNextBootstrap("GET");
  const old = findControl(view.content, "Refresh agent names").onclick();
  try {
    await oldGate.started.promise;
    view.switchEnvironment("fixture");
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    const newGate = view.holdNextBootstrap("GET");
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    await newGate.started.promise;
    oldGate.release.resolve();
    await old;
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
    newGate.release.resolve();
    await settle();
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/fixture/coordinator")));
  } finally { oldGate.release.resolve(); await old; }
});

test("same-environment names no-op does not cancel pending Workspace navigation", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
  role.value = "draft";
  view.href.hash = "#workspace";
  const gate = view.holdNextBootstrap("GET");
  const navigation = view.refresh();
  try {
    await gate.started.promise;
    await findControl(view.content, "Refresh agent names").onclick();
    gate.release.resolve();
    await navigation;
    assert.ok(view.workspace.querySelector("iframe"));
    assert.equal(view.workspace.hidden, false);
  } finally { gate.release.resolve(); await navigation; }
});

test("direct Workspace to pending Projects navigation tolerates focus and shell updates", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  view.href.hash = "#projects/project";
  const gate = view.holdNextBootstrap("GET");
  const navigation = view.refresh();
  try {
    await gate.started.promise;
    view.events.get("focusout")?.();
    const stream = view.sockets.find((socket) => socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    view.advance(2);
    view.emit({ kind: "thread.updated", sequence: 2 });
    await view.tick(500);
    assert.equal(stream.closed, undefined, "shell update does not close the healthy stream");
    assert.equal(view.sockets.filter((socket) => socket.sent.some((item) => item.tag === "orchestration.subscribeShell")).length, 1);
    gate.release.resolve();
    await navigation;
    assert.match(view.text(), /Fixture project/);
  } finally { gate.release.resolve(); await navigation; }
});

test("superseded same-view foreground read preserves pending project rows", async (t) => {
  const work = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    getWork() { return work.promise; },
    getGlobalWork() { return { entries: [], errors: [], trackers: [], nextCursors: {} }; },
  });
  const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
  role.value = "draft";
  const gate = view.holdNextGet();
  const old = view.refresh();
  try {
    await settle();
    await findControl(view.content, "Refresh agent names").onclick();
    gate.resolve();
    await old;
    work.resolve(projectWorkPage("project", "Pending row recovered"));
    await settle();
    assert.match(view.text(), /Pending row recovered/);
    assert.equal(role.value, "draft");
  } finally { gate.resolve(); work.resolve(projectWorkPage("project")); await old; await settle(); }
});

test("newer names failure remains visible after older foreground environment render", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  view.switchEnvironment("new-env");
  const oldGate = view.holdNextBootstrap("GET");
  const old = view.refresh();
  await oldGate.started.promise;
  view.setPostStatus(503);
  const newGate = view.holdNextBootstrap("POST");
  const newer = findControl(view.content, "Refresh agent names").onclick();
  try {
    await newGate.started.promise;
    oldGate.release.resolve();
    await old;
    newGate.release.resolve();
    await newer;
    assert.match(view.notice.textContent, /old failure/);
  } finally { oldGate.release.resolve(); newGate.release.resolve(); await old; await newer; }
});

test("verified names POST retires old setup before a failing GET and allows retry", async (t) => {
  const receipt = Promise.withResolvers(), started = Promise.withResolvers();
  const view = await mountLanes(t, {
    route: "#projects/project", threads: [laneThread()],
    reply(request) {
      if (request.tag === "orchestration.dispatchCommand") { started.resolve(); return receipt.promise; }
      return pullRequestsExit(request);
    },
  });
  const pending = findControl(view.content, "Set up missing team roles").onclick();
  try {
    await started.promise;
    view.switchEnvironment("new-env");
    view.setBootstrapStatus(503);
    await findControl(view.content, "Refresh agent names").onclick();
    assert.match(view.text(), /Revalidating desk connection/);
    assert.equal(findControl(view.content, "Set up missing team roles"), undefined);
    receipt.resolve({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {} } });
    await pending;
    assert.equal(view.calls.filter((call) => call.path === "/desk/api/role").length, 0);
    assert.equal(view.sockets.flatMap((socket) => socket.sent).filter((item) => item.tag === "orchestration.dispatchCommand").length, 1);
    view.setBootstrapStatus(200);
    await findControl(view.content, "Retry").onclick();
    assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/coordinator")));
  } finally {
    receipt.resolve({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {} } });
    await pending;
  }
});

test("same-environment names refresh does not cancel in-flight team setup", async (t) => {
  const receipt = Promise.withResolvers(), started = Promise.withResolvers();
  const view = await mountLanes(t, {
    route: "#projects/project", threads: [laneThread()],
    reply(request) {
      if (request.tag === "orchestration.dispatchCommand") { started.resolve(); return receipt.promise; }
      return pullRequestsExit(request);
    },
    roleReply() { return Response.json({ error: "fixture stop" }, { status: 503 }); },
  });
  const pending = findControl(view.content, "Set up missing team roles").onclick();
  try {
    await started.promise;
    await findControl(view.content, "Refresh agent names").onclick();
    receipt.resolve({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {} } });
    await pending;
    assert.equal(view.calls.filter((call) => call.path === "/desk/api/role").length, 1);
  } finally {
    receipt.resolve({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {} } });
    await pending;
  }
});

test("agent-name unpaired POST clears hidden workspace without relying on follow-up GET", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  view.href.hash = "#projects/project";
  await view.refresh();
  view.setPostUnpaired();
  view.setBootstrapStatus(503);
  view.calls.length = 0;
  await findControl(view.content, "Refresh agent names").onclick();
  assert.deepEqual(view.calls.filter((call) => call.path === "/desk/api/bootstrap").map((call) => call.method), ["POST"]);
  assert.equal(view.workspace.querySelector("iframe"), null);
  assert.equal(view.workspace.querySelector("#workspace-external"), null);
  assert.match(view.text(), /Connect to your desk/);
});

for (const changed of [false, true]) {
  test(`shell reconnect ${changed ? "replaces old environment" : "preserves same-environment draft"} when editing begins during read`, async (t) => {
    const view = await mountShellList(t, "#projects/project");
    const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    if (changed) view.switchEnvironment("new-env");
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    const gate = view.holdNextGet();
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    role.value = "Unsent role";
    gate.resolve();
    await settle();
    if (changed) {
      assert.equal(view.content.contains(role), false);
      assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/worker")));
    } else {
      assert.ok(view.content.contains(role));
      assert.equal(role.value, "Unsent role");
    }
  });
}

for (const target of ["same", "new", "unpaired"]) {
  test(`full shell reconnect revalidates ${target} with an existing draft`, async (t) => {
    const view = await mountShellList(t, "#workspace");
    const frame = view.workspace.querySelector("iframe");
    frame.contentWindow.location.pathname = "/fixture/worker";
    frame.listeners.get("load")();
    view.href.hash = "#projects/project";
    await view.refresh();
    const role = [...view.content.descendants()].find((node) => node.tag === "input" && node.placeholder === "Role, e.g. Coordinator");
    role.value = "Unsent role";
    const reads = view.reads();
    if (target === "new") view.switchEnvironment("new-env");
    if (target === "unpaired") view.unpair();
    const stream = view.sockets.findLast((socket) => !socket.closed && socket.sent.some((item) => item.tag === "orchestration.subscribeShell"));
    stream.closed = true;
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    assert.ok(view.reads() > reads, "full snapshot triggers bootstrap despite the draft");
    if (target === "same") {
      assert.equal(view.workspace.querySelector("iframe"), frame);
      assert.ok(view.content.contains(role));
      assert.equal(role.value, "Unsent role");
    } else {
      assert.equal(view.workspace.querySelector("iframe"), null);
      assert.equal(view.workspace.querySelector("#workspace-external"), null);
      assert.equal(view.content.contains(role), false);
      if (target === "unpaired") assert.match(view.text(), /Connect to your desk/);
      else assert.ok([...view.content.descendants()].some((node) => node.tag === "a" && node.href?.includes("/new-env/worker")));
    }
  });
}

test("workspace distinguishes the committed lane from a pending destination", async (t) => {
  const worker = laneThread({ id: "worker", title: "Worker", providerInstanceId: "pilot-codex-recall", modelSelection: { model: "worker-model" } });
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread(), worker] });
  const frame = view.workspace.querySelector("iframe");
  const identity = view.workspace.querySelector("#workspace-identity");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  assert.match(view.text(identity), /deepseek/);
  view.href.hash = "#workspace/worker";
  await view.refresh();
  assert.equal(view.workspace.querySelector("iframe"), frame);
  assert.equal(frame.srcAssignments.at(-1), "/fixture/worker");
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/coordinator");
  assert.match(view.text(identity), /unavailable/);
  assert.equal(view.workspace.querySelector("#workspace-external").hidden, true);
  assert.equal(identity.querySelectorAll("a").length, 0);
  assert.match(view.text(view.workspace.querySelector("#workspace-pending")), /Navigation pending or not completed: \/fixture\/worker/);
  view.workspace.querySelector("#workspace-external").listeners.get("focus")();
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/coordinator");
  frame.listeners.get("load")();
  assert.match(view.text(identity), /deepseek/);
  await view.refresh();
  assert.match(view.text(identity), /unavailable/);
  frame.contentWindow.location.pathname = "/fixture/worker";
  frame.listeners.get("load")();
  assert.match(view.text(identity), /worker-model/);
  assert.doesNotMatch(view.text(identity), /deepseek/);
  assert.equal(frame.srcAssignments.at(-1), "/fixture/worker");
});

test("explicit return supersedes a different pending Workspace navigation", async (t) => {
  const internal = laneThread({ id: "internal", title: "Internal" });
  const other = laneThread({ id: "other", title: "Other" });
  const view = await mountLanes(t, { route: "#workspace", threads: [internal, other] });
  const frame = view.workspace.querySelector("iframe");
  const listeners = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  frame.contentWindow.location.pathname = "/fixture/internal";
  frame.listeners.get("load")();
  view.href.hash = "#workspace/other";
  await view.refresh();
  assert.equal(frame.srcAssignments.at(-1), "/fixture/other");
  listeners.get("currententrychange")(); // Old document calls history.replaceState while navigation is pending.
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  view.href.hash = "#workspace/internal";
  await view.refresh();
  assert.deepEqual(frame.srcAssignments.slice(-2), ["/fixture/other", "/fixture/internal"]);
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/internal");
  assert.match(view.text(view.workspace.querySelector("#workspace-identity")), /unavailable/);
  assert.equal(view.workspace.querySelector("#workspace-external").hidden, true);
  frame.contentWindow.location.pathname = "/fixture/internal";
  frame.listeners.get("load")();
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/internal");
  assert.match(view.text(view.workspace.querySelector("#workspace-identity")), /Pilot Pi/);
});

test("Workspace keeps a pending destination until explicit stay or retry", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  view.href.hash = "#workspace/other";
  await view.refresh();
  assert.match(view.text(view.workspace.querySelector("#workspace-current")), /\/fixture\/coordinator/);
  assert.match(view.text(view.workspace.querySelector("#workspace-pending")), /\/fixture\/other/);
  const count = frame.srcAssignments.length;
  view.workspace.querySelector("#workspace-external").listeners.get("focus")();
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  assert.equal(frame.srcAssignments.length, count);
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  assert.match(view.text(view.workspace.querySelector("#workspace-identity")), /unavailable/);
  assert.equal(frame.srcAssignments.length, count);
  await findControl(view.workspace, "Retry destination").onclick();
  assert.equal(frame.srcAssignments.length, count + 1);
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  await findControl(view.workspace, "Stay here").onclick();
  assert.equal(frame.contentWindow.stopped, true);
  assert.equal(frame.dataset.pendingPath, undefined);
  assert.equal(view.href.hash, "#workspace");
  assert.equal(view.workspace.querySelector("#workspace-pending").hidden, true);
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/coordinator");
});

test("initial Workspace request retains Retry while its attached document is unchanged", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  const retry = findControl(view.workspace, "Retry destination");
  assert.equal(frame.dataset.pendingPath, "/fixture/coordinator");
  retry.listeners.get("focus")();
  assert.equal(frame.dataset.pendingPath, "/fixture/coordinator");
  assert.equal(retry.hidden, false);
  const count = frame.srcAssignments.length;
  await retry.onclick();
  assert.equal(frame.srcAssignments.length, count + 1);
  assert.equal(frame.srcAssignments.at(-1), "/fixture/coordinator");
});

test("internal document navigation withholds old links before iframe load", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe"), listeners = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  listeners.get("navigate")({ destination: { url: "http://desk.test/fixture/other", sameDocument: false } });
  assert.equal(frame.dataset.pendingPath, "/fixture/other");
  frame.contentWindow.location.pathname = "/fixture/other"; // New document committed; load is still pending.
  assert.equal(view.workspace.querySelector("#workspace-external").hidden, true);
  assert.equal(view.workspace.querySelector("#workspace-identity").querySelectorAll("a").length, 0);
});

test("newer internal navigation replaces the pending retry destination", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe"), listeners = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  const navigate = listeners.get("navigate");
  navigate({ destination: { url: "http://desk.test/fixture/first", sameDocument: false } });
  navigate({ destination: { url: "http://desk.test/fixture/latest", sameDocument: false } });
  assert.equal(frame.dataset.pendingPath, "/fixture/latest");
  assert.match(view.text(view.workspace.querySelector("#workspace-pending")), /\/fixture\/latest/);
  assert.equal(view.workspace.querySelector("#workspace-external").hidden, true);
  await findControl(view.workspace, "Retry destination").onclick();
  assert.equal(frame.srcAssignments.at(-1), "/fixture/latest");
  const newer = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => newer.set(event, handler) };
  navigate({ destination: { url: "http://desk.test/fixture/stale", sameDocument: false } });
  assert.equal(frame.dataset.pendingPath, "/fixture/latest", "old document events cannot replace the destination");
});

for (const url of [
  "http://desk.test/pull-requests?repository=fixture&number=42",
  "http://desk.test/fixture/worker?view=changes",
  "http://desk.test/fixture/worker#details",
  "http://desk.test/fixture/worker/",
]) {
  test(`unrepresentable navigation ${url} withholds Retry`, async (t) => {
    const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
    const frame = view.workspace.querySelector("iframe"), listeners = new Map();
    frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
    frame.contentWindow.location.pathname = "/fixture/coordinator";
    frame.listeners.get("load")();
    listeners.get("navigate")({ destination: { url, sameDocument: false } });
    assert.equal(frame.dataset.pendingPath, undefined);
    assert.equal(frame.dataset.unknownNavigation, "true");
    assert.equal(findControl(view.workspace, "Retry destination").hidden, true);
    assert.equal(view.workspace.querySelector("#workspace-external").hidden, true);
  });
}

for (const source of ["desk", "iframe"]) {
  test(`Retry withholds an unknown destination after ${source} document commits before load`, async (t) => {
    const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
    const frame = view.workspace.querySelector("iframe"), oldEvents = new Map();
    frame.contentWindow.document = {};
    frame.contentWindow.navigation = { addEventListener: (event, handler) => oldEvents.set(event, handler) };
    frame.contentWindow.location.pathname = "/fixture/coordinator";
    frame.listeners.get("load")();
    if (source === "desk") { view.href.hash = "#workspace/first"; await view.refresh(); }
    else oldEvents.get("navigate")({ destination: { url: "http://desk.test/fixture/first", sameDocument: false } });
    const assignments = frame.srcAssignments.length;
    const newEvents = new Map();
    frame.contentWindow.document = {};
    frame.contentWindow.navigation = { addEventListener: (event, handler) => newEvents.set(event, handler) };
    frame.contentWindow.location.pathname = "/fixture/first";
    const retry = findControl(view.workspace, "Retry destination");
    retry.listeners.get("focus")();
    assert.equal(frame.dataset.pendingPath, undefined);
    assert.equal(frame.dataset.unknownNavigation, "true");
    assert.equal(retry.hidden, true);
    await retry.onclick();
    assert.equal(frame.srcAssignments.length, assignments);
    newEvents.get("navigate")({ destination: { url: "http://desk.test/fixture/latest", sameDocument: false } });
    assert.equal(frame.dataset.pendingPath, "/fixture/latest");
    assert.equal(frame.dataset.unknownNavigation, undefined);
  });
}

test("Stay here installs tracking on the currently committed document", async (t) => {
  const worker = laneThread({ id: "worker", title: "Worker" });
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread(), worker] });
  const frame = view.workspace.querySelector("iframe"), listeners = new Map();
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  view.href.hash = "#workspace/worker";
  await view.refresh();
  frame.contentWindow.location.pathname = "/fixture/worker";
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  await findControl(view.workspace, "Stay here").onclick();
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  listeners.get("currententrychange")();
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/fixture/coordinator");
  assert.match(view.text(view.workspace.querySelector("#workspace-identity")), /Coordinator/);
});

test("workspace identity follows same-document navigation and hides unknown threads", async (t) => {
  const worker = laneThread({ id: "worker", title: "Worker", providerInstanceId: "pilot-codex-recall", modelSelection: { model: "worker-model" } });
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread(), worker] });
  const frame = view.workspace.querySelector("iframe");
  const listeners = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  frame.contentWindow.location.pathname = "/fixture/worker";
  listeners.get("currententrychange")();
  const identity = view.workspace.querySelector("#workspace-identity");
  assert.match(view.text(identity), /worker-model/);
  assert.ok(identity.querySelectorAll("a").some((a) => a.href === "http://desk.test/fixture/worker"));
  assert.doesNotMatch(view.text(identity), /deepseek/);
  frame.contentWindow.location.pathname = "/fixture/unknown";
  listeners.get("currententrychange")();
  assert.match(view.text(identity), /unavailable/);
  assert.equal(identity.querySelectorAll("a").length, 0);
});

test("Workspace current document link retains query and fragment", async (t) => {
  const view = await mountLanes(t, { route: "#workspace", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/pull-requests";
  frame.contentWindow.location.search = "?repository=fixture&number=42";
  frame.contentWindow.location.hash = "#changes";
  frame.listeners.get("load")();
  assert.equal(view.workspace.querySelector("#workspace-external").href, "http://desk.test/pull-requests?repository=fixture&number=42#changes");
  assert.equal(view.workspace.querySelector("#workspace-external").hidden, false);
  assert.equal(view.workspace.querySelector("#workspace-identity").querySelectorAll("a").length, 0);
});

test("Workspace does not retry a form submission as a GET", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread()] });
  const frame = view.workspace.querySelector("iframe"), listeners = new Map();
  frame.contentWindow.navigation = { addEventListener: (event, handler) => listeners.set(event, handler) };
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  listeners.get("navigate")({ destination: { url: "http://desk.test/fixture/worker", sameDocument: false }, formData: new FormData() });
  assert.equal(frame.dataset.unknownNavigation, "true");
  assert.equal(frame.dataset.pendingPath, undefined);
  assert.equal(findControl(view.workspace, "Retry destination").hidden, true);
});

test("workspace hides the lane and link when same-document navigation cannot be tracked", async (t) => {
  const worker = laneThread({ id: "worker", title: "Worker", modelSelection: { model: "worker-model" } });
  const view = await mountLanes(t, { route: "#workspace/coordinator", threads: [laneThread(), worker] });
  const frame = view.workspace.querySelector("iframe");
  delete frame.contentWindow.navigation;
  frame.contentWindow.location.pathname = "/fixture/worker";
  frame.listeners.get("load")();
  const identity = view.workspace.querySelector("#workspace-identity");
  assert.match(view.text(identity), /unavailable/);
  assert.equal(identity.querySelectorAll("a").length, 0);
  const external = view.workspace.querySelector("#workspace-external");
  external.listeners.get("focus")();
  assert.equal(external.href, "http://desk.test/fixture/worker");
  assert.equal(identity.querySelectorAll("a").length, 0);
});

test("a newer snapshot updates the model with no read and notes the in-session change", async (t) => {
  const thread = laneThread();
  const view = await mountLanes(t, { threads: [thread] });
  assert.match(view.text(), /opencode-go\/deepseek-v4\.1-flash/);
  thread.providerInstanceId = "pilot-codex-recall";
  thread.modelSelection = { instanceId: "pilot-codex-recall", model: "gpt-6.2-sol" };
  view.advance(2);
  view.emit({ kind: "thread.updated", sequence: 2 });
  await view.tick(500);
  assert.match(view.text(), /gpt-6\.2-sol/);
  assert.match(
    view.text(),
    /changed while this desk was open: was opencode-go\/deepseek-v4\.1-flash on pilot-pi → now gpt-6\.2-sol on pilot-codex-recall/,
  );
  const note = /changed while this desk was open: was opencode-go\/deepseek-v4\.1-flash on pilot-pi → now gpt-6\.2-sol on pilot-codex-recall/;
  await view.refresh();
  assert.match(view.text(), note, "the notice survives rendering the same snapshot again");
  location.hash = "#projects/project";
  await view.refresh();
  assert.match(view.text(), note, "Projects shows the notice after Inbox rendered it");
  location.hash = "#workspace/coordinator";
  await view.refresh();
  const frame = view.workspace.querySelector("iframe");
  frame.contentWindow.location.pathname = "/fixture/coordinator";
  frame.listeners.get("load")();
  assert.match(view.text(view.workspace), note, "the workspace shows the same notice");
  thread.modelSelection = { instanceId: "pilot-codex-recall", model: "next-model" };
  view.advance(3);
  view.emit({ kind: "thread.updated", sequence: 3 });
  await view.tick(1500);
  assert.match(view.text(view.workspace), /was gpt-6\.2-sol on pilot-codex-recall → now next-model on pilot-codex-recall/);
  assert.ok(
    !view.fetches.some((path) => path.includes("/api/orchestration/threads/")),
    "the update came from the shell, not a per-thread read",
  );
});

test("lane change history does not cross environments with the same thread ID", async (t) => {
  const thread = laneThread();
  const view = await mountLanes(t, { threads: [thread] });
  thread.providerInstanceId = "pilot-codex-recall";
  thread.modelSelection = { model: "gpt-6.2-sol" };
  view.switchEnvironment("new-env");
  await view.refresh();
  assert.match(view.text(), /gpt-6\.2-sol/);
  assert.doesNotMatch(view.text(), /changed while this desk was open/);
  thread.modelSelection = { model: "next-model" };
  await view.refresh();
  assert.match(view.text(), /was gpt-6\.2-sol on pilot-codex-recall → now next-model on pilot-codex-recall/);
});

test("a thread outside the shell renders absence, not a link or a spinner", async (t) => {
  const view = await mountLanes(t, { route: "#workspace/ghost", threads: [laneThread()] });
  const identity = view.workspace.querySelector("#workspace-identity");
  assert.match(view.text(identity), /unavailable/);
  assert.ok(!identity.querySelectorAll("a").some((a) => String(a.href).includes("ghost")));
  assert.equal(view.content.querySelector("iframe"), null);
});

test("the lane link is same-origin, uses the workspace path and opens a new tab", async (t) => {
  const view = await mountLanes(t, { route: "#projects/project", threads: [laneThread()] });
  const link = [...view.content.querySelectorAll("a")].find((a) => a.textContent === "Open in T3");
  assert.ok(link, "the lane link is rendered");
  assert.equal(link.href, "http://desk.test/fixture/coordinator");
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
});

test("the explicit agent-name refresh is a same-origin POST, then the normal bootstrap", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, options = {}) => {
    calls.push({ path, method: options.method || "GET", body: options.body });
    return Response.json({
      paired: true,
      env: { orchestrationProtocolVersion: 2, capabilities: { issues: false } },
      desk: { roles: [], identities: {}, identitiesCheckedAt: null, identitiesError: null },
      shell: { snapshotSequence: 7, projects: [], threads: [] },
    });
  });
  const plain = await readDesk();
  const forced = await readDesk({ refreshProviders: true });
  assert.deepEqual(calls, [
    { path: "/desk/api/bootstrap", method: "GET", body: undefined },
    { path: "/desk/api/bootstrap", method: "POST", body: JSON.stringify({ refresh: true }) },
    { path: "/desk/api/bootstrap", method: "GET", body: undefined },
  ]);
  assert.equal(plain.sequence, 7);
  assert.equal(forced.sequence, 7);
  assert.ok(
    !calls.some((call) => call.path.includes("getSettings")),
    "the browser never calls the T3 settings RPC itself",
  );
});

function projectWorkPage(projectId, title, error) {
  return {
    entries: title ? [{ projectId, number: 7, title, url: "https://example.test/work/7" }] : [],
    errors: error ? [{ message: error }] : [],
  };
}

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
  const empty = { entries: [], errors: [], trackers: [], nextCursors: {} };
  let globalReads = 0;
  const view = await mountShellList(t, "#projects/project", undefined, {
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
    assert.match(view.text(), /1 pending questions/);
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
    const queue = (...entries) => ({ entries, errors: [], trackers: [], nextCursors: {} });
    const oldQueue = queue(issue("Old environment"));
    const view = await mountShellList(t, "#projects/project", undefined, {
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
      if (oldCountCached) assert.match(view.text(), /1 pending questions/);
      view.switchEnvironment("new-env");
      const stream = view.sockets.findLast((socket) => socket.sent.some((frame) => frame.tag === "orchestration.subscribeShell"));
      stream.onclose();
      await view.tick(1000);
      view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
      await view.tick(500);
      assert.match(view.text(), /new-env issue.*new-env PR/);
      assert.doesNotMatch(view.text(), /fixture issue|fixture PR|1 pending questions/);
      assert.deepEqual(reads, ["fixture", "new-env"]);

      oldRead.resolve(oldQueue);
      await settle();
      assert.doesNotMatch(view.text(), /1 pending questions/);
      await view.refresh();
      await settle();
      assert.deepEqual(reads, ["fixture", "new-env"], "old completion cannot clear the new pending read");
      assert.match(view.text(), /new-env issue.*new-env PR/);

      newRead.resolve(queue(issue("New one"), issue("New two")));
      await settle();
      assert.match(view.text(), /2 pending questions/);
    } finally {
      oldRead.resolve(oldQueue);
      newRead.resolve(queue());
      await settle();
    }
  });
}

test("equal-sequence reconnect discards in-flight rows from the previous environment", async (t) => {
  const oldRows = Promise.withResolvers(), newRows = Promise.withResolvers();
  const view = await mountShellList(t, "#projects/project", undefined, {
    getWork(tag, id, environment) { return environment === "fixture" ? oldRows.promise : newRows.promise; },
    getGlobalWork() { return { entries: [], errors: [], trackers: [], nextCursors: {} }; },
  });
  try {
    view.switchEnvironment("new-env");
    const stream = view.sockets.findLast((socket) => socket.sent.some((frame) => frame.tag === "orchestration.subscribeShell"));
    stream.onclose();
    await view.tick(1000);
    view.emit({ kind: "snapshot", snapshot: { snapshotSequence: 1 } });
    await view.tick(500);
    oldRows.resolve(projectWorkPage("project", "Old environment row"));
    await settle();
    assert.doesNotMatch(view.text(), /Old environment row/);
    newRows.resolve(projectWorkPage("project", "New environment row"));
    await settle();
    assert.match(view.text(), /New environment row/);
    assert.doesNotMatch(view.text(), /Old environment row/);
  } finally {
    oldRows.resolve(projectWorkPage("project"));
    newRows.resolve(projectWorkPage("project"));
    await settle();
  }
});

test("Projects revalidates an equal-sequence reconnect and refreshes only when the environment changes", async (t) => {
  const globalReads = [];
  const scopedReads = [];
  const view = await mountShellList(t, "#projects/project", undefined, {
    getGlobalWork(environment) {
      globalReads.push(environment);
      return {
        entries: (environment === "fixture" ? ["A"] : ["B", "C"]).map((title) => ({
          tracker: "github", title: "[Owner decision] " + title, projectId: "project",
        })),
        errors: [], trackers: [], nextCursors: {},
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
  assert.match(view.text(), /1 pending questions.*fixture issue.*fixture PR/);
  const originalCard = view.content.querySelector("article");
  await reconnect();
  assert.equal(view.content.querySelector("article"), originalCard);
  assert.deepEqual(globalReads, ["fixture"]);
  assert.deepEqual(scopedReads, ["fixture", "fixture"]);

  view.switchEnvironment("new-env");
  await reconnect();
  assert.match(view.text(), /2 pending questions.*new-env issue.*new-env PR/);
  assert.doesNotMatch(view.text(), /fixture issue|fixture PR|1 pending questions/);
  assert.deepEqual(globalReads, ["fixture", "new-env"]);
  assert.deepEqual(scopedReads, ["fixture", "fixture", "new-env", "new-env"]);
});
