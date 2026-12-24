// Planned T3 restart (#594, part of #576). Pure orchestration with every effect injected, so
// the whole flow is testable offline. The host adapters are in planned-t3-restart-host.mjs.
//
// Flow: pre-check (no running turn, Switch detached). After 30 minutes running turns may be cut
// off, but an attached or unverifiable Switch is never interrupted: wait up to 60 minutes in
// total, then fail loud WITHOUT restarting.
// -> restart t3shepard-t3.service -> health (3 of 12 descriptor answers at 5 s)
// -> helpers reconnected (read-only state) -> exactly one message to the VP.
// No data migration, no backup, no rollback: a failed health check fails loud.

export const plannedRestartPolicy = Object.freeze({
  maxWaitMs: 30 * 60_000,
  maxSwitchWaitMs: 60 * 60_000,
  pollMs: 60_000,
  startupWaitMs: 5 * 60_000,
  startupPollMs: 5_000,
  healthTries: 12,
  healthRequired: 3,
  healthIntervalMs: 5_000,
  // A full shell read takes 32-61 s live (limit 120 s), plus start, ticket and a 30 s reconnect backoff.
  helperWaitMs: 6 * 60_000,
  helperPollMs: 5_000,
});

export const exitCodes = Object.freeze({
  ok: 0, restartFailed: 1, notConfigured: 2, healthFailed: 3, helpersNotReconnected: 4,
  messageFailed: 5, vpUnresolved: 6, switchStillAttached: 7,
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

export function buildRestartMessage(result) {
  const minutes = Math.round(result.waitedMs / 60_000);
  const skipped = result.restart === "skipped";
  const lines = [
    "Planned T3 restart (#594, part of #576), " + result.startedAt + ": " + result.outcome + ".",
    skipped
      ? "T3 was NOT restarted: the Switch was still attached (or could not be checked) after " + minutes + " min. Nothing was cut off."
      : result.forced
        ? "Waited " + minutes + " min for an idle moment, then restarted anyway."
        : "Restarted after " + minutes + " min of waiting; nothing was running.",
  ];
  if (result.cutOff.known) {
    lines.push(result.cutOff.threads.length
      ? (skipped ? "Still running, not cut off (" : "Turns cut off (") + result.cutOff.threads.length + "): " + describeThreads(result.cutOff.threads)
      : (skipped ? "Running turns: none." : "Turns cut off: none."));
  } else lines.push((skipped ? "Running turns: " : "Turns cut off: ") + "unknown, the running-turn state could not be read.");
  lines.push((skipped ? "Switch at the last check: " : "Switch at restart: ") + result.switchState + ".");
  if (result.restart === "failed") lines.push("The restart command failed. T3 may be down.");
  if (result.health) lines.push("Health: " + result.health.answered + " of " + result.health.tries + " checks answered" +
    (result.health.version ? ", version " + clean(result.health.version, 60) : "") + ".");
  if (result.helpers) lines.push("Helpers: " + result.helpers.map(({ name, ok, reason }) =>
    name + " " + (ok ? "reconnected" : "NOT reconnected (" + clean(reason, 80) + ")")).join("; ") + ".");
  return lines.join("\n");
}

export async function runPlannedRestart(deps, policy = plannedRestartPolicy) {
  const { now, sleep, readRunning, readSwitch, readVersion, restart, unitFailed, helperStates, resolveVp, send, saveRecord } = deps;
  const startedMs = now();
  const result = {
    startedAt: new Date(startedMs).toISOString(), outcome: "OK", forced: false, waitedMs: 0,
    cutOff: { known: false, threads: [] }, switchState: "unknown", restart: "done", health: null, helpers: null,
  };
  let code = exitCodes.ok;
  const fail = (outcome, next) => { if (code === exitCodes.ok) { code = next; result.outcome = outcome; } };

  // 1. Pre-check. The last read before the restart is the one recorded. Until the first deadline
  // both an idle server and a detached Switch are required. From then on running turns may be
  // cut off, but only a detached Switch lets the restart proceed, until the second deadline.
  const softDeadline = startedMs + policy.maxWaitMs;
  const hardDeadline = startedMs + Math.max(policy.maxWaitMs, policy.maxSwitchWaitMs);
  let skipped = false;
  for (;;) {
    const turns = await attempt(readRunning);
    const state = await attempt(readSwitch);
    result.cutOff = turns.ok ? { known: true, threads: turns.value } : { known: false, threads: [] };
    result.switchState = state.ok && ["attached", "detached"].includes(state.value) ? state.value : "unknown";
    const idle = turns.ok && turns.value.length === 0 && result.switchState === "detached";
    result.waitedMs = now() - startedMs;
    if (idle) break;
    const at = now();
    if (at >= softDeadline && result.switchState === "detached") { result.forced = true; break; }
    if (at >= hardDeadline) { skipped = true; break; }
    await sleep(Math.min(policy.pollMs, (at < softDeadline ? softDeadline : hardDeadline) - at));
  }

  // 2. Restart only the T3 unit, unless the Switch never let go.
  const restartMs = now();
  const restarted = skipped ? { ok: false } : await attempt(restart);
  if (skipped) { result.restart = "skipped"; fail("NOT RESTARTED (Switch still attached after " + Math.round(result.waitedMs / 60_000) + " min)", exitCodes.switchStillAttached); }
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
  const message = buildRestartMessage(result);
  let delivered = false, vpFailure = false;
  const vp = await attempt(resolveVp);
  if (vp.ok && vp.value) {
    const sent = await attempt(() => send(vp.value, message));
    delivered = sent.ok && sent.value === true;
  } else vpFailure = true;
  result.messageDelivered = delivered;
  if (!delivered) fail(vpFailure ? "OK but the VP thread could not be resolved" : "OK but the VP message was not delivered",
    vpFailure ? exitCodes.vpUnresolved : exitCodes.messageFailed);
  await attempt(() => saveRecord({ ...result, code, message }));
  return { code, result, message, delivered };
}
