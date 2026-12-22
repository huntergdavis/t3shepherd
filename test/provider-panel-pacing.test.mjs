import test from "node:test";
import assert from "node:assert/strict";
import { providerRenderer } from "../public/provider-panel.js";
import { formatDeskTime } from "../public/provider-pacing-card.js";

function makeNode(tag) {
  return {
    tag,
    className: "",
    textContent: "",
    children: [],
    attrs: new Map(),
    href: undefined,
    target: undefined,
    rel: undefined,
    replaceChildren(...nodes) { this.children = nodes; },
    append(...nodes) { this.children.push(...nodes); },
    setAttribute(name, value) { this.attrs.set(name, value); },
  };
}

function installDocument() {
  const previous = globalThis.document;
  globalThis.document = { createElement(tag) { return makeNode(tag); } };
  return () => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  };
}

function texts(node) {
  const out = [];
  const walk = (n) => {
    if (!n) return;
    if (typeof n.textContent === "string" && (!n.children || n.children.length === 0)) out.push(n.textContent);
    for (const c of n.children || []) walk(c);
  };
  walk(node);
  return out;
}

function boxTexts(target, name) {
  const grid = target.children[0];
  const box = grid.children.find((c) => c.children[0]?.textContent === name);
  return texts(box);
}

function progressNode(target, name) {
  const grid = target.children[0];
  const box = grid.children.find((c) => c.children[0]?.textContent === name);
  return box.children.find((c) => c.tag === "progress");
}

const NOW = Date.parse("2026-01-01T00:00:00Z");
const PACING = { services: [
  { service: "codex", state: "reported", stale: false, ageMs: 120_000,
    windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }],
    short: { u: 0.04, resetsAt: "2099-01-01T00:05:00Z" } },
  { service: "claude", state: "reported", stale: false, ageMs: 120_000,
    windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-01-01T00:05:00Z" }],
    short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
] };

function renderPanel({ config, pacing = null, now = NOW }) {
  const restore = installDocument();
  try {
    const target = makeNode("div");
    const r = providerRenderer(target, { now });
    if (config !== undefined) r.config(config);
    if (pacing !== undefined) r.pacing(pacing);
    return { claude: boxTexts(target, "Claude"), codex: boxTexts(target, "Codex"), openrouter: boxTexts(target, "OpenRouter") };
  } finally {
    restore();
  }
}

test("panel: T3 reading wins over pacing", () => {
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20, label: "5-hour", resetsAt: "2099-01-01T00:05:00Z" },
      { kind: "weekly", usedPercent: 35, label: "Weekly", resetsAt: "2099-01-01T00:05:00Z" },
    ] } },
    { driver: "claudeAgent", usageLimits: { windows: [
      { id: "five_hour", windowDurationMins: 300, usedPercent: 10, label: "5-hour", resetsAt: "2099-01-01T00:05:00Z" },
      { id: "seven_day", kind: "weekly", usedPercent: 25, label: "Weekly", resetsAt: "2099-01-01T00:05:00Z" },
    ] } },
  ] };
  const { claude, codex } = renderPanel({ config, pacing: PACING });
  // Claude keeps both T3 windows.
  assert.ok(claude.some(t => t.includes("5-hour") && t.includes("10%")));
  assert.ok(claude.some(t => t.includes("Weekly") && t.includes("25%")));
  // Codex shows T3 weekly only (5h removed).
  assert.ok(codex.some(t => t.includes("Weekly") && t.includes("35%")));
  assert.ok(!codex.some(t => /5[- ]?hour/i.test(t)));
  // No pacing label/age injected.
  assert.ok(!claude.some(t => /pacing/i.test(t)));
  assert.ok(!codex.some(t => /pacing/i.test(t)));
});

test("panel: T3 unavailable shows pacing (Claude both windows, Codex weekly only)", () => {
  const config = { providers: [
    { driver: "codex", enabled: false, usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20, label: "5-hour" }, { kind: "weekly", usedPercent: 35, label: "Weekly" },
    ] } },
    { driver: "claudeAgent", usageLimits: { unavailable: { reason: "probeFailed" }, windows: [] } },
  ] };
  const { claude, codex } = renderPanel({ config, pacing: PACING });
  // Claude gets pacing 5h and weekly.
  assert.deepEqual(claude.filter(t => t.includes("% used")), ["5-hour: 10% used · resets 2099-01-01T00:05:00Z (16:05 PST)", "Weekly: 81% used · resets 2099-01-01T00:05:00Z (16:05 PST)"]);
  // Codex gets pacing weekly only (no 5h).
  assert.deepEqual(codex.filter(t => t.includes("% used")), ["Weekly: 16% used · resets 2099-01-01T00:05:00Z (16:05 PST)"]);
  // No added label/caption.
  assert.ok(!claude.some(t => /pacing/i.test(t)));
  assert.ok(!codex.some(t => /pacing/i.test(t)));
});

test("panel: both T3 and pacing unavailable keeps existing behaviour", () => {
  const config = { providers: [
    { driver: "codex", enabled: false },
    { driver: "claudeAgent", usageLimits: { unavailable: { reason: "probeFailed" }, windows: [] } },
  ] };
  const pacing = { services: [
    { service: "codex", state: "unavailable", reason: "missing" },
    { service: "claude", state: "unavailable", reason: "missing" },
  ] };
  const { claude, codex } = renderPanel({ config, pacing });
  // Existing unavailable behaviour preserved.
  assert.ok(claude.some(t => t.includes("probeFailed")));
  assert.ok(codex.some(t => t.includes("Reset credits and usage windows unavailable")));
  assert.ok(!claude.some(t => t.includes("% used")));
  assert.ok(!codex.some(t => t.includes("% used")));
  assert.ok(!claude.some(t => /pacing/i.test(t)));
});

test("panel: stale pacing shows age", () => {
  const config = { providers: [
    { driver: "codex", enabled: false },
    { driver: "claudeAgent", enabled: false },
  ] };
  const pacing = { services: [
    { service: "codex", state: "reported", stale: true, ageMs: 45 * 60_000,
      staleReason: "older than 30 minutes",
      windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.04, resetsAt: "2099-01-01T00:05:00Z" } },
    { service: "claude", state: "reported", stale: true, ageMs: 90 * 60_000,
      staleReason: "older than 30 minutes",
      windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const { claude, codex } = renderPanel({ config, pacing });
  assert.deepEqual(codex.filter(t => t.includes("% used")), ["Weekly: 16% used · resets 2099-01-01T00:05:00Z (16:05 PST)"]);
  assert.deepEqual(claude.filter(t => t.includes("% used")), ["5-hour: 10% used · resets 2099-01-01T00:05:00Z (16:05 PST)", "Weekly: 81% used · resets 2099-01-01T00:05:00Z (16:05 PST)"]);
  assert.ok(!codex.some(t => /pacing, pi/i.test(t)));
  assert.ok(!claude.some(t => /pacing, pi/i.test(t)));
});

test("panel: Codex weekly-only when T3 present (5h removed, no placeholder)", () => {
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20, label: "5-hour", resetsAt: "2099-01-01T00:05:00Z" },
      { kind: "weekly", usedPercent: 35, label: "Weekly", resetsAt: "2099-01-01T00:05:00Z" },
    ] } },
  ] };
  const { codex } = renderPanel({ config, pacing: null });
  assert.ok(codex.some(t => t.includes("Weekly") && t.includes("35%")));
  assert.ok(!codex.some(t => /5[- ]?hour|5h/i.test(t)));
  assert.ok(!codex.some(t => /—/.test(t))); // no dash placeholder for 5h
});

test("panel: Claude keeps both windows", () => {
  const config = { providers: [
    { driver: "claudeAgent", usageLimits: { windows: [
      { id: "five_hour", windowDurationMins: 300, usedPercent: 10, label: "5-hour", resetsAt: "2099-01-01T00:05:00Z" },
      { id: "seven_day", kind: "weekly", usedPercent: 25, label: "Weekly", resetsAt: "2099-01-01T00:05:00Z" },
    ] } },
  ] };
  const { claude } = renderPanel({ config, pacing: null });
  assert.ok(claude.some(t => t.includes("5-hour") && t.includes("10%")));
  assert.ok(claude.some(t => t.includes("Weekly") && t.includes("25%")));
});

test("panel: pacing fallback reports service observedAt as last checked", () => {
  const config = { providers: [
    { driver: "codex", enabled: false },
    { driver: "claudeAgent", enabled: false },
  ] };
  const observedAt = "2025-12-31T23:59:00Z";
  const pacing = { services: [
    { service: "codex", state: "reported", stale: false, observedAt,
      windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }] },
    { service: "claude", state: "reported", stale: false, observedAt,
      windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const { claude, codex } = renderPanel({ config, pacing });
  assert.ok(claude.some(t => t.includes("Checked " + formatDeskTime(observedAt))));
  assert.ok(codex.some(t => t.includes("Checked " + formatDeskTime(observedAt))));
});

test("panel: pacing fallback shows distinct 5h and weekly resets", () => {
  const config = { providers: [
    { driver: "claudeAgent", enabled: false },
  ] };
  const pacing = { services: [
    { service: "claude", state: "reported", stale: false, observedAt: "2025-12-31T23:59:00Z",
      windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-02-02T00:00:00Z" }],
      short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const { claude } = renderPanel({ config, pacing });
  assert.ok(claude.some(t => t.includes("5-hour") && t.includes("2099-01-01")));
  assert.ok(claude.some(t => t.includes("Weekly") && t.includes("2099-02-02")));
});

test("panel: stale pacing still reports last checked", () => {
  const config = { providers: [
    { driver: "claudeAgent", enabled: false },
  ] };
  const observedAt = "2025-12-31T23:00:00Z";
  const pacing = { services: [
    { service: "claude", state: "reported", stale: true, observedAt,
      windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const { claude } = renderPanel({ config, pacing });
  assert.ok(claude.some(t => t.includes("Checked " + formatDeskTime(observedAt))));
});

test("panel: Codex balance zero survives rerenders", () => {
  const restore = installDocument();
  try {
    const target = makeNode("div");
    const r = providerRenderer(target, { now: NOW });
    r.config({ providers: [{ driver: "codex", enabled: false }] });
    r.codex({ state: "balance", balance: "0", observedAt: "2025-12-31T23:59:00Z", validUntil: "2099-01-01T00:00:00Z" });
    r.pacing({ services: [{ service: "codex", state: "reported", stale: false, observedAt: "2025-12-31T23:59:00Z", windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }] }] });
    const codex = boxTexts(target, "Codex");
    assert.ok(codex.some(t => t.includes("Codex credit balance: 0 credits")));
  } finally { restore(); }
});

test("panel: OpenRouter reported shows bar, counts, percent and reset", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 58, observedAt: "2026-01-01T00:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const restore = installDocument();
  try {
    const target = makeNode("div");
    const r = providerRenderer(target, { now: NOW });
    r.pacing(pacing);
    const bar = progressNode(target, "OpenRouter");
    assert.ok(bar, "progress bar present");
    assert.equal(bar.attrs.get("max"), "100");
    assert.equal(bar.attrs.get("value"), "42");
    assert.equal(bar.attrs.get("aria-label"), "OpenRouter Free daily usage");
    const openrouter = boxTexts(target, "OpenRouter");
    assert.ok(openrouter.some(t => t.includes("42 of 100 daily requests · 58 remaining")));
    assert.ok(openrouter.some(t => t.includes("42.00% used")));
    assert.ok(openrouter.some(t => t.includes("Resets 2026-01-02T00:00:00Z")));
    assert.ok(openrouter.some(t => t.includes("under pace")));
    assert.ok(openrouter.every(t => !t.includes("OpenRouter Free:")));
    assert.ok(openrouter.every(t => !t.includes("Daily:")));
    assert.ok(!openrouter.some(t => t.includes("unavailable")));
  } finally { restore(); }
});

test("panel: OpenRouter zero used is not shown as exhaustion", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 0, limit: 100, remaining: 100, observedAt: "2026-01-01T00:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("0 of 100 daily requests · 100 remaining")));
  assert.ok(openrouter.some(t => t.includes("0.00% used")));
  assert.ok(!openrouter.some(t => t.includes("capped")));
  assert.ok(!openrouter.some(t => t.includes("exhausted")));
});

test("panel: OpenRouter fully used remains valid unless refusal", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 100, limit: 100, remaining: 0, observedAt: "2026-01-01T00:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 1 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("100 of 100 daily requests · 0 remaining")));
  assert.ok(openrouter.some(t => t.includes("100.00% used")));
  assert.ok(!openrouter.some(t => t.includes("capped")));
});

test("panel: OpenRouter active quota refusal shows capped, not positive availability", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: true,
    used: 100, limit: 100, remaining: 0, observedAt: "2026-01-01T00:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 1 },
    quotaRefusal: { resetsAt: "2026-01-02T00:00:00Z" },
    eligible: false, action: "capped (quota refusal)" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
  assert.ok(openrouter.every(t => !t.includes("% used")));
  assert.ok(openrouter.some(t => t.includes("capped (quota refusal)")));
});

test("panel: OpenRouter unknown/missing service shows unavailable", () => {
  const pacing = { services: [
    { service: "codex", state: "reported", stale: false, windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }] },
  ] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter reader unavailable shows muted", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "unavailable",
    reason: "OpenRouter free daily request count unavailable or invalid." }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter stale suppresses counts and bar", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: true, capped: false,
    used: 30, limit: 100, remaining: 70, observedAt: "2025-12-31T00:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0.3 },
    staleReason: "older than 30 minutes", eligible: false, action: "stale reading" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("stale reading")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
  assert.ok(openrouter.every(t => !t.includes("% used")));
});

test("panel: OpenRouter prior-day observedAt suppresses counts", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 58, observedAt: "2025-12-31T12:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter future observedAt suppresses counts", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 58, observedAt: "2026-01-01T01:00:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter older-than-30-min observedAt suppresses counts", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 58, observedAt: "2025-12-31T23:15:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter invalid counts suppress counts", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 10, observedAt: "2026-01-01T00:15:00Z",
    primary: { window: "daily", resetsAt: "2026-01-02T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter non-daily primary window suppresses counts", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 58, observedAt: "2026-01-01T00:15:00Z",
    primary: { window: "weekly", resetsAt: "2026-01-08T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});

test("panel: OpenRouter elapsed reset suppresses counts", () => {
  const pacing = { services: [{ service: "openrouter-free", state: "reported", stale: false, capped: false,
    used: 42, limit: 100, remaining: 58, observedAt: "2026-01-01T00:15:00Z",
    primary: { window: "daily", resetsAt: "2025-12-31T00:00:00Z", u: 0.42 },
    eligible: true, action: "under pace" }] };
  const { openrouter } = renderPanel({ pacing, now: NOW });
  assert.ok(openrouter.some(t => t.includes("OpenRouter Free usage unavailable.")));
  assert.ok(openrouter.every(t => !t.includes("daily requests")));
});
