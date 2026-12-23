#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadPacingEnv } from "../lib/pacing-env.mjs";
import { readProviderPacing } from "../lib/provider-pacing.mjs";
import { RESEND_DELAY_MS, SEND_UNKNOWN, runProviderAlarm } from "../lib/provider-alarm.mjs";

// Provider usage alarm (#420): `node scripts/provider-pacing-alarm.mjs [--dry-run]`.
// Reads the pacing report and the gateway's 429 refusals, then tells the VP
// thread once per state change through `t3 thread send`. Settings come from the
// pacing env file (lib/pacing-env.mjs). --dry-run prints what would be sent and
// saves nothing. A timed-out or killed send is UNKNOWN: it is saved, not retried
// at once, and resent exactly once after RESEND_DELAY_MS. Exit 0: done (sent,
// unknown with a resend scheduled, or nothing changed); 1: a definite delivery
// failure (state not saved, retried next run); 2: usage or not configured.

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
  if (result.resendPending) {
    console.error("provider-pacing-alarm: one resend of an unknown delivery is due at " +
      new Date(result.resendAt).toISOString() + "; no new alarm is sent before it.");
    return 0;
  }
  if (!result.changes.length) {
    console.log("No alarm state change.");
    return 0;
  }
  console.log(result.message);
  if (dryRun) return 0;
  if (result.resend) {
    // The single delayed resend ran; whatever its outcome, there is no retry.
    if (!result.delivered) console.error("provider-pacing-alarm: the one resend did not confirm delivery; no further retry.");
    else console.log("Resent to the VP thread.");
    return 0;
  }
  if (result.outcome === SEND_UNKNOWN) {
    console.error("provider-pacing-alarm: delivery unknown (timeout or kill); no immediate retry, one resend at " +
      new Date(result.resendAt).toISOString() + " (" + RESEND_DELAY_MS / 60000 + " minutes).");
    return 0;
  }
  if (!result.delivered) {
    console.error("provider-pacing-alarm: delivery to the VP thread failed; state not saved, will retry.");
    return 1;
  }
  console.log("Delivered to the VP thread.");
  return 0;
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
