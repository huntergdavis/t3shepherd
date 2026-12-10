import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDeskTime, pacingCardLines } from "../public/provider-pacing-card.js";

// #433. Desk pacing/reset times must carry explicit zones (ISO UTC Z, PST in
// parentheses per owner [explicit-time-zones]) so the owner never reads a bare
// local-clock time. Synthetic timestamps only.

test("formatDeskTime shows ISO UTC Z with PST in parentheses", () => {
  // 2026-12-10T08:59:00Z is 00:59 PST (UTC-8, December) — the Claude weekly reset.
  assert.equal(formatDeskTime("2026-12-10T08:59:00Z"), "2026-12-10T08:59:00Z (00:59 PST)");
  // 5-hour reset example from the owner rule.
  assert.equal(formatDeskTime("2026-12-09T21:36:00Z"), "2026-12-09T21:36:00Z (13:36 PST)");
});

test("pacing card Checked line uses explicit zones, not locale-default toLocaleString", () => {
  const report = {
    checkedAt: "2026-12-09T16:00:00Z",
    recommendations: { MID: { service: "opencode-go" }, FRONTIER: { service: "codex" } },
    services: [
      { service: "opencode-go", label: "OpenCode Go", state: "reported", action: "under pace",
        stale: false, capped: false, ageMs: 30_000, binding: "weekly",
        primary: { window: "weekly", u: 0.2, h: 0.1 }, short: { u: 0.1 }, windows: [] },
    ],
  };
  const lines = pacingCardLines(report).map(line => line.text);
  const checked = lines.find(line => line.startsWith("Checked "));
  assert.equal(checked, "Checked 2026-12-09T16:00:00Z (08:00 PST)");
});
