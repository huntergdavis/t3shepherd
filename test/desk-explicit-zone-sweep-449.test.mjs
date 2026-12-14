import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// #449 (+ #447 review comments): owner [explicit-time-zones] sweep. All desk
// time renderings named in the issue must route through formatDeskTime (ISO UTC
// Z, PST in parentheses) rather than bare toLocaleString/toLocaleTimeString.
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const providerPanel = readFileSync(new URL("../public/provider-panel.js", import.meta.url), "utf8");
const source = app + "\n" + providerPanel;

test("#449 desk time sites use formatDeskTime, not bare locale time strings", () => {
  const forbidden = [
    /new Date\(points\.at\(-1\)\.time\)\.toLocaleTimeString\(\)/,
    /new Date\(usage\.checkedAt\)\.toLocaleTimeString\(\)/,
    /new Date\(host\.disk\.sampledAt\)\.toLocaleTimeString\(\)/,
    /new Date\(host\.temperature\.sampledAt\)\.toLocaleTimeString\(\)/,
    /new Date\(key\.checkedAt\)\.toLocaleTimeString\(\)/,
    /new Date\(p\.workspaceDisk\.sampledAt\)\.toLocaleTimeString\(\)/,
    /new Date\(iso\)\.toLocaleString\(\)/, // question audit Asked/Answered
  ];
  for (const pattern of forbidden) {
    assert.doesNotMatch(source, pattern, `bare locale time remains: ${pattern}`);
  }

  // Each named site routes through formatDeskTime.
  for (const expr of [
    "formatDeskTime(points.at(-1).time)",
    "formatDeskTime(usage.checkedAt)",
    "formatDeskTime(host.disk.sampledAt)",
    "formatDeskTime(host.temperature.sampledAt)",
    "formatDeskTime(key.checkedAt)",
    "formatDeskTime(p.workspaceDisk.sampledAt)",
    "formatDeskTime(iso)",
  ]) {
    assert.match(source, new RegExp(expr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `missing ${expr}`);
  }
});
