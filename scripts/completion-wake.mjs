#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { completionInitialSnapshotTimeoutMs, createCompletionWake, followCompletionShell } from "../completion-shell-wake.mjs";
import { approvalRoleRegistry } from "../lib/approval-role-registry.mjs";
import { mergeReadiness } from "../lib/merge-readiness.mjs";
import { localEventReaders, validateEventSources } from "../completion-events.mjs";
import { loadPacingEnv } from "../lib/pacing-env.mjs";
import { captureQuotaRefusal, pacingServiceForModelSelection } from "../lib/quota-refusals.mjs";
import { latestMeasuredWindowReset, readProviderPacing } from "../lib/provider-pacing.mjs";
import { t3SocketRequests } from "../lib/t3-socket.mjs";
import { createSubscriptionAlerts } from "../lib/subscription-alerts.mjs";

// A separately scoped operator session is supplied by private FD, never by argv.
const [environment, ...projectIds] = process.argv.slice(2);
const desk = process.env.DESK_DATA;
if (!environment || !projectIds.length || !desk || !isAbsolute(desk)) {
  console.error("Usage: DESK_DATA=/approved/desk node scripts/completion-wake.mjs ENVIRONMENT PROJECT [...] (scoped bearer on FD 3)");
  process.exitCode = 1;
} else {
  try {
    const bearerToken = readFileSync(3, "utf8").trim();
    if (!bearerToken || /[\s\u0000]/.test(bearerToken)) throw new Error("Invalid session.");
    const allowedProjects = new Set(projectIds);
    // The config is optional. Without it, only native stuck approval notices are enabled.
    const configPath = process.env.T3_COMPLETION_EVENT_CONFIG;
    if (configPath && !isAbsolute(configPath)) throw new Error("Event config path must be absolute.");
    const sources = validateEventSources(configPath ? JSON.parse(readFileSync(configPath, "utf8")) : {}, allowedProjects);
    const auditPath = join(desk, "approval-broker", "audit.db");
    function wasDecided(env, project, thread, request) {
      const audit = new DatabaseSync(auditPath, { readOnly: true });
      try {
        return Boolean(audit.prepare(`SELECT 1 FROM prototype_approval_audit
          WHERE target=? AND outcome='dispatch-recorded' AND decision IN ('accept','decline') LIMIT 1`)
          .get(JSON.stringify([env, project, thread, request])));
      } finally { audit.close(); }
    }
    const registry = approvalRoleRegistry(join(desk, "roles.db"));
    registry.readRoles(environment);
    process.umask(0o077);
    const directory = join(desk, "completion-wake");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, "outbox.db"));
    const stop = new AbortController();
    const shutdown = () => stop.abort();
    const local = new URL("http://127.0.0.1:3773");
    const send = (env, requests, signal, timeoutMs, requestTimeoutMs) => t3SocketRequests(local, undefined, env,
      requests, { bearerToken, signal, timeoutMs, requestTimeoutMs });
    const alerts = await createSubscriptionAlerts({
      env: process.env, service: "completion-wake", bearerToken,
    });
    try {
      const refusalsPath = loadPacingEnv(process.env).PROVIDER_PACING_REFUSALS;
      const wake = createCompletionWake({ db, environment, allowedProjects, eventSources: { ...sources, readers: localEventReaders(), wasDecided,
          readiness: mergeReadiness(join(desk, "merge-broker", "merge.db")) },
        readRoles: registry.readRoles, withRoles: registry.withClaimRoles,
        exchange: (env, requests, signal) => send(env, requests, signal, 15_000, 15_000),
        captureRefusal: refusalsPath ? async ({ message, run }) => {
          const service = pacingServiceForModelSelection(run?.modelSelection);
          if (!service) return;
          const pacing = await readProviderPacing({ env: loadPacingEnv(process.env) });
          const clampResetAt = latestMeasuredWindowReset(pacing, service);
          if (!clampResetAt) return; // no measured window => do not auto-record
          await captureQuotaRefusal(refusalsPath, {
            service, message, observedAt: run?.completedAt, source: "auto", runId: run?.id, clampResetAt,
          }, Date.now());
        } : undefined,
      });
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
      console.error("Completion wake starting for " + new Set(projectIds).size + " allowed projects on loopback.");
      await followCompletionShell({ wake, signal: stop.signal, subscribe: (onShellItems, signal) =>
        send(environment, [{ tag: "orchestration.subscribeShell", payload: {}, snapshot: true, onShellItems }],
          signal, completionInitialSnapshotTimeoutMs),
        onStartup: alerts?.startup,
        onVerifiedSnapshot: alerts?.verifiedSnapshot,
        onDisconnect: alerts?.disconnected,
      });
    } finally {
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
      alerts?.stop();
      db.close();
    }
  } catch {
    console.error("Completion wake could not start or stopped unexpectedly.");
    process.exitCode = 1;
  }
}
