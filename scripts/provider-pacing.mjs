#!/usr/bin/env node
import { readProviderPacing } from "../lib/provider-pacing.mjs";

// Read-only pacing report: `node scripts/provider-pacing.mjs [--json]`.
// Implements owner [provider-balancing] via model-tiers.md; routes nothing.

const args = process.argv.slice(2);
if (args.includes("--help") || args.some(arg => arg !== "--json")) {
  console.log("Usage: node scripts/provider-pacing.mjs [--json]");
  process.exitCode = args.includes("--help") ? 0 : 2;
} else {
  const report = await readProviderPacing();
  if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    const percent = value => value == null ? "unknown" : Math.round(value * 100) + "%";
    const headroom = value => value == null ? "unknown" : (value >= 0 ? "+" : "") + value.toFixed(2);
    console.log("Provider pacing · checked " + report.checkedAt + " · reserve " +
      Math.round(report.policy.reserve * 100) + "% · " + report.policy.source);
    console.log("--------------------------------------------------------------------------------------------");
    const header = ["SERVICE".padEnd(27), "WINDOW".padEnd(8), "u".padStart(7), "e".padStart(7),
      "T".padStart(7), "h".padStart(8), "5H".padStart(8), "ACTION"];
    console.log(header.join(" "));
    for (const service of report.services) {
      const primary = service.primary;
      console.log([
        service.label.padEnd(27),
        (primary?.window ?? "-").padEnd(8),
        percent(primary?.u).padStart(7),
        percent(primary?.e).padStart(7),
        percent(primary?.T).padStart(7),
        headroom(primary?.h).padStart(8),
        percent(service.short?.u).padStart(8),
        service.action + (service.state !== "reported" && service.reason ? " · " + service.reason : ""),
      ].join(" "));
    }
    console.log("--------------------------------------------------------------------------------------------");
    for (const tier of ["FREE", "MID", "FRONTIER"]) {
      const pick = report.recommendations[tier];
      console.log(tier + ": " + (pick.service ?? "none eligible") +
        (pick.h != null ? " (h " + headroom(pick.h) + ")" : "") +
        (pick.freeFirst ? " · free models first" : "") +
        (pick.reason ? " · " + pick.reason : ""));
    }
    console.log("Unknown is not zero. Reserve-only services need a VP/owner-flagged spike. Role moves use hysteresis " +
      report.policy.hysteresis + " at idle moments (coordinator decision).");
  }
  if (!report.services.some(service => service.state === "reported")) process.exitCode = 1;
}