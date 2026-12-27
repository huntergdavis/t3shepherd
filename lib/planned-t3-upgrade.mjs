// Upgrade mode for the planned T3 restart (#594, part of #576). Pure orchestration with every
// effect injected; host adapters are in planned-t3-upgrade-host.mjs. Runs inside the planned
// restart, after its wait for an idle moment, only when the environment names a target runtime
// and version.
//
// preflight (read only) -> stop -> backup (T3 stopped, consistent) -> switch the live link ->
// start -> up-check (new version within 15 min, 3 of 12 health, thread count, one MCP call, one Pi
// session, helpers) -> on any failure: automatic rollback (stop, old link, restore the backup,
// start, old version healthy).
//
// Outcomes: "upgraded" (exit 0 path), "preflight-failed" (normal restart on the old runtime),
// "aborted" (stop or backup failed before the switch; old runtime started again), "rolled-back",
// "rollback-failed" (exit 9, backup left untouched).

export const upgradePolicy = Object.freeze({
  upgradeStartupWaitMs: 15 * 60_000,
  rollbackStartupWaitMs: 5 * 60_000,
  // The backup's PRAGMA quick_check runs after the new T3 is up (outside the downtime).
  quickCheckTimeoutMs: 60 * 60_000,
});

async function attempt(operation) {
  try { return { ok: true, value: await operation() }; } catch (error) { return { ok: false, error }; }
}
const reason = (error, fallback) => String(error?.message || fallback).replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 160);
export const sameVersion = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().replace(/^v/, "") === b.trim().replace(/^v/, "") && a.trim() !== "";

// Wait for the descriptor, then 3 of 12 answers. With `expected`, every counted answer must carry
// that version; a different version ends the wait (the wrong runtime is up).
export async function healthCheck(deps, policy, { waitMs, expected }) {
  const { now, sleep, readVersion, unitFailed } = deps;
  const startedMs = now();
  let version = "", wrong = "";
  for (const waitEnd = startedMs + waitMs; ;) {
    const answer = await attempt(readVersion);
    if (answer.ok && answer.value) {
      if (!expected || sameVersion(answer.value, expected)) { version = answer.value; break; }
      wrong = answer.value;
      break;
    }
    const failed = await attempt(unitFailed);
    if (failed.ok && failed.value) break;
    if (now() >= waitEnd) break;
    await sleep(policy.startupPollMs);
  }
  const upMs = now() - startedMs;
  let answered = 0;
  if (version) {
    for (let n = 1; n <= policy.healthTries; n++) {
      const answer = await attempt(readVersion);
      if (answer.ok && answer.value && (!expected || sameVersion(answer.value, expected))) { answered++; version = answer.value; }
      if (n < policy.healthTries) await sleep(policy.healthIntervalMs);
    }
  }
  return { answered, tries: policy.healthTries, version, wrongVersion: wrong, upMs, ok: answered >= policy.healthRequired };
}

export async function waitHelpers(deps, policy, sinceMs) {
  const { now, sleep, helperStates } = deps;
  let states = [];
  for (const waitEnd = now() + policy.helperWaitMs; ;) {
    const read = await attempt(() => helperStates(sinceMs));
    states = read.ok ? read.value : [{ name: "helper state", ok: false, reason: "unreadable" }];
    if (states.every(state => state.ok) || now() >= waitEnd) break;
    await sleep(policy.helperPollMs);
  }
  return states;
}

export async function runUpgrade(deps, policy, settings) {
  const { now, upgrade } = deps;
  const { expectedVersion, rehearsal } = settings;
  const info = { expectedVersion, rehearsal: Boolean(rehearsal), outcome: "", checks: [], rollback: null };
  const check = (name, ok, detail = "") => { info.checks.push({ name, ok, detail }); return ok; };

  // 1. Preflight, read only. Nothing is stopped if it fails: a normal restart on the old runtime.
  const pre = await attempt(upgrade.preflight);
  if (!pre.ok || !pre.value?.ok) {
    info.outcome = "preflight-failed";
    info.reason = pre.ok ? pre.value?.reason || "preflight failed" : reason(pre.error, "preflight failed");
    const restarted = await attempt(deps.restart);
    info.restart = restarted.ok ? "done" : "failed";
    const health = restarted.ok ? await healthCheck(deps, policy, { waitMs: policy.startupWaitMs }) : null;
    return { info, health, helpers: null, restartMs: null };
  }
  Object.assign(info, { versionBefore: pre.value.oldVersion, oldTarget: pre.value.oldTarget, threadsBefore: pre.value.threadCount,
    stateBytes: pre.value.stateBytes, backupDir: pre.value.backupDir });
  const schemaBefore = pre.value.schema ?? null;

  // 2. Stop and wait until no process holds the database.
  const stopMs = now();
  const stopped = await attempt(upgrade.stop);
  if (!stopped.ok) {
    info.outcome = "aborted";
    info.reason = "stop: " + reason(stopped.error, "T3 did not stop");
    const started = await attempt(upgrade.start);
    const health = started.ok ? await healthCheck(deps, policy, { waitMs: policy.startupWaitMs, expected: info.versionBefore }) : null;
    return { info, health, helpers: null, restartMs: stopMs };
  }

  // 3. Backup of the stopped state.
  const backup = await attempt(() => upgrade.backup(pre.value));
  if (!backup.ok) {
    info.outcome = "aborted";
    info.reason = "backup: " + reason(backup.error, "backup failed");
    const started = await attempt(upgrade.start);
    const health = started.ok ? await healthCheck(deps, policy, { waitMs: policy.startupWaitMs, expected: info.versionBefore }) : null;
    return { info, health, helpers: null, restartMs: stopMs };
  }
  Object.assign(info, { backupBytes: backup.value.bytes, backupMs: backup.value.durationMs, manifest: backup.value.manifestPath });

  // 4. Switch, 5. start and up-check. The first failed check stops the list and rolls back.
  let health = null, helpers = null;
  const switched = await attempt(upgrade.switchLink);
  let failed = switched.ok ? "" : "switch: " + reason(switched.error, "link not switched");
  const startMs = now();
  if (!failed) {
    const started = await attempt(upgrade.start);
    if (!started.ok) failed = "start: " + reason(started.error, "unit did not start");
  }
  if (!failed) {
    health = await healthCheck(deps, policy, { waitMs: policy.upgradeStartupWaitMs, expected: expectedVersion });
    info.startupMs = health.upMs;
    if (!check("version " + expectedVersion + " up", Boolean(health.version), health.wrongVersion ? "answered " + health.wrongVersion : health.version ? "" : "no answer within " + Math.round(policy.upgradeStartupWaitMs / 60_000) + " min"))
      failed = health.wrongVersion ? "wrong version " + health.wrongVersion : "not up within " + Math.round(policy.upgradeStartupWaitMs / 60_000) + " min";
    else if (!check("health", health.ok, health.answered + " of " + health.tries)) failed = "health " + health.answered + " of " + health.tries;
  }
  if (!failed) {
    const count = await attempt(upgrade.threadCount);
    const ok = count.ok && Number.isInteger(count.value) && count.value >= info.threadsBefore;
    info.threadsAfter = count.ok ? count.value : null;
    if (!check("threads", ok, count.ok ? count.value + " live, " + info.threadsBefore + " before" : "unreadable")) failed = "thread count " + (count.ok ? count.value + " < " + info.threadsBefore : "unreadable");
  }
  if (!failed) {
    const mcp = await attempt(upgrade.mcpCheck);
    if (!check("MCP call", mcp.ok, mcp.ok ? "" : reason(mcp.error, "failed"))) failed = "MCP call failed";
  }
  if (!failed) {
    // A Pi session that fails to start rolls back. One that could not be attempted (no free model,
    // or switched off) fails the CHECK loudly but not the upgrade.
    const pi = await attempt(upgrade.piCheck);
    const notRun = pi.ok && pi.value?.notRun;
    if (notRun) check("Pi session", false, "NOT RUN: " + pi.value.notRun);
    else if (!check("Pi session", pi.ok, pi.ok ? "" : reason(pi.error, "failed"))) failed = "Pi session did not start";
  }
  if (!failed && !rehearsal) {
    helpers = await waitHelpers(deps, policy, startMs);
    if (!check("helpers", helpers.every(state => state.ok))) failed = "a helper did not reconnect";
  }
  // Did the new version migrate the database? Read only, once it is up (also before a rollback).
  if (health?.version && upgrade.schemaAfter) {
    const after = await attempt(upgrade.schemaAfter);
    info.migration = after.ok && upgrade.summarize ? upgrade.summarize(schemaBefore, after.value) : { known: false };
    if (upgrade.recordMigration) await attempt(() => upgrade.recordMigration(info.manifest, info.migration));
  }
  if (!failed) {
    info.outcome = "upgraded";
    info.versionAfter = health.version;
    return { info, health, helpers, restartMs: startMs };
  }

  // 6. Automatic rollback.
  info.reason = failed;
  const rollbackMs = now();
  const restored = await attempt(() => upgrade.rollback(info.manifest));
  let rollbackHealth = null, rollbackHelpers = null, rollbackOk = restored.ok;
  if (restored.ok) {
    rollbackHealth = await healthCheck(deps, policy, { waitMs: policy.rollbackStartupWaitMs, expected: info.versionBefore });
    rollbackOk = rollbackHealth.ok;
    if (rollbackOk && !rehearsal) rollbackHelpers = await waitHelpers(deps, policy, rollbackMs);
  }
  info.rollback = { ok: rollbackOk, reason: restored.ok ? (rollbackOk ? "" : "old version not healthy after restore") : reason(restored.error, "restore failed"),
    durationMs: now() - rollbackMs };
  info.outcome = rollbackOk ? "rolled-back" : "rollback-failed";
  info.versionAfter = rollbackHealth?.version || "";
  return { info, health: rollbackHealth ?? health, helpers: rollbackHelpers, restartMs: rollbackMs };
}

const gb = bytes => (bytes / 1e9).toFixed(1) + " GB";
const minutes = ms => (ms / 60_000).toFixed(1) + " min";

export function upgradeMessageLines(info) {
  const lines = [];
  if (info.outcome === "preflight-failed") {
    lines.push("Upgrade preflight failed: " + info.reason + ". No switch; restarted on the old runtime.");
    return lines;
  }
  lines.push("Upgrade to " + info.expectedVersion + ": " + {
    upgraded: "done", aborted: "NOT done (" + info.reason + "); old runtime started again, state untouched",
    "rolled-back": "FAILED (" + info.reason + "), rolled back", "rollback-failed": "FAILED (" + info.reason + "), ROLLBACK FAILED",
  }[info.outcome] + ".");
  lines.push("Version before " + (info.versionBefore || "unknown") + ", after " + (info.versionAfter || "unknown") + ".");
  if (Number.isFinite(info.backupBytes)) lines.push("Backup: " + gb(info.backupBytes) + " in " + minutes(info.backupMs) + " (" + info.manifest + ").");
  if (Number.isFinite(info.startupMs)) lines.push("Start/migration: " + minutes(info.startupMs) + ".");
  if (info.migration) lines.push(!info.migration.known ? "DB migration: unknown (schema not readable)."
    : info.migration.migrated ? "DB migrated by the new version: schema_version " + info.migration.before.schemaVersion + " -> " + info.migration.after.schemaVersion +
      ", user_version " + info.migration.before.userVersion + " -> " + info.migration.after.userVersion + ", migrations " +
      info.migration.before.migrations + " -> " + info.migration.after.migrations + " (a link-only rollback would not be enough)."
      : "DB not migrated by the new version (schema and migrations unchanged; a link-only rollback would have been enough).");
  if (info.checks.length) lines.push("Checks: " + info.checks.map(({ name, ok, detail }) => name + " " + (ok ? "ok" : "FAILED") + (detail ? " (" + detail + ")" : "")).join("; ") + ".");
  if (info.rollback) lines.push("Rollback: " + (info.rollback.ok ? "succeeded" : "FAILED: " + info.rollback.reason + "; backup left untouched at " + info.manifest) + " in " + minutes(info.rollback.durationMs) + ".");
  else if (info.outcome === "upgraded") lines.push("Rollback: no.");
  return lines;
}

// The second, short message after the backup's quick_check.
export function quickCheckMessage(info, result) {
  const minutesTaken = (Number(result?.ms) / 60_000 || 0).toFixed(1);
  return (info.rehearsal ? "[REHEARSAL] " : "") + "Planned T3 upgrade (#594): backup quick_check " + (result?.ok ? "ok" : "FAILED") + ", took " + minutesTaken + " min" +
    (result?.ok ? " (" + info.manifest + ")." : ": " + String(result?.result ?? "").replace(/[^\x20-\x7e]+/g, " ").slice(0, 300) +
      ". The backup at " + info.manifest + " is NOT safe to restore; rollback from it is not safe.");
}
