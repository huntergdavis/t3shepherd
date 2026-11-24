// Local broker core. Role registration is procedural, and the caller is unverified.
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { confirmationSequence } from "../public/confirmation.js";
import { approvalKinds, canChooseApproval, offersApprovalDecision, validApprovalRequestId } from "../public/native-approval.js";

import { approvalDigest, matchesApprovalHandoff, registeredHandoffRecipient } from "../lib/approval-activity.mjs";
import { approvalTargetBinding } from "../lib/approval-delegation.mjs";
import { isApprovalTarget, isApprovalsRole, isWorkerRole, registeredApprover } from "../public/team-roles.js";

const identifier = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value;

function roleRefusal(bindings, actor, project, thread, parent = null, discover = false) {
  if (actor === thread) return "self-approval";
  const callers = bindings.filter((binding) => binding.thread === actor);
  if (callers.length !== 1) return "role-unresolved";
  const [caller] = callers;
  const callerRole = caller.role.toLowerCase();
  const approver = registeredApprover(caller);
  if (approver && bindings.filter(registeredApprover).length !== 1) return "role-unresolved";
  if (discover && !bindings.some(binding => binding.thread === thread)) {
    return callerRole === "vp" || approver || (callerRole === "coordinator" && caller.project === project)
      ? null : "role-unresolved";
  }
  const target = approvalTargetBinding(bindings, project, thread, parent);
  if (!target) return "role-unresolved";
  const targetRole = target.role.toLowerCase();
  if (targetRole === "vp" || registeredApprover(target)) return "owner-required";
  if ((callerRole === "vp" || approver) && isApprovalTarget(targetRole)) return null;
  if (callerRole === "coordinator" && caller.project === project && isWorkerRole(targetRole))
    return null;
  if (!isApprovalTarget(targetRole)) return "role-unresolved";
  return "outside-role-scope";
}

export function createApprovalPrototype({ db, adapter, readRoles, withClaimRoles, waitForRecovery = delay, onDecisionRecorded = () => {} }) {
  const recovery = new AbortController();
  const recoverySignal = recovery.signal;
  db.exec(`
    CREATE TABLE IF NOT EXISTS prototype_approval_audit (
      id INTEGER PRIMARY KEY,
      target TEXT NOT NULL,
      attempt TEXT,
      claimed_actor TEXT,
      decided_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      decision TEXT,
      outcome TEXT NOT NULL,
      sequence INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS prototype_approval_claim
      ON prototype_approval_audit(target) WHERE outcome = 'claimed';
    CREATE UNIQUE INDEX IF NOT EXISTS prototype_approval_automatic_exception
      ON prototype_approval_audit(target) WHERE outcome IN
      ('auto-self-approval', 'auto-owner-reserved', 'auto-accept-not-offered', 'auto-request-id-out-of-budget');
    CREATE TABLE IF NOT EXISTS prototype_approval_observations (
      attempt TEXT PRIMARY KEY,
      approval TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prototype_approval_retries (
      original_attempt TEXT PRIMARY KEY,
      attempt TEXT NOT NULL UNIQUE
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prototype_approval_audit(target, attempt, claimed_actor, decision, outcome, sequence)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const claim = db.prepare(`
    INSERT OR IGNORE INTO prototype_approval_audit(target, attempt, claimed_actor, decision, outcome)
    VALUES (?, ?, ?, ?, 'claimed')
  `);
  const linkRetry = db.prepare("INSERT OR IGNORE INTO prototype_approval_retries VALUES (?, ?)");
  const findRetry = db.prepare("SELECT attempt FROM prototype_approval_retries WHERE original_attempt = ?");
  const findOriginal = db.prepare("SELECT original_attempt FROM prototype_approval_retries WHERE attempt = ?");
  const insertException = db.prepare(`
    INSERT OR IGNORE INTO prototype_approval_audit(target, claimed_actor, outcome) VALUES (?, ?, ?)
  `);
  const recorded = db.prepare(`
    SELECT sequence FROM prototype_approval_audit WHERE attempt = ? AND outcome = 'dispatch-recorded'
  `);
  const findClaim = db.prepare(`
    SELECT attempt, claimed_actor AS actor FROM prototype_approval_audit WHERE target = ? AND outcome = 'claimed'
  `);
  const saveObservation = db.prepare("INSERT INTO prototype_approval_observations(attempt, approval) VALUES (?, ?)");
  const claimedAttempt = db.prepare(`
    SELECT claim.target, claim.decision, observed.approval
    FROM prototype_approval_audit AS claim
    LEFT JOIN prototype_approval_observations AS observed ON claim.attempt = observed.attempt
    WHERE claim.attempt = ? AND claim.claimed_actor = ? AND claim.outcome IN ('claimed', 'retry-claimed')
  `);
  const latestAttempt = db.prepare(`
    SELECT outcome, sequence FROM prototype_approval_audit
    WHERE attempt = ? AND outcome <> 'duplicate' ORDER BY id DESC LIMIT 1
  `);
  const targetKey = ({ environmentId, projectId, threadId, requestId }) =>
    JSON.stringify([...[environmentId, projectId, threadId].map(id => identifier(id) ? id : null),
      validApprovalRequestId(requestId) ? requestId : null]);

  return {
    stopAutomaticRecovery() { recovery.abort(); },

    recordAutomaticException({ environmentId, projectId, threadId, requestId, claimedActor }, reason) {
      if (![environmentId, projectId, threadId, claimedActor].every(identifier) ||
          typeof requestId !== "string" || !requestId) return;
      const key = validApprovalRequestId(requestId) ? requestId
        : { sha256: createHash("sha256").update(requestId, "utf16le").digest("hex") };
      insertException.run(JSON.stringify([environmentId, projectId, threadId, key]), claimedActor, "auto-" + reason);
    },

    async review(input, handoffReference) {
      const { environmentId, projectId, threadId, requestId, claimedActor } = input;
      if (![environmentId, projectId, threadId, claimedActor].every(identifier) || !validApprovalRequestId(requestId))
        return { outcome: "invalid-request" };
      let resolveDelegated = false, parentId = null;
      const refusal = (discover = false) => {
        const bindings = readRoles(environmentId);
        if (discover) resolveDelegated = adapter.supportsDelegatedTargets === true &&
          !bindings.some(binding => binding.thread === threadId);
        if (handoffReference !== undefined && !registeredHandoffRecipient(bindings, claimedActor))
          return "handoff-unavailable";
        return roleRefusal(bindings, claimedActor, projectId, threadId, parentId, discover && resolveDelegated);
      };
      try {
        const denied = refusal(true);
        if (denied) return { outcome: denied };
        const card = await adapter.readPending({ environmentId, projectId, threadId, requestId, claimedActor, resolveDelegated });
        if (card?.refusal === "role-unresolved") return { outcome: card.refusal };
        parentId = resolveDelegated ? card?.delegatedParentId : null;
        if (resolveDelegated && !parentId) return { outcome: "role-unresolved" };
        if (!card || targetKey(card) !== targetKey(input)) return { outcome: "not-actionable" };
        const choices = ["accept", "decline"].filter((choice) => canChooseApproval(card, choice));
        if (!choices.length) return { outcome: "not-actionable" };
        const changed = refusal();
        if (changed) return { outcome: changed };
        const reviewedCard = approvalDigest(card);
        if (handoffReference !== undefined && !matchesApprovalHandoff(handoffReference, input, reviewedCard))
          return { outcome: "handoff-changed" };
        return { outcome: "review-ready", identityVerified: false, reviewedCard,
          kind: card.kind, choices,
          options: card.options?.filter(option => choices.includes(option?.decision)) ??
            choices.map(decision => ({ decision })),
          title: card.title, prompt: card.prompt, reason: card.reason, appName: card.appName,
          fullAccessOverride: card.fullAccessOverride };
      } catch {
        return { outcome: "review-unavailable" };
      }
    },

    async inspect({ attempt, claimedActor }) {
      if (!identifier(attempt) || !identifier(claimedActor)) return { outcome: "invalid-request" };
      const stored = claimedAttempt.get(attempt, claimedActor);
      if (!stored) return { outcome: "attempt-unavailable" };
      const [environmentId, projectId, threadId] = JSON.parse(stored.target);
      try {
        const approval = stored.approval && JSON.parse(stored.approval);
        const canView = () => !roleRefusal(readRoles(environmentId), claimedActor, projectId, threadId, approval?.parentId);
        if (!canView()) return { outcome: "attempt-unavailable" };
        let requestState = "unverified";
        if (stored.approval && typeof adapter.readDecision === "function") {
          const observed = await adapter.readDecision(approval).catch(() => null);
          if (observed?.status === "pending") requestState = "pending";
          else if (observed?.status === "resolved") requestState = observed.decision === stored.decision
            ? "same-decision-observed" : observed.decision ? "different-decision-observed" : "closed";
          else if (["cancelled", "expired"].includes(observed?.status)) requestState = "closed";
        }
        if (!canView()) return { outcome: "attempt-unavailable" };
        const { outcome, sequence } = latestAttempt.get(attempt);
        const retry = findRetry.get(attempt);
        const retryResult = retry && latestAttempt.get(retry.attempt);
        return { outcome, sequence, attempt, requestState,
          ...(retryResult && { retry: { attempt: retry.attempt, ...retryResult } }) };
      } catch {
        return { outcome: "attempt-unavailable" };
      }
    },

    async respond(input, handoffReference, automatic) {
      const { environmentId, projectId, threadId, requestId, decision, claimedActor, reviewedCard } = input;
      const target = targetKey(input);
      const record = (outcome, attempt = null, sequence = null) => {
        insert.run(
          target, attempt, identifier(claimedActor) ? claimedActor : null,
          decision === "accept" || decision === "decline" ? decision : null, outcome, sequence,
        );
        return { outcome, attempt, sequence, identityVerified: false };
      };

      const recordedDecision = (attempt, sequence) => {
        const result = record("dispatch-recorded", attempt, sequence);
        try { onDecisionRecorded({ environmentId, projectId, threadId }); } catch { /* The audit receipt is already durable. */ }
        return result;
      };

      if (![environmentId, projectId, threadId, claimedActor].every(identifier) || !validApprovalRequestId(requestId) ||
          (decision !== "accept" && decision !== "decline") || (automatic && decision !== "accept"))
        return record("invalid-request");

      const handoff = handoffReference !== undefined;
      const requiresApprover = handoff || Boolean(automatic);
      if (handoff && !matchesApprovalHandoff(handoffReference, input, reviewedCard)) return record("handoff-changed");

      let reviewMatches = false, resolveDelegated = false, parentId = null;
      const checkScope = (bindings, checkReview, discover = false) => {
        if (discover) resolveDelegated = adapter.supportsDelegatedTargets === true &&
          !bindings.some(binding => binding.thread === threadId);
        if (requiresApprover && !registeredHandoffRecipient(bindings, claimedActor))
          return handoff ? "handoff-unavailable" : "role-unresolved";
        if (automatic && bindings.some(binding => binding.thread === threadId && isApprovalsRole(binding.role)))
          return "owner-required";
        if (handoff && checkReview && !reviewMatches) return "handoff-changed";
        if (automatic && checkReview && !reviewMatches) return "review-required";
        return roleRefusal(bindings, claimedActor, projectId, threadId, parentId, discover && resolveDelegated) ||
          (checkReview && !reviewMatches &&
            bindings.some(binding => binding.thread === claimedActor && registeredApprover(binding))
            ? "review-required" : null);
      };
      const scope = (checkReview = false, discover = false) => {
        try {
          return checkScope(readRoles(environmentId), checkReview, discover);
        } catch {
          return "roles-unavailable";
        }
      };
      const initialRefusal = scope(false, true);
      if (initialRefusal) return record(initialRefusal);
      const duplicate = () => {
        if (automatic) return { outcome: "duplicate" };
        const previous = findClaim.get(target);
        return record("duplicate", previous?.actor === claimedActor ? previous.attempt : null);
      };
      if (findClaim.get(target)) return duplicate();

      let pending;
      try {
        const observation = automatic ? automatic.card
          : await adapter.readPending({ environmentId, projectId, threadId, requestId, claimedActor, resolveDelegated });
        // Own a snapshot: an adapter or role lookup must not mutate the card
        // between choice validation and handing it to a conditional transport.
        pending = observation == null ? null : structuredClone(observation);
      } catch {
        return record("preflight-unavailable");
      }
      if (pending?.refusal === "role-unresolved") return record(pending.refusal);
      parentId = resolveDelegated ? pending?.delegatedParentId : null;
      if (resolveDelegated && !parentId) return record("role-unresolved");
      if (parentId && pending?.decision != null) return record("not-actionable");
      if (!pending || targetKey(pending) !== target || pending.status !== "pending" ||
          !approvalKinds.has(pending.kind) || pending.responseCapability?.type !== "live" ||
          !identifier(pending.responseCapability.providerSessionId))
        return record("not-actionable");

      if (!offersApprovalDecision(pending.options, decision))
        return record("decision-unavailable");
      if (!canChooseApproval(pending, decision))
        return record("not-actionable");

      reviewMatches = typeof reviewedCard === "string" && reviewedCard === approvalDigest(pending);
      if (automatic && !automatic.isCurrent()) return record("approval-changed");
      const currentRefusal = scope(true);
      if (currentRefusal) return record(currentRefusal);

      if (typeof adapter.dispatchVerified !== "function")
        return record("environment-binding-unavailable");

      const attempt = randomUUID();
      const approval = {
        environmentId, projectId, threadId, requestId, kind: pending.kind,
        ...(parentId && { parentId }),
        nodeId: pending.nodeId ?? null, itemId: pending.itemId ?? null,
        createdAt: pending.createdAt, cardUpdatedAt: pending.cardUpdatedAt,
        providerSessionId: pending.responseCapability.providerSessionId,
        ...(automatic ? { source: "automatic-watcher", reviewedCard } : {}),
      };
      let claimed = false;
      const commitClaim = refusal => {
        if (refusal) return refusal;
        db.exec("BEGIN IMMEDIATE");
        try {
          const inserted = claim.run(target, attempt, claimedActor, decision).changes === 1;
          if (inserted) {
            saveObservation.run(attempt, JSON.stringify(approval));
            record("dispatching", attempt);
          }
          db.exec("COMMIT");
          claimed = inserted;
          return inserted ? null : "duplicate";
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      };
      const beforeSend = () => {
        if (claimed) return "duplicate";
        if (automatic && !automatic.isCurrent()) return "approval-changed";
        if (!requiresApprover && !parentId) return commitClaim(scope(true));
        if (typeof withClaimRoles !== "function") return "roles-unavailable";
        return withClaimRoles(environmentId, bindings => commitClaim(checkScope(bindings, true)));
      };

      const command = { type: "runtime-request.respond", commandId: attempt, threadId, requestId, decision };
      const dispatch = (card, authorize, requireLiveSession = false) => adapter.dispatchVerified(command,
        { ...approval, ...(adapter.supportsDelegatedTargets && { claimedActor }), options: card.options, cardContent: card.cardContent, decision,
          ...(requireLiveSession && { requireLiveSession }) }, authorize);

      async function recoverUnknown() {
        let observed, verifiedPending = 0;
        // These delays are sequential. The final check leaves time for an
        // accepted command to become visible before considering a resend.
        for (const delayMs of [30_000, 90_000]) {
          await waitForRecovery(delayMs, undefined, { signal: recoverySignal, ref: false });
          if (recoverySignal.aborted) return;
          const refused = scope(true);
          if (refused) return record("dispatch-recovery-" + refused, attempt);
          observed = await adapter.readDecision({ ...approval, requireLiveSession: true }).catch(() => null);
          if (recoverySignal.aborted) return;
          if (!observed || targetKey(observed) !== target) {
            observed = null;
            continue;
          }
          if (observed.decision != null || ["resolved", "cancelled", "expired"].includes(observed.status) ||
              ["completed", "failed", "cancelled", "interrupted"].includes(observed.cardStatus)) {
            // Observed T3 state supplies no attribution or provider receipt.
            return record(observed.decision === decision ? "dispatch-confirmed-late" : "dispatch-closed-late", attempt);
          }
          if (!canChooseApproval(observed, decision) || !observed.providerSessionActive ||
              approvalDigest(observed) !== reviewedCard ||
              observed.responseCapability.providerSessionId !== approval.providerSessionId)
            return record("dispatch-recovery-card-changed", attempt);
          verifiedPending++;
        }
        if (verifiedPending !== 2) return record("dispatch-recovery-unverified", attempt);

        const retry = randomUUID();
        let retryClaimed = false;
        const claimRetry = () => {
          if (retryClaimed) return "duplicate";
          if (recoverySignal.aborted || !automatic.isRecoveryCurrent()) return "approval-changed";
          return withClaimRoles(environmentId, bindings => {
            const refused = checkScope(bindings, true);
            if (refused) return refused;
            db.exec("BEGIN IMMEDIATE");
            try {
              if (latestAttempt.get(attempt)?.outcome !== "dispatch-unknown" ||
                  linkRetry.run(attempt, retry).changes !== 1) {
                db.exec("ROLLBACK");
                return "duplicate";
              }
              // The observation found no decision in T3. Reuse the original
              // native id in case the first frame reaches the executor late.
              record("dispatch-not-delivered", attempt);
              record("retry-claimed", retry);
              saveObservation.run(retry, JSON.stringify(approval));
              record("dispatching", retry);
              db.exec("COMMIT");
              retryClaimed = true;
              return null;
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }
          });
        };
        let result;
        try { result = await dispatch(observed, claimRetry, true); } catch {}
        if (!retryClaimed) {
          if (result?.outcome !== "duplicate" && !recoverySignal.aborted)
            record("dispatch-recovery-not-sent", attempt);
          return;
        }
        const sequence = confirmationSequence(result);
        if (sequence === null) record("dispatch-unknown", retry);
        else recordedDecision(retry, sequence);
      }

      try {
        const result = await dispatch(pending, beforeSend);
        if (!claimed) {
          if (result?.outcome === "duplicate") return duplicate();
          if (["choice-withdrawn", "approval-changed", "handoff-unavailable", "handoff-changed", "self-approval", "role-unresolved",
            "roles-unavailable", "owner-required", "outside-role-scope", "review-required"].includes(result?.outcome))
            return record(result.outcome);
          return record("preflight-unavailable");
        }
        const sequence = confirmationSequence(result);
        if (sequence !== null) return recordedDecision(attempt, sequence);
      } catch {
        if (!claimed) return record("preflight-unavailable");
      }
      const unknown = record("dispatch-unknown", attempt);
      if (automatic && !recoverySignal.aborted && typeof adapter.readDecision === "function") {
        void recoverUnknown().catch(() => {
          if (!recoverySignal.aborted) console.error("Automatic approval re-verification failed; claim retained.");
        });
      }
      return unknown;
    },

    // A sequence cannot establish delivery. Only separate, correlated evidence can.
    async observeDelivery(attempt) {
      const dispatch = recorded.get(attempt);
      if (!dispatch) return "unverified";
      const commandId = findOriginal.get(attempt)?.original_attempt ?? attempt;
      const result = await adapter.readDelivery(commandId);
      if (result?.attempt !== commandId || result.sequence !== dispatch.sequence ||
          !["provider-delivered", "provider-delivery-failed"].includes(result.outcome))
        return "unverified";
      db.prepare(`
        INSERT INTO prototype_approval_audit(target, attempt, claimed_actor, decision, outcome, sequence)
        SELECT target, attempt, claimed_actor, decision, ?, sequence FROM prototype_approval_audit
        WHERE attempt = ? AND outcome = 'dispatch-recorded'
          AND NOT EXISTS (
            SELECT 1 FROM prototype_approval_audit WHERE attempt = ?
              AND outcome IN ('provider-delivered', 'provider-delivery-failed')
          )
      `).run(result.outcome, attempt, attempt);
      return db.prepare(`
        SELECT outcome FROM prototype_approval_audit WHERE attempt = ?
          AND outcome IN ('provider-delivered', 'provider-delivery-failed')
      `).get(attempt).outcome;
    },
  };
}
