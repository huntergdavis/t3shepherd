import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { HOST_REFRESH_MS } from "../public/host-strip.js";
import { DASHBOARD_ENTRY, UNAVAILABLE } from "../public/roi-panel.js";

const markup = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
let mountNumber = 0;

class Element {
  children = [];
  dataset = {};
  attributes = new Map();
  text = "";

  constructor(name) { this.name = name; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.text = ""; }
  set textContent(text) { this.replaceChildren(); this.text = text; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }
  set innerHTML(_html) { assert.fail("Use text nodes in the ROI panel"); }
  addEventListener() {}
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  querySelector(name) {
    for (const child of this.children) {
      const match = child.name === name ? child : child.querySelector(name);
      if (match) return match;
    }
    return null;
  }
}

async function mountDesk(t, read, { paired = true } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const elements = new Map();
  for (const [, name, attrs, id] of markup.matchAll(/<(\w+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    // The test supplies a minimal DOM for the disclosure shell without resize or provider widgets.
    if (id === "desk-resize" || id === "compact-provider-usage") continue;
    const element = new Element(name);
    element.hidden = /\bhidden\b/.test(attrs);
    for (const [, attribute, value] of attrs.matchAll(/(aria-[\w-]+)="([^"]*)"/g))
      element.setAttribute(attribute, value);
    elements.set("#" + id, element);
  }
  const events = new Map();
  const on = (event, listener) => events.set(event, listener);
  const document = {
    documentElement: new Element("html"),
    querySelector: selector => elements.get(selector),
    createElement: name => new Element(name),
    visibilityState: "visible",
    addEventListener: on,
  };
  Object.assign(globalThis, { document, window: { addEventListener: on },
    location: { hash: "#workspace", origin: "http://fixture.invalid" } });
  t.after(() => {
    events.get("pagehide")?.();
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.location;
  });
  const calls = [];
  let environmentId = "fixture", bootstraps = 0;
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/desk/api/bootstrap") {
      bootstraps++;
      if (!paired) return Response.json({ paired: false });
      return Response.json({ paired, env: { environmentId, orchestrationProtocolVersion: 2, capabilities: {} },
        desk: { roles: [] }, shell: { snapshotSequence: 1, projects: [], threads: [] } });
    }
    if (path === "/desk/api/status?panel=host") return Response.json({ environmentId });
    assert.equal(path, "/desk/api/gomodel-status", "unexpected request " + path);
    assert.equal(options.method, "GET");
    assert.deepEqual(Object.keys(options.headers), ["x-t3-orchestration-protocol"]);
    assert.equal(options.body, undefined);
    calls.push({ signal: options.signal });
    return read();
  });
  await import("../public/app.js?roi=" + ++mountNumber);
  await settle();
  const panel = elements.get("#desk-roi");
  return {
    panel, calls, elements, events,
    get bootstraps() { return bootstraps; },
    switchEnvironment(id) { environmentId = id; },
    toggle() { elements.get("#roi-toggle").onclick(); },
    get status() { const p = panel.children[0]; return p && !p.hidden ? p.textContent : ""; },
    get frames() { return panel.children[1]?.children.filter(child => child.name === "iframe") ?? []; },
    async tick(ms = 0) { t.mock.timers.tick(ms); await settle(); },
    visibility(value) { document.visibilityState = value; events.get("visibilitychange")(); },
  };
}

const ready = (changes = {}) => Response.json({ environmentId: "fixture", state: "ready", ...changes });

test("Cost & ROI embeds the GoModel dashboard only after an owner status read, and drops it on close", async t => {
  const view = await mountDesk(t, () => ready());
  const button = view.elements.get("#roi-toggle");
  const checkbox = view.elements.get("#roi-check");
  const workspace = view.elements.get("#workspace");
  const frame = workspace.querySelector("iframe");
  assert.equal(view.panel.hidden, true);
  await view.tick(HOST_REFRESH_MS);
  assert.deepEqual(view.calls, []);

  view.toggle();
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(checkbox.checked, true);
  // #421: no visible heading or caption; the section's aria-label names it.
  assert.equal(view.panel.children.length, 2);
  assert.deepEqual(view.panel.children.map(child => child.name), ["p", "div"]);
  assert.doesNotMatch(view.panel.textContent, /Cost & ROI|list-price/);
  assert.equal(view.panel.getAttribute("aria-label"), "Cost &amp; ROI");
  assert.match(view.status, /Checking/);
  assert.equal(view.frames.length, 0, "no frame before the owner status read");
  await view.tick();
  assert.equal(view.calls.length, 1);
  assert.equal(view.frames.length, 1);
  assert.equal(view.frames[0].src, DASHBOARD_ENTRY);
  assert.equal(view.frames[0].title, "GoModel usage and costs");
  assert.equal(view.status, "");
  const embedded = view.frames[0];
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.calls.length, 2);
  assert.equal(view.frames[0], embedded, "a repeated ready status keeps the same frame");

  checkbox.checked = false;
  checkbox.onchange();
  assert.equal(view.panel.hidden, true);
  assert.equal(view.frames.length, 0, "closing drops the frame and its pending work");
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.calls.length, 2);
  checkbox.checked = true;
  checkbox.onchange();
  await view.tick();
  assert.equal(view.calls.length, 3);
  assert.equal(view.frames.length, 1);
  assert.equal(workspace.querySelector("iframe"), frame);
});

test("a down sidecar or failed read shows the explicit unavailable state, never a stale frame", async t => {
  let answer = () => ready();
  const view = await mountDesk(t, () => answer());
  view.toggle();
  await view.tick();
  assert.equal(view.frames.length, 1);
  for (const bad of [
    () => ready({ state: "unavailable" }),
    () => Response.json({ error: "private fixture detail" }, { status: 503 }),
    () => ready({ state: "ready-ish" }),
    () => Response.json({ environmentId: "fixture" }),
  ]) {
    answer = bad;
    await view.tick(HOST_REFRESH_MS);
    assert.equal(view.status, UNAVAILABLE);
    assert.equal(view.frames.length, 0);
    assert.doesNotMatch(view.panel.textContent, /private fixture detail/);
    assert.equal(view.panel.textContent, UNAVAILABLE, "the down state is the panel's only text");
  }
  answer = () => ready();
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.frames.length, 1);
  assert.equal(view.status, "");
});

test("hiding the page aborts the status read and a late answer cannot mount the frame", async t => {
  const replies = [];
  const view = await mountDesk(t, () => {
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  });
  view.toggle();
  await view.tick();
  view.visibility("hidden");
  assert.equal(view.calls[0].signal.aborted, true);
  replies[0].resolve(ready());
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.frames.length, 0);
  assert.equal(view.calls.length, 1);
  view.visibility("visible");
  await view.tick();
  replies[1].resolve(ready());
  await settle();
  assert.equal(view.frames.length, 1);
  view.events.get("pagehide")({ persisted: true });
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.frames.length, 0);
});

test("a mismatched environment is revalidated and never embeds the dashboard", async t => {
  let environmentId = "fixture";
  const view = await mountDesk(t, () => ready({ environmentId }));
  view.toggle();
  await view.tick();
  assert.equal(view.frames.length, 1);
  view.switchEnvironment("replacement");
  environmentId = "replacement";
  await view.tick(HOST_REFRESH_MS);
  assert.ok(view.bootstraps >= 2, "the Desk re-verifies its environment");
  assert.equal(view.panel.hidden, true);
  assert.equal(view.frames.length, 0);
});

for (const status of [401, 403]) test(`Cost & ROI retires the dashboard on HTTP ${status}`, async t => {
  let allowed = true;
  const view = await mountDesk(t, () => allowed ? ready()
    : Response.json({ error: "private fixture detail" }, { status }));
  view.toggle();
  await view.tick();
  assert.equal(view.frames.length, 1);
  allowed = false;
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.elements.get("#desk-strip").hidden, true);
  assert.equal(view.panel.hidden, true);
  assert.equal(view.frames.length, 0);
  assert.equal(view.elements.get("#workspace").querySelector("iframe"), null);
  assert.match(view.elements.get("#content").textContent,
    status === 401 ? /Connect to your desk/ : /Owner desk access required/);
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.calls.length, 2);
});

test("an unpaired Desk does not mount or request the dashboard", async t => {
  const view = await mountDesk(t, () => assert.fail("owner bootstrap required"), { paired: false });
  assert.equal(view.elements.get("#desk-strip").hidden, true);
  await view.tick(HOST_REFRESH_MS);
  assert.deepEqual(view.calls, []);
  assert.equal(view.frames.length, 0);
});
