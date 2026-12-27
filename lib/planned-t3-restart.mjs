// Planned T3 restart (#594, part of #576). Pure orchestration with every effect injected, so
// the whole flow is testable offline. The host adapters are in planned-t3-restart-host.mjs.
//
// Flow: pre-check (no running or waiting turn, Switch detached). After 30 minutes the restart goes
// ahead unless the Switch is known to be attached (an unknown probe does not hold it back). An
// attached Switch is waited for up to 60 minutes in total, then the run fails loud WITHOUT
// restarting, unless T3 memory is above 6.5 GiB, which restarts anyway.
// -> restart t3shepard-t3.service -> health (3 of 12 descriptor answers at 5 s)
// -> helpers reconnected (read-only state) -> exactly one message to the VP.
// No data migration, no backup, no rollback: a failed health check fails loud.
// Upgrade mode (only when T3_RESTART_UPGRADE_RUNTIME and _VERSION are set) replaces the restart,
// health and helper steps with lib/planned-t3-upgrade.mjs: backup, switch, checks, rollback.
import { quickCheckMessage, runUpgrade, upgradeMessageLines, upgradePolicy } from "./planned-t3-upgrade.mjs";

export const plannedRestartPolicy = Object.freeze({
  maxWaitMs: 30 * 60_000,
  maxSwitchWaitMs: 60 * 60_000,
  memoryOverrideBytes: 6.5 * 2 ** 30,
  pollMs: 60_000,
  startupWaitMs: 5 * 60_000,
  startupPollMs: 5_000,
  healthTries: 12,
  healthRequired: 3,
  healthIntervalMs: 5_000,
  // A full shell read takes 32-61 s live (limit 120 s), plus start, ticket and a 30 s reconnect backoff.
  helperWaitMs: 6 * 60_000,
  helperPollMs: 5_000,
  ...upgradePolicy,
});

export const exitCodes = Object.freeze({
  ok: 0, restartFailed: 1, notConfigured: 2, healthFailed: 3, helpersNotReconnected: 4,
  messageFailed: 5, vpUnresolved: 6, switchStillAttached: 7,
  // Upgrade mode: 8 the upgrade was not done (preflight failed, aborted before the switch, or
  // rolled back) and the old runtime is healthy; 9 rollback failed or T3 not healthy (loud).
  upgradeNotDone: 8, rollbackFailed: 9,
  // Upgraded, but the backup's quick_check (after the new T3 was up) did not pass.
  backupCheckFailed: 10,
});

const maxListed = 40;
const clean = (value, limit) => String(value ?? "").replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);

async function attempt(operation) {
  try { return { ok: true, value: await operation() }; } catch { return { ok: false }; }
}

export function describeThreads(threads) {
  const shown = threads.slice(0, maxListed).map(({ threadId, title, projectId }) =>
    clean(threadId, 80) + (title ? " (" + clean(title, 60) + ")" : "") + (projectId ? " [project " + clean(projectId, 80) + "]" : ""));
  return shown.join("; ") + (threads.length > maxListed ? "; and " + (threads.length - maxListed) + " more" : "");
}

const gib = bytes => (bytes / 2 ** 30).toFixed(1) + " GiB";
const isWaiting = thread => thread.state === "waiting";

export function buildRestartMessage(result) {
  const minutes = Math.round(result.waitedMs / 60_000);
  const skipped = result.restart === "skipped";
  const memory = result.memory?.known ? "T3 memory " + gib(result.memory.bytes) : "T3 memory unknown";
  const limit = gib(plannedRestartPolicy.memoryOverrideBytes);
  const lines = [
    "Planned T3 restart (#594, part of #576), " + result.startedAt + ": " + result.outcome + ".",
    skipped
      ? "T3 was NOT restarted: the Switch was still attached after " + minutes + " min. " + memory + " (limit " + limit + "). Nothing was cut off."
      : result.memoryOverride
        ? "The Switch was still attached after " + minutes + " min, but " + memory + " is above " + limit + ", so T3 was restarted anyway."
        : result.forced
          ? "Waited " + minutes + " min for an idle moment, then restarted anyway."
          : "Restarted after " + minutes + " min of waiting; nothing was running.",
  ];
  const label = skipped ? ", not cut off (" : " cut off (";
  if (result.cutOff.known) {
    const running = result.cutOff.threads.filter(thread => !isWaiting(thread));
    const waiting = result.cutOff.threads.filter(isWaiting);
    if (!running.length && !waiting.length) lines.push(skipped ? "Running turns: none." : "Turns cut off: none.");
    if (running.length) lines.push("Running turns" + label + running.length + "): " + describeThreads(running));
    if (waiting.length) lines.push("Waiting runs (approval or question cards)" + label + waiting.length + "): " + describeThreads(waiting));
  } else lines.push((skipped ? "Running turns: " : "Turns cut off: ") + "unknown, the running-turn state could not be read.");
  if (result.switchState === "unknown")
    lines.push("Switch state unknown: " + clean(result.switchReason || "the probe gave no answer", 120) + ".");
  else lines.push((skipped ? "Switch at the last check: " : "Switch at restart: ") + result.switchState + ".");
  if (result.restart === "failed") lines.push("The restart command failed. T3 may be down.");
  if (result.health) lines.push("Health: " + result.health.answered + " of " + result.health.tries + " checks answered" +
    (result.health.version ? ", version " + clean(result.health.version, 60) : "") + ".");
  if (result.helpers) lines.push("Helpers: " + result.helpers.map(({ name, ok, reason }) =>
    name + " " + (ok ? "reconnected" : "NOT reconnected (" + clean(reason, 80) + ")")).join("; ") + ".");
  if (result.upgrade) lines.push(...upgradeMessageLines(result.upgrade).map(line => clean(line, 600)));
  return (result.upgrade?.rehearsal ? "[REHEARSAL] " : "") + lines.join("\n");
}

export async function runPlannedRestart(deps, policy = plannedRestartPolicy) {
  const { now, sleep, readRunning, readSwitch, readMemory, readVersion, restart, unitFailed, helperStates, resolveVp, send, saveRecord } = deps;
  const startedMs = now();
  const result = {
    startedAt: new Date(startedMs).toISOString(), outcome: "OK", forced: false, waitedMs: 0,
    cutOff: { known: false, threads: [] }, switchState: "unknown", switchReason: "", memory: { known: false }, memoryOverride: false, restart: "done", health: null, helpers: null,
  };
  let code = exitCodes.ok;
  const fail = (outcome, next) => { if (code === exitCodes.ok) { code = next; result.outcome = outcome; } };

  // 1. Pre-check. The last read before the restart is the one recorded. Until the first deadline
  // both an idle server and a detached Switch are required. From then on running and waiting
  // turns may be cut off, and so may an UNKNOWN Switch state; a known-attached Switch holds the
  // restart until the second deadline. There, T3 memory above the limit restarts anyway.
  const softDeadline = startedMs + policy.maxWaitMs;
  const hardDeadline = startedMs + Math.max(policy.maxWaitMs, policy.maxSwitchWaitMs);
  let skipped = false;
  for (;;) {
    const turns = await attempt(readRunning);
    const state = await attempt(readSwitch);
    result.cutOff = turns.ok ? { known: true, threads: turns.value } : { known: false, threads: [] };
    const answer = state.ok && state.value && typeof state.value === "object" ? state.value : { state: state.ok ? state.value : "unknown" };
    result.switchState = ["attached", "detached"].includes(answer.state) ? answer.state : "unknown";
    result.switchReason = result.switchState === "unknown" ? (state.ok ? answer.reason || "unrecognized probe answer" : "the probe could not be run") : "";
    const idle = turns.ok && turns.value.length === 0 && result.switchState === "detached";
    result.waitedMs = now() - startedMs;
    if (idle) break;
    const at = now();
    if (at >= softDeadline && result.switchState !== "attached") { result.forced = true; break; }
    if (at >= hardDeadline) {
      const memory = await attempt(readMemory ?? (async () => { throw new Error("no memory reader"); }));
      result.memory = memory.ok && Number.isFinite(memory.value?.bytes) ? { known: true, bytes: memory.value.bytes } : { known: false };
      if (result.memory.known && result.memory.bytes > policy.memoryOverrideBytes) { result.forced = true; result.memoryOverride = true; }
      else skipped = true;
      break;
    }
    await sleep(Math.min(policy.pollMs, (at < softDeadline ? softDeadline : hardDeadline) - at));
  }

  // Upgrade mode replaces steps 2-4.
  if (!skipped && deps.upgrade) {
    const up = await runUpgrade(deps, policy, deps.upgradeSettings);
    result.upgrade = up.info;
    result.health = up.health ? { answered: up.health.answered, tries: up.health.tries, version: up.health.version } : null;
    result.helpers = up.helpers;
    const outcome = up.info.outcome;
    if (outcome === "preflight-failed" && up.info.restart === "failed") { result.restart = "failed"; fail("FAILED (restart command failed)", exitCodes.restartFailed); }
    else if (outcome === "preflight-failed" && !up.health?.ok) fail("FAILED (health: " + (up.health?.answered ?? 0) + " of " + policy.healthTries + ")", exitCodes.healthFailed);
    else if (outcome === "upgraded") result.outcome = "OK (upgraded to " + up.info.versionAfter + ")";
    else if (outcome === "rollback-failed" || (outcome === "aborted" && !up.health?.ok))
      fail("FAILED (upgrade: " + up.info.reason + "; " + (outcome === "aborted" ? "old runtime not healthy" : "rollback failed") + ")", exitCodes.rollbackFailed);
    else fail("UPGRADE NOT DONE (" + (outcome === "preflight-failed" ? "preflight: " : "") + up.info.reason + (outcome === "rolled-back" ? "; rolled back" : "") + ")", exitCodes.upgradeNotDone);
  }

  // 2. Restart only the T3 unit, unless the Switch never let go.
  const restartMs = now();
  const upgradeMode = !skipped && Boolean(deps.upgrade);
  const restarted = skipped || upgradeMode ? { ok: false } : await attempt(restart);
  if (upgradeMode) { /* handled above */ }
  else if (skipped) { result.restart = "skipped"; fail("NOT RESTARTED (Switch still attached after " + Math.round(result.waitedMs / 60_000) + " min)", exitCodes.switchStillAttached); }
  else if (!restarted.ok) { result.restart = "failed"; fail("FAILED (restart command failed)", exitCodes.restartFailed); }

  // 3. Health: wait for a first answer, then 3 of 12 tries at 5 s.
  if (restarted.ok) {
    let version = "";
    for (const waitEnd = now() + policy.startupWaitMs; ;) {
      const answer = await attempt(readVersion);
      if (answer.ok && answer.value) { version = answer.value; break; }
      const failed = await attempt(unitFailed);
      if (failed.ok && failed.value) break;
      if (now() >= waitEnd) break;
      await sleep(policy.startupPollMs);
    }
    let answered = 0;
    if (version) {
      for (let attemptNumber = 1; attemptNumber <= policy.healthTries; attemptNumber++) {
        const answer = await attempt(readVersion);
        if (answer.ok && answer.value) { answered++; version = answer.value; }
        if (attemptNumber < policy.healthTries) await sleep(policy.healthIntervalMs);
      }
    }
    result.health = { answered, tries: policy.healthTries, version };
    if (answered < policy.healthRequired) fail("FAILED (health: " + answered + " of " + policy.healthTries + ")", exitCodes.healthFailed);

    // 4. Helpers must show a fresh connection after the restart began.
    if (code === exitCodes.ok) {
      let states = [];
      for (const waitEnd = now() + policy.helperWaitMs; ;) {
        const read = await attempt(() => helperStates(restartMs));
        states = read.ok ? read.value : [{ name: "helper state", ok: false, reason: "unreadable" }];
        if (states.every(state => state.ok) || now() >= waitEnd) break;
        await sleep(policy.helperPollMs);
      }
      result.helpers = states;
      if (!states.every(state => state.ok)) fail("FAILED (a helper did not reconnect)", exitCodes.helpersNotReconnected);
    }
  }

  // 5. Exactly one message, whatever happened. One attempt only, so it can never be sent twice.
  // A rehearsal (upgrade mode on a copy) sends nothing: the message is returned and recorded.
  const message = buildRestartMessage(result);
  const rehearsal = Boolean(deps.upgradeSettings?.rehearsal && deps.upgrade);
  let delivered = false, vpFailure = false, thread = null;
  if (rehearsal) result.messageDelivered = false;
  else {
  const vp = await attempt(resolveVp);
  if (vp.ok && vp.value) {
    thread = vp.value;
    const sent = await attempt(() => send(vp.value, message));
    delivered = sent.ok && sent.value === true;
  } else vpFailure = true;
  result.messageDelivered = delivered;
  if (!delivered) fail(vpFailure ? "OK but the VP thread could not be resolved" : "OK but the VP message was not delivered",
    vpFailure ? exitCodes.vpUnresolved : exitCodes.messageFailed);
  }
  await attempt(() => saveRecord({ ...result, code, message }));

  // 6. Upgrade mode, after the new T3 is up: the backup's quick_check at low priority, then one
  // short second message (a rehearsal records it instead).
  let quickMessage = null;
  if (result.upgrade?.outcome === "upgraded" && deps.upgrade.quickCheck) {
    const checked = await attempt(() => deps.upgrade.quickCheck(result.upgrade.manifest));
    const value = checked.ok ? checked.value : { ok: false, result: "could not run", ms: 0 };
    result.upgrade.quickCheck = value;
    quickMessage = quickCheckMessage(result.upgrade, value);
    if (!value.ok) fail("UPGRADED, but the backup quick_check failed", exitCodes.backupCheckFailed);
    if (!rehearsal && thread) await attempt(() => send(thread, quickMessage));
    await attempt(() => saveRecord({ ...result, code, message, quickMessage }));
  }
  return { code, result, message, quickMessage, delivered, ...(rehearsal ? { rehearsal: true } : {}) };
}
