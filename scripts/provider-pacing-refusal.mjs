#!/usr/bin/env node
import { readFile as readTextFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadPacingEnv } from "../lib/pacing-env.mjs";
import { pacingServiceNames } from "../lib/provider-pacing.mjs";
import { captureQuotaRefusal, clearQuotaRefusal, parseQuotaRefusal, readQuotaRefusalEvents, recordQuotaRefusal } from "../lib/quota-refusals.mjs";

// Record an agent quota refusal (#431):
//   node scripts/provider-pacing-refusal.mjs --service SERVICE
//     (--message TEXT [--observed-at ISO-Z] | --resets-at ISO-Z)
//   node scripts/provider-pacing-refusal.mjs capture --service SERVICE
//     (--message TEXT | --message-file PATH | --stdin) [--observed-at ISO-Z]
//   node scripts/provider-pacing-refusal.mjs clear SERVICE --reason TEXT
// The service is capped in pacing until the reset, and the alarm reports it.
// Only the "Resets in ..." fragment of the message is stored. `capture` reads
// raw agent output and records only when a quota refusal is found (exit 0 with
// "no quota refusal captured" otherwise), so it is safe to run automatically.
// `clear` is run by the VP or owner only (procedural rule; not authenticated)
// and appends an audited clear row that ends the service's current refusals.
// Exit 0: recorded; 1: write failed; 2: usage.

const usage = "Usage: node scripts/provider-pacing-refusal.mjs --service SERVICE (--message TEXT [--observed-at ISO-Z] | --resets-at ISO-Z)\n" +
  "       node scripts/provider-pacing-refusal.mjs capture --service SERVICE (--message TEXT | --message-file PATH | --stdin) [--observed-at ISO-Z]\n" +
  "       node scripts/provider-pacing-refusal.mjs clear SERVICE --reason TEXT   (VP or owner only)";
const isoZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
const validTime = value => isoZ.test(value) && Number.isFinite(Date.parse(value));
// Accept an ISO UTC time or an epoch (ms or s) for a reset.
const normalizeReset = value => {
  const trimmed = String(value ?? "").trim();
  if (/^\d{10,13}$/.test(trimmed)) {
    const raw = Number(trimmed);
    const ms = raw < 1e12 ? raw * 1000 : raw;
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  }
  if (isoZ.test(trimmed) && Number.isFinite(Date.parse(trimmed))) return new Date(Date.parse(trimmed)).toISOString();
  return null;
};

async function clear(args, env, nowMs) {
  const [service, flag, reason, ...rest] = args;
  if (flag !== "--reason" || !reason?.trim() || rest.length) {
    console.error(usage);
    return 2;
  }
  if (!pacingServiceNames().includes(service)) {
    console.error("provider-pacing-refusal: SERVICE must be one of " + pacingServiceNames().join(", ") + ".");
    return 2;
  }
  try {
    const row = await clearQuotaRefusal(env.PROVIDER_PACING_REFUSALS, { service, reason }, nowMs);
    console.log(service + " quota refusals cleared at " + row.clearedAt + ": " + row.reason);
    return 0;
  } catch (error) {
    console.error("provider-pacing-refusal: " + error.message);
    return 1;
  }
}

async function capture(args, env, nowMs) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (key === "--stdin") { options.stdin = "true"; continue; }
    const value = args[index + 1];
    if (!["--service", "--message", "--message-file", "--observed-at", "--remaining", "--limit"].includes(key) || value == null) {
      console.error(usage);
      return 2;
    }
    options[key.slice(2)] = value;
    index++;
  }
  if (!pacingServiceNames().includes(options.service)) {
    console.error("provider-pacing-refusal: --service must be one of " + pacingServiceNames().join(", ") + ".");
    return 2;
  }
  if (options.remaining != null && !Number.isFinite(Number(options.remaining))) {
    console.error("provider-pacing-refusal: --remaining must be a number.\n" + usage);
    return 2;
  }
  if (options.limit != null && !Number.isFinite(Number(options.limit))) {
    console.error("provider-pacing-refusal: --limit must be a number.\n" + usage);
    return 2;
  }
  if (options["observed-at"] && !validTime(options["observed-at"])) {
    console.error("provider-pacing-refusal: times must be valid ISO UTC with Z, e.g. 2026-12-16T15:00:00Z.\n" + usage);
    return 2;
  }
  if (options.remaining != null && !Number.isFinite(Number(options.remaining))) {
    console.error("provider-pacing-refusal: --remaining must be a number.\n" + usage);
    return 2;
  }
  if (options.limit != null && !Number.isFinite(Number(options.limit))) {
    console.error("provider-pacing-refusal: --limit must be a number.\n" + usage);
    return 2;
  }
  let message;
  try {
    if (options["message-file"] === "-" || options.stdin === "true" || options.message === "-") {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      message = Buffer.concat(chunks).toString("utf8");
    } else if (options["message-file"]) {
      message = await readTextFile(options["message-file"], "utf8");
    } else message = options.message ?? null;
  } catch (error) {
    console.error("provider-pacing-refusal: " + error.message);
    return 1;
  }
  if (message == null) { console.error(usage); return 2; }
  try {
    const kept = await captureQuotaRefusal(env.PROVIDER_PACING_REFUSALS, {
      service: options.service, message, observedAt: options["observed-at"] ?? new Date(nowMs).toISOString(),
      ...(options.remaining != null ? { remaining: Number(options.remaining) } : {}),
      ...(options.limit != null ? { limit: Number(options.limit) } : {}),
    }, nowMs);
    if (kept === null) {
      console.log("no quota refusal captured for " + options.service);
      return 0;
    }
    if (kept === undefined) {
      console.log(options.service + " quota refusal recorded but already reads as ended by a clear.");
      return 0;
    }
    console.log(options.service + " capped by agent quota refusal until " + kept.resetsAt + ".");
    return 0;
  } catch (error) {
    console.error("provider-pacing-refusal: " + error.message);
    return 1;
  }
}

export async function main(args, env = loadPacingEnv(process.env), { now = Date.now } = {}) {
  if (args[0] === "clear") return clear(args.slice(1), env, now());
  if (args[0] === "capture") return capture(args.slice(1), env, now());
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!["--service", "--message", "--observed-at", "--resets-at", "--remaining", "--limit"].includes(key) || value == null) {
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
  if (options.remaining != null && !Number.isFinite(Number(options.remaining))) {
    console.error("provider-pacing-refusal: --remaining must be a number.\n" + usage);
    return 2;
  }
  if (options.limit != null && !Number.isFinite(Number(options.limit))) {
    console.error("provider-pacing-refusal: --limit must be a number.\n" + usage);
    return 2;
  }
  const observedAtMissingOrUnparseable = options["observed-at"] == null || !validTime(options["observed-at"]);
  if (observedAtMissingOrUnparseable) {
    try {
      const data = await readQuotaRefusalEvents(env.PROVIDER_PACING_REFUSALS, nowMs);
      const effectiveObservedMs = validTime(options["observed-at"]) ? Date.parse(options["observed-at"]) : nowMs;
      if (Array.isArray(data?.clears) && data.clears.some(clear => clear?.service === options.service && validTime(clear.clearedAt) && Date.parse(clear.clearedAt) >= effectiveObservedMs)) {
        console.error("provider-pacing-refusal: warning: " + options.service + " refusal has no observedAt (or an unparseable one) and an existing clear will make it read as ended; pass --observed-at.");
      }
    } catch {}
  }
  if (options["observed-at"] && !validTime(options["observed-at"]) || options["resets-at"] && !normalizeReset(options["resets-at"])) {
    console.error("provider-pacing-refusal: times must be valid ISO UTC with Z, e.g. 2026-12-16T15:00:00Z.\n" + usage);
    return 2;
  }
  const observedAt = options["observed-at"] ?? new Date(nowMs).toISOString();
  let record;
  if (options["resets-at"]) {
    const resetsAt = normalizeReset(options["resets-at"]);
    record = { service: options.service, observedAt, resetsAt };
    if (options.remaining != null) record.remaining = Number(options.remaining);
    if (options.limit != null) record.limit = Number(options.limit);
  }
  else {
    const parsed = parseQuotaRefusal(options.message, Date.parse(observedAt));
    if (!parsed) {
      console.error("provider-pacing-refusal: no quota reset (\"Resets in ...\") found; pass --resets-at.\n" + usage);
      return 2;
    }
    record = { service: options.service, observedAt, ...parsed };
  }
  if (Date.parse(record.resetsAt) <= nowMs) {
    console.error("provider-pacing-refusal: the reset " + record.resetsAt + " is not in the future; check --observed-at or --resets-at.");
    return 2;
  }
  try {
    const kept = await recordQuotaRefusal(env.PROVIDER_PACING_REFUSALS, record, nowMs);
    if (kept) {
      console.log(options.service + " capped by agent quota refusal until " + kept.resetsAt + ".");
    } else {
      console.log(options.service + " quota refusal recorded but already reads as ended by a clear.");
    }
    return 0;
  } catch (error) {
    console.error("provider-pacing-refusal: " + error.message);
    return 1;
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
