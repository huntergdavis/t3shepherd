#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createTypedDecisionLedger } from "../lib/decision-ledger.mjs";
import { encodeModelTierInput } from "../lib/decision-source.mjs";
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";

const workflow = "model-tier-advice/v1";
const rubric = "model_tier_advice_v1";
const project = "t3shepherd";
const source = "opencode-decisions/gpt-6-luna-decision";
const tiers = new Map([["fast", "low"], ["standard", "medium"], ["deep", "high"]]);
const defaultAdvice = Object.freeze({ action: "tier.standard", effort: "medium" });
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(value);
const isDecisionToken = value => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const typed = { schema_version: 1, spec_id: rubric, type: "choice" };

/**
 * Manually invoked by the registered Coordinator. The caller provides the
 * authoritative assignment/disposition records and an already bound typed
 * frontend client. Native receipt references corroborate the disposition.
 */
export function createCoordinatorTaskAdvisor({ deskData, environmentId, projectId, requestEvidence }) {
  if (typeof deskData !== "string" || !isAbsolute(deskData) ||
      !identifier(environmentId) || !identifier(projectId) || typeof requestEvidence !== "function") {
    throw new TypeError("Explicit Desk root, Coordinator scope and typed client are required");
  }
  const deskRoot = resolve(deskData);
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

  return Object.freeze({
    async advise(assignment) {
      if (!identifier(assignment?.assignmentId) || !scopeMatches(assignment.scope)) return defaultAdvice;
      const { assignmentId } = assignment;
      const encoded = encodeModelTierInput(assignment.metadata, project);
      let decision = {
        typed, source: "fallback", action: "standard", confidence: 0,
        reason: encoded === null ? "invalid-input" : "client-unavailable",
      };
      if (encoded !== null) {
        try {
          const evidence = await requestEvidence(JSON.parse(encoded));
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
      const advice = { action: "tier." + decision.action, effort: tiers.get(decision.action) };
      try {
        const token = randomUUID();
        const id = ledger(assignmentId, token, true).recordDecision({ workflow: "model-tier-advice-v1", project, decision });
        return { ...advice, decisionId: { id, token, assignmentId, scope } };
      } catch {
        return advice;
      }
    },
    recordDisposition(disposition) {
      const { assignmentId, scope: receiptScope, decisionId, verified, outcome, actualTier, native } = disposition ?? {};
      if (verified !== true || !identifier(assignmentId) || !scopeMatches(receiptScope) ||
          decisionId?.assignmentId !== assignmentId || !scopeMatches(decisionId.scope) || !isDecisionToken(decisionId.token) ||
          !Number.isSafeInteger(decisionId.id) || decisionId.id < 1 ||
          !identifier(native?.taskId) || !identifier(native?.threadId) || !identifier(native?.runId) ||
          (native.receiptId !== undefined && !identifier(native.receiptId)) ||
          !["success", "failure", "refused"].includes(outcome) ||
          (outcome === "refused" ? actualTier !== undefined : !tiers.has(actualTier))) return false;

      try {
        return ledger(assignmentId, decisionId.token).recordOutcome(decisionId.id, {
          action: actualTier ?? "refused", ok: outcome === "success",
        });
      } catch {
        return false;
      }
    },
  });
}

// Preserve the existing offline path-based CLI. The structured adapter above
// is an explicit Coordinator call and does not derive metadata from argv.
if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url)) {
  const recommend = createModelTierRouter();
  console.log(JSON.stringify(await recommend(process.argv.slice(2))));
}
