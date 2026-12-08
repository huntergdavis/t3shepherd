#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createModelTierDecisionClient } from "../lib/decision-transport.mjs";
import { readFixtureJson } from "./gomodel-qualification-runtime.mjs";
import { createTypedDecisionLedger } from "../lib/decision-ledger.mjs";
import { encodeModelTierInput } from "../lib/decision-source.mjs";
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";
import { createModelTierPolicyReader, recommendModelTier, rosterForAction } from "../lib/decisions/model-tier-policy.mjs";
import { readTierProvider } from "../lib/decisions/model-tier-provider.mjs";
import { readProviderPacing } from "../lib/provider-pacing.mjs";

const workflow = "model-tier-advice/v1";
const rubric = "model_tier_advice_v1";
const project = "t3shepherd";
const source = "opencode-decisions/gpt-6-luna-decision";
const tiers = new Map([["fast", "low"], ["standard", "medium"], ["deep", "high"]]);
const virtualModels = { fast: "shepherd/free", standard: "shepherd/mid", deep: "shepherd/frontier" };
const nextTier = { fast: "standard", standard: "deep" };
const objectiveChecks = new Set(["tests", "ci", "verifier"]);
const defaultAdvice = Object.freeze({ action: "tier.standard", effort: "medium" });
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(value);
const isDecisionToken = value => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const typed = { schema_version: 1, spec_id: rubric, type: "choice" };
const virtualAdvice = (tier, roster) =>
  ({ action: "tier." + tier, effort: tiers.get(tier), virtualModel: virtualModels[tier], roster: { ...roster } });
const usesLocalPolicy = record => ["taskKind", "tierSignals", "priorLowerTierFailures"]
  .some(field => Object.hasOwn(record, field));

/**
 * Manually invoked by the registered Coordinator. The caller provides the
 * authoritative assignment/disposition records and an already bound typed
 * frontend client. Native receipt references corroborate the disposition.
 */
export function createCoordinatorTaskAdvisor({ deskData, environmentId, projectId, requestEvidence, tierTablePath, readPacing }) {
  if (typeof deskData !== "string" || !isAbsolute(deskData) ||
      !identifier(environmentId) || !identifier(projectId) || typeof requestEvidence !== "function") {
    throw new TypeError("Explicit Desk root, Coordinator scope and typed client are required");
  }
  const deskRoot = resolve(deskData);
  const readPolicy = createModelTierPolicyReader(tierTablePath);
  const scope = Object.freeze({ environmentId, projectId, workflow, rubric });
  const scopeMatches = (candidate, keys = Object.keys(scope)) =>
    candidate && Object.keys(candidate).length === keys.length &&
    keys.every(key => Object.hasOwn(candidate, key) && candidate[key] === scope[key]);
  function ledger(assignmentId, decisionToken, create = false) {
    const root = lstatSync(deskRoot);
    if (!root.isDirectory() || realpathSync(deskRoot) !== deskRoot || root.uid !== process.getuid() ||
        (root.mode & 0o7777) !== 0o700) throw new Error("Desk root must be private");
    const directory = join(deskRoot, "decisions");
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    return createTypedDecisionLedger(join(directory, "model-tier-advice-v1.sqlite"), {
      binding: [environmentId, projectId, workflow, rubric, assignmentId, decisionToken],
    });
  }

  function writeDisposition(disposition) {
    const { assignmentId, scope: receiptScope, decisionId, verified, outcome, actualTier, objectiveCheck, native } = disposition ?? {};
    if (verified !== true || !identifier(assignmentId) || !scopeMatches(receiptScope) ||
        decisionId?.assignmentId !== assignmentId || !scopeMatches(decisionId.scope) || !isDecisionToken(decisionId.token) ||
        !Number.isSafeInteger(decisionId.id) || decisionId.id < 1 ||
        !identifier(native?.taskId) || !identifier(native?.threadId) || !identifier(native?.runId) ||
        (native.receiptId !== undefined && !identifier(native.receiptId)) ||
        !["success", "failure", "refused"].includes(outcome) ||
        (outcome === "refused" ? actualTier !== undefined : !tiers.has(actualTier))) return { recorded: false };

    try {
      const scopedLedger = ledger(assignmentId, decisionId.token);
      const next = outcome === "failure" && objectiveChecks.has(objectiveCheck) ? nextTier[actualTier] : undefined;
      let escalation, policyWarning;
      if (next) {
        const decision = scopedLedger.readPendingDecision(decisionId.id);
        if (!decision) return { recorded: false };
        // A failed override cannot put frontier work back in the mid tier.
        if (decision.source === "rule" && (decision.chosen_action !== "deep" || next === "deep")) {
          const { policy, warning } = readPolicy();
          if (!policy) return { recorded: false, pending: true, policyWarning: warning };
          escalation = virtualAdvice(next, rosterForAction(policy, next));
          policyWarning = warning;
        }
      }
      const recorded = scopedLedger.recordOutcome(decisionId.id, {
        action: actualTier ?? "refused", ok: outcome === "success",
      });
      if (!recorded) return { recorded };
      return { recorded, ...(escalation && { escalation }), ...(policyWarning && { policyWarning }) };
    } catch {
      return { recorded: false };
    }
  }

  return Object.freeze({
    async advise(assignment) {
      if (!identifier(assignment?.assignmentId) || !scopeMatches(assignment.scope)) return defaultAdvice;
      const { assignmentId, taskKind, tierSignals, priorLowerTierFailures } = assignment;
      const local = usesLocalPolicy(assignment);
      const isLocalVp = local && assignment.metadata?.role === "vp";
      const encoded = encodeModelTierInput(isLocalVp ? { ...assignment.metadata, role: "coordinator" } : assignment.metadata, project);
      const metadata = encoded === null ? undefined : JSON.parse(encoded);
      if (metadata && isLocalVp) metadata.role = "vp";
      const { policy, warning } = local ? readPolicy() : {};
      const rule = policy && metadata
        ? recommendModelTier(policy, taskKind, metadata, tierSignals, priorLowerTierFailures)
        : undefined;
      let decision = {
        typed, source: "fallback", action: "standard", confidence: 0,
        reason: local || !metadata ? "invalid-input" : "client-unavailable",
      };
      if (rule) {
        decision = { typed, source: "rule", action: rule.choice, confidence: 1, ruleId: rule.ruleId, costUsd: 0 };
      } else if (!local && metadata) {
        try {
          const evidence = await requestEvidence(metadata, assignmentId, scope);
          if (evidence?.source === source && evidence.rubric === rubric &&
              scopeMatches(evidence.scope, ["environmentId", "projectId", "workflow"]) &&
              identifier(evidence.invocationId) && tiers.has(evidence.choice) &&
              Number.isFinite(evidence.confidence) && evidence.confidence >= 0.8 && evidence.confidence <= 1) {
            decision = { typed: { ...typed, choice_id: evidence.choice }, source: "gomodel",
              action: evidence.choice, confidence: evidence.confidence };
          }
        } catch {
          // An unavailable scoped client leaves the advisory default in force.
        }
      }
      const advice = rule ? { ...virtualAdvice(rule.choice, rule.roster),
        ...(rule.score !== undefined && { score: rule.score }),
        ...(rule.typicalScore !== undefined && { typicalScore: rule.typicalScore }),
      } : { action: "tier." + decision.action, effort: tiers.get(decision.action) };
      if (rule && readPacing) Object.assign(advice, await readTierProvider(rule.choice, rule.roster, readPacing));
      if (warning) advice.policyWarning = warning;
      try {
        const token = randomUUID();
        const id = ledger(assignmentId, token, true).recordDecision({ workflow: "model-tier-advice-v1", project, decision });
        return { ...advice, decisionId: { id, token, assignmentId, scope } };
      } catch {
        return advice;
      }
    },
    recordDisposition(disposition) {
      return writeDisposition(disposition).recorded;
    },
    reportDisposition: writeDisposition,
  });
}

export async function runCli(args, env, dependencies = {}) {
  const readPacing = Object.hasOwn(dependencies, "readPacing") ? dependencies.readPacing :
    env.MODEL_TIER_PACING === "off" ? undefined : readProviderPacing;
  const [operation] = args;
  if (operation !== "--advise" && operation !== "--disposition") {
    const recommend = createModelTierRouter(undefined, { tierTablePath: env.MODEL_TIER_TABLE_PATH, readPacing });
    return recommend(args);
  }
  if (args.length !== 1) throw new Error("Structured mode reads one record from stdin");

  const { DESK_DATA: deskData, MODEL_TIER_ENVIRONMENT_ID: environmentId, MODEL_TIER_PROJECT_ID: projectId,
    MODEL_TIER_ORIGIN: origin, MODEL_TIER_INGRESS_FILE: ingressFile, MODEL_TIER_TABLE_PATH: tierTablePath } = env;
  const record = await readFixtureJson(process.stdin, 16_384, { fatalUtf8: true });
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Expected a record");
  const requestEvidence = operation === "--advise" && !usesLocalPolicy(record) &&
    (origin !== undefined || ingressFile !== undefined) ? createModelTierDecisionClient({ origin, ingressFile }) : () => undefined;
  const advisor = createCoordinatorTaskAdvisor({ deskData, environmentId, projectId, requestEvidence, tierTablePath, readPacing });

  if (operation === "--advise") return advisor.advise(record);
  return advisor.reportDisposition(record);
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await runCli(process.argv.slice(2), process.env)));
  } catch {
    console.error("route-task: invalid input or operator configuration");
    process.exitCode = 1;
  }
}
