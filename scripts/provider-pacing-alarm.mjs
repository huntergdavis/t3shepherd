#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadPacingEnv } from "../lib/pacing-env.mjs";
import { readProviderPacing } from "../lib/provider-pacing.mjs";
import { runProviderAlarm } from "../lib/provider-alarm.mjs";

// Provider usage alarm (#420): `node scripts/provider-pacing-alarm.mjs [--dry-run]`.
// Reads the pacing report and the gateway's 429 refusals, then tells the VP
// thread once per state change through `t3 thread send`. Settings come from the
// pacing env file (lib/pacing-env.mjs). --dry-run prints what would be sent and
// saves nothing. Exit 0: done (sent or nothing changed); 1: delivery failed;
// 2: usage or not configured.

export async function main(args, env = loadPacingEnv(process.env), dependencies = {}) {
  if (args.includes("--help") || args.some(arg => arg !== "--dry-run")) {
    console.log("Usage: node scripts/provider-pacing-alarm.mjs [--dry-run]");
    return args.includes("--help") ? 0 : 2;
  }
  const dryRun = args.includes("--dry-run");
  const result = await runProviderAlarm({
    env, deliver: !dryRun, readPacing: () => readProviderPacing({ env }), ...dependencies,
  });
  if (!result.configured) {
    console.error("provider-pacing-alarm: " + result.reason);
    return 2;
  }
  for (const report of result.reports ?? []) console.log(report);
  for (const { service, conditions, since } of result.held ?? [])
    console.log(`Held (#420): ${service} ${conditions.join(", ")} after a failed read since ${since}; reported only if it persists for 5 minutes.`);
  if (!result.changes.length) {
    console.log("No alarm state change.");
    return 0;
  }
  console.log(result.message);
  if (dryRun) return 0;
  if (!result.delivered) {
    console.error("provider-pacing-alarm: delivery to the VP thread failed; state not saved, will retry.");
    return 1;
  }
  console.log("Delivered to the VP thread.");
  return 0;
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
