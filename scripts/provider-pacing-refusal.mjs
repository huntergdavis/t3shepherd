#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadPacingEnv } from "../lib/pacing-env.mjs";
import { pacingServiceNames } from "../lib/provider-pacing.mjs";
import { parseQuotaRefusal, recordQuotaRefusal } from "../lib/quota-refusals.mjs";

// Record an agent quota refusal (#431):
//   node scripts/provider-pacing-refusal.mjs --service SERVICE
//     (--message TEXT [--observed-at ISO-Z] | --resets-at ISO-Z)
// The service is capped in pacing until the reset, and the alarm reports it.
// Only the "Resets in ..." fragment of the message is stored.
// Exit 0: recorded; 1: write failed; 2: usage.

const usage = "Usage: node scripts/provider-pacing-refusal.mjs --service SERVICE (--message TEXT [--observed-at ISO-Z] | --resets-at ISO-Z)";
const isoZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

export async function main(args, env = loadPacingEnv(process.env), { now = Date.now } = {}) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!["--service", "--message", "--observed-at", "--resets-at"].includes(key) || value == null) {
      console.error(usage);
      return 2;
    }
    options[key.slice(2)] = value;
  }
  const nowMs = now();
  if (!pacingServiceNames().includes(options.service)) {
    console.error("provider-pacing-refusal: --service must be one of " + pacingServiceNames().join(", ") + ".");
    return 2;
  }
  if (options["observed-at"] && !isoZ.test(options["observed-at"]) || options["resets-at"] && !isoZ.test(options["resets-at"])) {
    console.error("provider-pacing-refusal: times must be ISO UTC with Z, e.g. 2026-12-16T15:00:00Z.");
    return 2;
  }
  const observedAt = options["observed-at"] ?? new Date(nowMs).toISOString();
  let record;
  if (options["resets-at"]) record = { service: options.service, observedAt, resetsAt: new Date(Date.parse(options["resets-at"])).toISOString() };
  else {
    const parsed = parseQuotaRefusal(options.message, Date.parse(observedAt));
    if (!parsed) {
      console.error("provider-pacing-refusal: no quota reset (\"Resets in ...\") found; pass --resets-at.\n" + usage);
      return 2;
    }
    record = { service: options.service, observedAt, ...parsed };
  }
  try {
    const kept = await recordQuotaRefusal(env.PROVIDER_PACING_REFUSALS, record, nowMs);
    console.log(options.service + " capped by agent quota refusal until " + kept.resetsAt + ".");
    return 0;
  } catch (error) {
    console.error("provider-pacing-refusal: " + error.message);
    return 1;
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
