import assert from "node:assert/strict";
import { test } from "node:test";
import { pacingCardLines } from "../public/provider-pacing-card.js";

test("#401: a stale 5h reading is distinguished from a missing one in the pacing card", () => {
  const report = {
    failed: false, unavailable: false,
    services: [{
      state: "reported", label: "Codex", action: "under pace", stale: false, ageMs: 60000,
      primary: { window: "weekly", u: 0.2, h: 0.1, resetsAt: new Date(Date.now() + 86400000).toISOString() },
      short: { u: null, resetsAt: new Date(Date.now() - 1000).toISOString(), stale: true },
    }],
    recommendations: {},
  };
  const text = pacingCardLines(report).map(line => line.text).join("\n");
  assert.match(text, /5-hour stale/);
});
