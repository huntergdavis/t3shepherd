import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openAcknowledgementDirectory, readPrivateJson } from "../lib/gomodel-codex-operator.mjs";
import { normalizeSlug } from "../lib/gomodel-contract.mjs";
import { directoryAnchor, fileIdentity, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { codexDurablePurpose, openCodexCustody, prepareCustodiedCodexRelay } from "./gomodel-codex-custody.mjs";
import { runPrivateCodexOperator } from "./gomodel-codex-private-operator.mjs";

const sha256 = text => createHash("sha256").update(text).digest("hex");
const identity = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value);
function requirePlan(ok) {
  if (!ok) throw new Error("Isolated Codex plan refused");
}

function requireIsolatedLane(lane) {
  const db = new DatabaseSync(join(lane.base, "userdata/statev2.sqlite"), { readOnly: true });
  try {
    const projects = db.prepare("SELECT project_id FROM projection_projects WHERE archived_at IS NULL AND deleted_at IS NULL LIMIT 2").all();
    const threads = db.prepare(`SELECT thread_id, project_id FROM orchestration_v2_projection_threads
      WHERE archived_at IS NULL AND deleted_at IS NULL LIMIT 2`).all();
    requirePlan(projects.length === 1 && projects[0].project_id === lane.project && threads.length === 1 &&
      threads[0].project_id === lane.project && threads[0].thread_id === lane.threadId);
  } finally { db.close(); }
}

export async function readIsolatedCodexPlan(base, planSha256, purpose = "codex-isolated-operator") {
  requirePlan(isAbsolute(base) && base === await realpath(base) && /^[a-f0-9]{64}$/u.test(planSha256));
  const directory = await openAcknowledgementDirectory(base);
  let plan;
  try {
    plan = await readPrivateJson(join(directoryAnchor(directory), "plan.json"), 128 * 1024);
    const lane = plan?.lane;
    requirePlan(plan?.version === 1 && plan.purpose === purpose &&
      plan.host === hostname() && plan.uid === process.getuid() &&
      plan.baseIdentity === fileIdentity(await directory.stat({ bigint: true })) &&
      sha256(JSON.stringify(plan)) === planSha256 && lane?.base === base &&
      lane.cwd === join(base, "project") && lane.project === "t3shepherd" &&
      normalizeSlug(lane.role) === lane.role && !["shared", "unassigned"].includes(lane.role) &&
      identity(lane.environmentId) && identity(lane.threadId) && identity(plan.window?.epoch));
  } finally { await directory.close(); }
  return plan;
}

export async function applyIsolatedCodex(base, planSha256, {
  signal, custody, startNative, verifyChild, verifyGroupExited, durable = false,
} = {}) {
  requirePlan(!durable || custody);
  const plan = await readIsolatedCodexPlan(base, planSha256, durable ? codexDurablePurpose : undefined);
  stageWindow(plan.window, Date.now, signal).check();
  requireIsolatedLane(plan.lane);
  const peer = custody ?? await openCodexCustody(plan.custody);
  let prepared;
  try {
    prepared = await prepareCustodiedCodexRelay(plan, planSha256, peer);
    return await runPrivateCodexOperator(plan, {
      planSha256, acquireRelay: prepared.acquireRelay, closeUnacquiredRelay: prepared.close,
      signal, startNative, verifyChild, verifyGroupExited, durable,
      ...(durable && { checkIsolatedLane: () => requireIsolatedLane(plan.lane) }),
    });
  } finally {
    try {
      if (prepared && await prepared.close() !== true) throw new Error("Isolated Codex relay teardown unverified");
    } finally { await peer.close?.(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, base, planSha256, ...extra] = process.argv.slice(2);
  if (mode !== "apply" || !base || !planSha256 || extra.length) {
    process.stderr.write("Usage: node gomodel-codex-isolated-operator.mjs apply BASE PLAN_SHA256\n");
    process.exitCode = 2;
  } else {
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      const accounting = await applyIsolatedCodex(base, planSha256, { signal: stop.signal });
      process.stdout.write(JSON.stringify({ result: "accounted-and-restored", planSha256, accounting }) + "\n");
    } catch {
      process.stderr.write("Isolated Codex apply ended without verified accounting and restore. Retain the private receipts.\n");
      process.exitCode = 1;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }
}
