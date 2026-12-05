import { piDirectCheckpoint, piDirectMarker, piNativeSubstage, piRoutedProgress, piUpstreamDiagnostic } from "./gomodel-pi-diagnostics.mjs";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { isAbsolute } from "node:path";
import { readStageExecutable, stageFileDigest, withApprovedStage } from "./gomodel-approved-stage.mjs";
import { isPiSessionId, isPiStageUploadBudget } from "./gomodel-egress-relay.mjs";
import { processIdentity } from "./gomodel-stage-supervision.mjs";
import { buildAttributionHeaders, normalizeSlug, USER_PATH_HEADER } from "./gomodel-contract.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const sha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identity = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:%-]{0,511}$/.test(value);
const modelId = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:@+-]*)*$/.test(value);
const limit = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
async function verifyOwnedProcesses({ t3, node, gateway }, workerPid) {
  const owned = pid => processIdentity(pid);
  const t3Process = await owned(t3);
  const nodeProcess = await owned(node);
  const gatewayProcess = await owned(gateway);
  const root = await owned(workerPid);
  async function descends(processInfo, ancestor) {
    let row = processInfo;
    while (row.parent > 1 && BigInt(row.start) >= BigInt(ancestor.start) && row.namespace === ancestor.namespace &&
        row.network === ancestor.network) {
      if (row.parent === ancestor.pid) return true;
      row = await owned(row.parent);
    }
    return false;
  }
  requirePi(new Set([t3, node, gateway]).size === 3 &&
    await descends(t3Process, root) && await descends(gatewayProcess, root) && await descends(nodeProcess, t3Process));
  return [t3Process, nodeProcess, gatewayProcess];
}

const artifactRoles = ["t3", "node", "pi", "gateway"];
const denialStatuses = { "missing-bearer": 401, "wrong-model": 403, "wrong-endpoint": 400, "wrong-lane": "readiness-refused" };

function requirePi(condition) {
  if (!condition) throw new Error("pi_stage_refused");
}

function scopedPiUrl(value, lane) {
  const url = new URL(value);
  const path = "/attr/p/" + normalizeSlug(lane.project) + "/r/" + normalizeSlug(lane.role) + "/prov/pi/v1";
  return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port &&
    url.href === url.origin + path;
}

function validatePlan(plan, { approvalId, epoch, operator, host, uid, release, pins }) {
  requirePi(plan?.version === 1 && plan.approvalId === approvalId && plan.epoch === epoch &&
    plan.operator === operator && plan.host === host && plan.uid === uid &&
    isDeepStrictEqual(plan.release, release) && isDeepStrictEqual(plan.pins, pins) &&
    [plan.adapterSha256, plan.configurationSha256, plan.baselineSha256].every(sha));
  const lane = plan.lane;
  requirePi(lane && [lane.environment, lane.project, lane.role, lane.thread].every(identity) &&
    isAbsolute(lane.cwd) && lane.instance === "pilot-pi" && lane.provider === "pi" &&
    modelId(lane.model) && modelId(lane.mappedModel) && identity(lane.mappedProvider));
  const budget = plan.budget;
  requirePi(budget?.turns === 1 && budget.bypass === 1 && budget.restore === 1 &&
    isPiStageUploadBudget(budget.uploadBytes) && limit(budget.totalTokens, 1024 * 1024) &&
    limit(budget.outputTokens, budget.totalTokens) &&
    isDeepStrictEqual(plan.denials, Object.keys(denialStatuses)));
}

export async function runPiStage({
  root, runPath, approvalId, epoch, operator, host, uid, release, adapterPath, pins, signal,
  validateSite = () => {},
  loadAdapter = async bytes => (await import("data:text/javascript;base64," + bytes.toString("base64"))).default,
}) {
  requirePi(pins && isDeepStrictEqual(Object.keys(pins).sort(), [...artifactRoles].sort()) &&
    Object.values(pins).every(sha));
  return withApprovedStage({
    root, runPath, approvalId, epoch, purpose: "pi-stage", adapterPath, pins, signal,
    executableRoles: ["t3", "node", "gateway"],
    validatePlan: plan => {
      validatePlan(plan, { approvalId, epoch, operator, host, uid, release, pins });
      validateSite(plan);
    },
    execute: async ({ bytes, plan, planSha256, checkWindow, signal: lifetime }) => {
      const receipt = { event: "pi-stage", result: "incomplete", planSha256, phase: "stage" };
      let permit, pending = false, open = true, runtime, upstream;
      let substage = "baseline", directCheckpoint, directMarker, failedDirect, routedProgress;
      const readUpstream = () => {
        try { return piUpstreamDiagnostic(runtime ? runtime.upstream?.() : { attempted: false }); }
        catch { return piUpstreamDiagnostic(); }
      };
      const reportSubstage = value => {
        const phase = piNativeSubstage(value);
        if (!phase) return;
        if (phase !== substage) directMarker = undefined;
        substage = phase;
        directCheckpoint = piDirectCheckpoint(value);
      };
      const reportDirectMarker = (phase, observed) => {
        if ((phase === "bypass" || phase === "restore") && substage === phase) directMarker = piDirectMarker(observed);
      };
      const closeAdmission = () => { open = false; };
      const admit = async (body, observe, requestSignal, { workerPid = process.pid, grant } = {}) => {
        if (!open || pending || permit) return false;
        pending = true;
        let check = "body";
        try {
          checkWindow();
          const input = JSON.parse(body);
          const outputFields = ["max_tokens", "max_completion_tokens"];
          const keys = Object.keys(input);
          requirePi(!keys.some(key => key !== key.toLowerCase() &&
            ["stream", ...outputFields].includes(key.toLowerCase())));
          const ceilings = outputFields.filter(key => Object.hasOwn(input, key));
          requirePi(ceilings.length === 1);
          const maxOutput = input[ceilings[0]];
          requirePi(input.model === plan.lane.model && input.stream === true &&
            body.length <= plan.budget.uploadBytes && limit(maxOutput, plan.budget.outputTokens) &&
            body.length + maxOutput <= plan.budget.totalTokens);
          check = "native-lane";
          const current = await observe();
          requirePi(current && isDeepStrictEqual(current.lane, plan.lane) &&
            [current.requestId, current.runId, current.attemptId].every(identity) && current.ready === true &&
            scopedPiUrl(current.baseUrl, plan.lane) && (!grant || isPiSessionId(current.sessionId)));
          check = "process-ownership";
          const { t3, node, pi, gateway } = current.processes;
          const processes = await verifyOwnedProcesses(current.processes, workerPid);
          requirePi(pi === plan.artifacts.pi && await realpath(pi) === pi);
          check = "process-digests";
          const observed = await Promise.all([
            readStageExecutable(t3), readStageExecutable(node), stageFileDigest(pi), readStageExecutable(gateway),
          ]);
          requirePi(artifactRoles.every((role, index) => observed[index] === pins[role]));
          check = "freshness";
          requirePi(isDeepStrictEqual(await observe(), current));
          const after = await Promise.all(processes.map(({ pid }) => processIdentity(pid)));
          requirePi(isDeepStrictEqual(after, processes));
          checkWindow();
          requirePi(open && !requestSignal.aborted);
          const reservation = { requestId: current.requestId, runId: current.runId, attemptId: current.attemptId,
            maxOutput };
          grant?.(body, { ...reservation, sessionId: current.sessionId });
          permit = reservation;
          return true;
        } catch {
          receipt.admissionRefusedAt ??= check;
          return false;
        } finally { pending = false; }
      };
      lifetime.addEventListener("abort", closeAdmission, { once: true });
      try {
        const approvedBytes = await readFile(plan.baseline);
        requirePi(digest(approvedBytes) === plan.baselineSha256);
        const approvedSettings = JSON.parse(approvedBytes);
        substage = "adapter-load";
        const site = await loadAdapter(bytes, plan, planSha256);
        requirePi(typeof site === "function");
        substage = "runtime-start";
        runtime = await site({ plan: structuredClone(plan), signal: lifetime, admit, closeAdmission, reportSubstage, reportDirectMarker });
        substage = "exercise";
        const cancelled = new Promise((_, reject) => {
          lifetime.addEventListener("abort", () => reject(lifetime.reason), { once: true });
        });
        lifetime.throwIfAborted();
        const observed = await Promise.race([runtime.exercise(), cancelled]);
        upstream = readUpstream();
        closeAdmission();
        substage = "stage-window";
        checkWindow();
        substage = "admission-check";
        requirePi(!pending && permit);
        receipt.phase = "evidence";
        substage = "evidence";
        receipt.qualification = verifyEvidence(observed, plan, permit, approvedSettings);
        upstream = readUpstream();
      } catch {
        closeAdmission();
        // Snapshot before cleanup can change observations.
        if (directCheckpoint && (substage === "bypass" || substage === "restore")) {
          failedDirect = { substage, directCheckpoint };
          if (directMarker || directCheckpoint === "marker-wait") {
            const marker = directMarker?.marker;
            failedDirect.directMarker = piDirectMarker({
              ...directMarker,
              ...(lifetime.aborted && directCheckpoint === "marker-wait" &&
                (marker === "absent" || marker === "unavailable" || marker === undefined) && { marker: "aborted" }),
            });
          }
        }
        upstream ??= readUpstream();
        if (substage === "routed completion" || substage === "wrong-lane control") {
          let observed;
          try { observed = await runtime?.progress?.(); } catch {}
          routedProgress = piRoutedProgress(observed?.site, observed?.relay);
        }
      } finally {
        closeAdmission();
        try {
          if (runtime) {
            const timeout = new AbortController();
            try {
              const cleaned = await Promise.race([
                runtime.close(), delay(25_000, false, { signal: timeout.signal }),
              ]);
              if (cleaned === true) receipt.cleanup = true;
            } finally { timeout.abort(); }
          }
        } catch {
          // An incomplete cleanup cannot qualify a stage.
        }
        lifetime.removeEventListener("abort", closeAdmission);
      }
      if (receipt.qualification && receipt.cleanup) {
        receipt.result = "qualified";
        receipt.phase = "complete";
      } else {
        receipt.diagnostic = {
          substage: receipt.qualification ? "cleanup" : substage,
          ...failedDirect,
          upstream,
          ...(routedProgress && { routedProgress }),
        };
      }
      return receipt;
    },
  });
}

// The pinned T3 persists these defaults even when the operator omitted
// them. Only ignore the exact default value for an unapproved field.
const stockSettingsDefaults = Object.freeze({ projectSettingsFolded: true, idleCompaction: "onReturn" });

export function verifyStoppedPiSettings(approved, stopped) {
  requirePi(approved?.providerInstances?.["pilot-pi"] && stopped?.providerInstances?.["pilot-pi"]);
  const observed = { ...stopped };
  for (const [key, value] of Object.entries(stockSettingsDefaults)) {
    if (!Object.hasOwn(approved, key) && isDeepStrictEqual(observed[key], value)) delete observed[key];
  }
  requirePi(isDeepStrictEqual(observed, approved));
  return digest(JSON.stringify(stopped));
}

function verifyEvidence(evidence, plan, permit, approvedSettings) {
  const { request, wire, row, denials, bypass, restore } = evidence;
  const scope = buildAttributionHeaders({ project: plan.lane.project, role: plan.lane.role, provider: "pi" })[USER_PATH_HEADER];
  requirePi(request.requestId === permit.requestId && request.runId === permit.runId &&
    request.attemptId === permit.attemptId && wire.alias === plan.lane.model && wire.status === 200 &&
    wire.textBeforeCompletion === true && wire.doneFrames === 1 && wire.cleanEof === true &&
    wire.catalogCalls === 0 && wire.upstreamAttempts === 1);
  requirePi(row.matches === 1 && row.scope === scope && identity(wire.completionId) &&
    row.completionId === wire.completionId && identity(row.gatewayRequestId) &&
    row.provider === plan.lane.mappedProvider && row.model === plan.lane.mappedModel &&
    row.endpoint === "/v1/chat/completions" && isDeepStrictEqual(row.tokens, wire.tokens) &&
    wire.tokens.length === 3 && wire.tokens.every(n => Number.isSafeInteger(n) && n >= 0) &&
    wire.tokens[0] + wire.tokens[1] === wire.tokens[2] && wire.tokens[1] <= permit.maxOutput &&
    wire.tokens[2] <= plan.budget.totalTokens);
  requirePi(denials.length === plan.denials.length && denials.every((row, index) =>
    row.target === plan.denials[index] && row.status === denialStatuses[row.target] &&
    row.upstreamAdded === 0 && row.rowsAdded === 0));
  requirePi([bypass, restore].every(phase => phase.launchVerified === true && phase.stopped === true &&
    phase.shimAdded === 0 && phase.gatewayPacketsAdded === 0 && phase.ingressAbsent === true));
  const stoppedSettingsSha256 = {
    bypass: verifyStoppedPiSettings(approvedSettings, bypass.stoppedSettings),
    restore: verifyStoppedPiSettings(approvedSettings, restore.stoppedSettings),
  };
  return { request: [permit.requestId, permit.runId, permit.attemptId].map(digest),
    completion: digest(wire.completionId), gatewayRequest: digest(row.gatewayRequestId),
    usage: wire.tokens, denials: denials.map(({ target, status }) => ({ target, status })),
    bypass: true, restore: true, stoppedSettingsSha256 };
}
