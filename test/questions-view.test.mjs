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

test("Questions shows a non-owner approval and distinguishes disabled Issues from empty", async (t) => {
  const content = new Element("section");
  const elements = new Map([
    ["#content", content], ["nav", new Element("nav")], ["#notice", new Element("p")],
  ]);
  const events = new Map();
  const href = {
    origin: "http://desk.test",
    hash: "#questions/project",
  };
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

  const text = () => Array.from(content.descendants(), (node) => node.textContent).join(" ");
  await import("../public/app.js");
  const started = new Promise((resolve) => { notifyProjection = resolve; });
  let finishProjection;
  pendingProjection = new Promise((resolve) => { finishProjection = resolve; });
  const render = events.get("hashchange")();
  await started;
  assert.match(text(), /Native T3 requests Loading/);
  assert.doesNotMatch(text(), /caught up/i);
  finishProjection();
  await render;
  assert.match(text(), /Native T3 requests Unavailable in part/);
  assert.match(text(), /GitHub decisions Unavailable/);
  assert.match(text(), /Coordinator needs Unavailable/);
  assert.match(text(), /Native approval/);
  const retry = Array.from(content.descendants()).find((node) => node.textContent === "Retry Native T3 requests");
  failProjection = false;
  await retry.onclick();
  assert.match(text(), /Native T3 requests 1 unresolved/);
  const approvalLink = Array.from(content.descendants()).find((node) => node.textContent === "Review approval in T3");
  assert.equal(approvalLink.href, "#workspace/worker");

  includeApproval = false;
  await events.get("hashchange")();
  assert.match(text(), /Native T3 requests Confirmed empty/);
  assert.match(text(), /GitHub decisions Unavailable/);
  assert.doesNotMatch(text(), /caught up/i);
});
