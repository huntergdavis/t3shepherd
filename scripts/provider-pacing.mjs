#!/usr/bin/env node
import { readProviderPacing } from "../lib/provider-pacing.mjs";

// Read-only pacing report: `node scripts/provider-pacing.mjs [--json]`.
// Implements owner [provider-balancing] via model-tiers.md and the #420 fixes
// (every window paced, 30-minute staleness, capped services); routes nothing.
// Settings such as the Antigravity CLI come from the pacing env file
// (~/.config/t3shepherd/provider-pacing.env, see lib/pacing-env.mjs).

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
    const age = ms => ms == null ? "no time" : ms < 60_000 ? "<1m" : ms < 3_600_000 ? Math.round(ms / 60_000) + "m"
      : ms < 172_800_000 ? Math.round(ms / 3_600_000) + "h" : Math.round(ms / 86_400_000) + "d";
    console.log("Provider pacing · checked " + report.checkedAt + " · reserve " +
      Math.round(report.policy.reserve * 100) + "% · stale after " + Math.round(report.policy.staleAfterMs / 60000) +
      " min · " + report.policy.source);
    console.log("-------------------------------------------------------------------------------------------------------");
    const header = ["SERVICE".padEnd(27), "BINDING".padEnd(8), "u".padStart(5), "e".padStart(5),
      "T".padStart(5), "h".padStart(6), "5H".padStart(6), "AGE".padStart(6), "ACTION"];
    console.log(header.join(" "));
    for (const service of report.services) {
      const primary = service.primary;
      const others = (service.windows ?? []).filter(window => window !== primary && window.name !== primary?.name)
        .map(window => window.name + " " + percent(window.u) + " h " + headroom(window.h));
      const notes = [
        ...(service.state !== "reported" && service.reason ? [service.reason] : []),
        ...(service.stale ? ["STALE: " + service.staleReason] : []),
        ...(service.sourceKind === "rollout-fallback" ? ["Codex rollout fallback (" + service.fallbackReason + ")"] : []),
        ...(others.length ? ["also " + others.join(", ")] : []),
      ];
      console.log([
        service.label.padEnd(27),
        (service.binding ?? primary?.window ?? "-").padEnd(8),
        percent(primary?.u).padStart(5),
        percent(primary?.e).padStart(5),
        percent(primary?.T).padStart(5),
        headroom(primary?.h).padStart(6),
        percent(service.short?.u).padStart(6),
        (service.state === "reported" ? age(service.ageMs) : "-").padStart(6),
        service.action + (notes.length ? " · " + notes.join(" · ") : ""),
      ].join(" "));
    }
    console.log("-------------------------------------------------------------------------------------------------------");
    for (const tier of ["FREE", "MID", "FRONTIER"]) {
      const pick = report.recommendations[tier];
      console.log(tier + ": " + (pick.service ?? "none eligible") +
        (pick.h != null ? " (h " + headroom(pick.h) + ")" : "") +
        (pick.freeFirst ? " · free models first" : "") +
        (pick.reason ? " · " + pick.reason : ""));
    }
    console.log("Unknown is not zero; stale, capped and reserve-only services are never recommended. Reserve-only services need a " +
      "VP/owner-flagged spike, except that the final 24 h before a long window resets may use it up to 100% (5-hour windows still block at 85%). Role moves use hysteresis " + report.policy.hysteresis + " at idle moments (coordinator decision).");
  }
  if (!report.services.some(service => service.state === "reported")) process.exitCode = 1;
}
