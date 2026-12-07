import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { HOST_REFRESH_MS } from "../public/host-strip.js";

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
  set innerHTML(_html) { assert.fail("Use text nodes for ROI data"); }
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

function report(days, changes = {}) {
  const startDates = { 1: "2024-03-01", 7: "2024-02-24", 30: "2024-02-01" };
  return {
    environmentId: "fixture", status: "ok", errors: [], scope: "/projects/fixture",
    window: { days, kind: "calendar", timeZone: "UTC", startDate: startDates[days], endDate: "2024-03-01" },
    totals: {
      requests: 12, inputTokens: 1000, outputTokens: 234, tokens: 1234,
      uncachedInputTokens: 900, cachedInputTokens: 100, cacheWriteInputTokens: 16,
      providerCost: null, billedCost: 0,
    },
    ...changes,
  };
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
    const days = { "/desk/api/roi?days=1": 1, "/desk/api/roi?days=7": 7, "/desk/api/roi?days=30": 30 }[path];
    assert.ok(days, "unexpected request " + path);
    assert.equal(options.method, "GET");
    assert.deepEqual(Object.keys(options.headers), ["x-t3-orchestration-protocol"]);
    assert.equal(options.body, undefined);
    calls.push({ days, signal: options.signal });
    return read(days);
  });
  await import("../public/app.js?roi=" + ++mountNumber);
  await settle();
  const panel = elements.get("#desk-roi");
  return {
    panel, calls, elements, events,
    get bootstraps() { return bootstraps; },
    switchEnvironment(id) { environmentId = id; },
    toggle() { elements.get("#roi-toggle").onclick(); },
    get status() { return panel.querySelector("p")?.textContent; },
    get select() { return panel.querySelector("select"); },
    choose(days) { this.select.value = String(days); this.select.onchange(); },
    get totals() {
      const details = panel.querySelector("dl");
      return details?.hidden === false
        ? Object.fromEntries(details.children.map(row => row.children.map(cell => cell.textContent)))
        : null;
    },
    async tick(ms = 0) { t.mock.timers.tick(ms); await settle(); },
    visibility(value) { document.visibilityState = value; events.get("visibilitychange")(); },
  };
}

test("Desk exposes only the three scoped UTC windows and preserves native totals", async t => {
  const view = await mountDesk(t, days => {
    const usage = report(days);
    usage.totals.requests += days - 1;
    return Response.json(usage);
  });
  const button = view.elements.get("#roi-toggle");
  const checkbox = view.elements.get("#roi-check");
  const workspace = view.elements.get("#workspace");
  const frame = workspace.querySelector("iframe");
  assert.ok(frame);
  assert.equal(view.panel.hidden, true);
  await view.tick(HOST_REFRESH_MS);
  assert.deepEqual(view.calls, []);

  view.toggle();
  assert.equal(button.getAttribute("aria-controls"), "desk-roi");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(checkbox.checked, true);
  assert.equal(view.select.value, "1");
  assert.deepEqual(view.select.children.map(option => [option.value, option.textContent]),
    [["1", "1 day"], ["7", "7 days"], ["30", "30 days"]]);
  await view.tick();
  assert.equal(view.status, "GoModel scope /projects/fixture · 2024-03-01 UTC");
  assert.deepEqual(view.totals, {
    Requests: "12", "Total tokens": (1234).toLocaleString(), "Input tokens": (1000).toLocaleString(),
    "Output tokens": "234", "Uncached input tokens": "900", "Cached input tokens": "100",
    "Cache write input tokens": "16", "Provider cost": "Unavailable", "Billed cost": "0",
  });

  view.choose(7);
  assert.match(view.status, /Loading/);
  assert.equal(view.totals, null);
  await view.tick();
  assert.match(view.status, /2024-02-24 – 2024-03-01 UTC$/);
  assert.equal(view.totals.Requests, "18");
  view.choose(30);
  await view.tick();
  assert.match(view.status, /2024-02-01 – 2024-03-01 UTC$/);
  assert.equal(view.totals.Requests, "41");
  assert.deepEqual(view.calls.map(call => call.days), [1, 7, 30]);
  assert.equal(workspace.querySelector("iframe"), frame);

  checkbox.checked = false;
  checkbox.onchange();
  assert.equal(view.panel.hidden, true);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(view.totals, null);
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.calls.length, 3);
  checkbox.checked = true;
  checkbox.onchange();
  await view.tick();
  assert.equal(view.calls.at(-1).days, 30);
  assert.equal(workspace.querySelector("iframe"), frame);

  const oldSelect = view.select;
  await view.events.get("hashchange")();
  assert.notEqual(view.select, oldSelect);
  assert.equal(view.select.value, "30");
  oldSelect.value = "7";
  oldSelect.onchange();
  await view.tick();
  assert.equal(view.calls.at(-1).days, 30);
  assert.equal(workspace.querySelector("iframe"), frame);
});

test("verified zero, tiny native costs, and unreported values stay distinct from degradation", async t => {
  const zero = Object.fromEntries(Object.keys(report(1).totals).map(key => [key, 0]));
  const scope = "/projects/<img src=x onerror=alert(1)>";
  const base = report(1, { totals: { ...zero, providerCost: 0.0000001, billedCost: null }, scope });
  let answer = () => Response.json(base);
  const view = await mountDesk(t, () => answer());
  view.toggle();
  await view.tick();
  assert.ok(view.status.includes(scope));
  assert.equal(view.totals.Requests, "0");
  assert.equal(view.totals["Cached input tokens"], "0");
  assert.equal(Number(view.totals["Provider cost"]), 0.0000001);
  assert.equal(view.totals["Billed cost"], "Unavailable");

  answer = () => Response.json(report(1, {
    status: "degraded", errors: ["usage_unavailable", "private fixture detail"], totals: null,
  }));
  await view.tick(HOST_REFRESH_MS);
  assert.match(view.status, /Degraded.*unavailable/);
  assert.doesNotMatch(view.panel.textContent, /private fixture detail/);
  assert.equal(view.totals, null);
  assert.equal(view.panel.querySelector("dl").children.length, 0);

  answer = () => Response.json({ ...base, status: "degraded", errors: ["usage_unconfigured"], scope: null, totals: null });
  await view.tick(HOST_REFRESH_MS);
  assert.match(view.status, /unconfigured/);
  assert.equal(view.totals, null);

  for (const bad of [
    () => Response.json(report(7)),
    () => Response.json({ ...base, totals: { ...base.totals, providerCost: "0" } }),
    () => Response.json({ error: "private fixture detail" }, { status: 503 }),
  ]) {
    answer = bad;
    await view.tick(HOST_REFRESH_MS);
    assert.match(view.status, /Degraded.*unavailable/);
    assert.equal(view.totals, null);
    assert.doesNotMatch(view.panel.textContent, /private fixture detail/);
  }
  answer = () => Response.json(report(1));
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.totals.Requests, "12");
});

test("rapid window changes, hiding and page exit abort reads and fence late totals", async t => {
  const replies = [];
  const view = await mountDesk(t, () => {
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  });
  view.toggle();
  await view.tick();
  view.choose(7);
  view.choose(30);
  assert.equal(view.calls[0].signal.aborted, true);
  await view.tick();
  assert.equal(view.calls.length, 1);
  replies[0].resolve(Response.json(report(1)));
  await settle();
  assert.equal(view.totals, null);
  await view.tick();
  assert.deepEqual(view.calls.map(call => call.days), [1, 30]);

  view.visibility("hidden");
  assert.equal(view.calls[1].signal.aborted, true);
  replies[1].resolve(Response.json(report(30)));
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.totals, null);
  assert.equal(view.calls.length, 2);
  view.visibility("visible");
  await view.tick();
  assert.equal(view.calls[2].days, 30);
  replies[2].resolve(Response.json(report(30)));
  await settle();
  assert.equal(view.totals.Requests, "12");

  await view.tick(HOST_REFRESH_MS);
  view.events.get("pagehide")({ persisted: true });
  assert.equal(view.calls[3].signal.aborted, true);
  assert.equal(view.totals, null);
  replies[3].resolve(Response.json(report(30)));
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.calls.length, 4);
  view.events.get("pageshow")({ persisted: true });
  await settle();
  await view.tick();
  assert.equal(view.calls[4].days, 30);
  replies[4].resolve(Response.json(report(30)));
  await settle();
  assert.equal(view.totals.Requests, "12");
});

test("a mismatched environment is revalidated before ROI totals can be published", async t => {
  const view = await mountDesk(t, days => Response.json(report(days, {
    environmentId: days === 7 ? "replacement" : "fixture",
    scope: days === 7 ? "/projects/do-not-publish" : "/projects/fixture",
  })));
  view.toggle();
  await view.tick();
  assert.equal(view.totals.Requests, "12");

  view.switchEnvironment("replacement");
  view.choose(7);
  await view.tick();
  assert.equal(view.bootstraps, 2);
  assert.equal(view.panel.hidden, true);
  assert.equal(view.totals, null);
  assert.doesNotMatch(view.panel.textContent, /do-not-publish/);
  view.toggle();
  assert.equal(view.select.value, "1");
});

for (const status of [401, 403]) test(`ROI retires owner data on HTTP ${status}`, async t => {
  let allowed = true;
  const view = await mountDesk(t, days => allowed
    ? Response.json(report(days))
    : Response.json({ error: "private fixture detail" }, { status }));
  view.toggle();
  await view.tick();
  assert.equal(view.totals.Requests, "12");
  allowed = false;
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.elements.get("#desk-strip").hidden, true);
  assert.equal(view.panel.hidden, true);
  assert.equal(view.totals, null);
  assert.equal(view.elements.get("#workspace").querySelector("iframe"), null);
  assert.match(view.elements.get("#content").textContent,
    status === 401 ? /Connect to your desk/ : /Owner desk access required/);
  await view.tick(HOST_REFRESH_MS);
  assert.equal(view.calls.length, 2);
});

test("an unpaired Desk does not mount or request ROI", async t => {
  const view = await mountDesk(t, () => assert.fail("owner bootstrap required"), { paired: false });
  assert.equal(view.elements.get("#desk-strip").hidden, true);
  await view.tick(HOST_REFRESH_MS);
  assert.deepEqual(view.calls, []);
  assert.equal(view.select, null);
});
