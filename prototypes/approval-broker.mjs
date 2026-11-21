// Local broker core. Role registration is procedural, and the caller is unverified.
import { randomUUID } from "node:crypto";
import { confirmationSequence } from "../public/confirmation.js";

const approvalKinds = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);
const identifier = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value;

const workerRoles = new Set(["worker", "writer", "researcher", "reviewer", "reviewer 1", "reviewer 2"]);

function roleRefusal(bindings, actor, project, thread) {
  if (actor === thread) return "self-approval";
  const callers = bindings.filter((binding) => binding.thread === actor);
  const targets = bindings.filter((binding) => binding.thread === thread);
  if (callers.length !== 1 || targets.length !== 1 || targets[0].project !== project)
    return "role-unresolved";
  const caller = callers[0];
  const callerRole = caller.role.toLowerCase();
  const targetRole = targets[0].role.toLowerCase();
  if (targetRole === "vp") return "owner-required";
  if (callerRole === "vp" && (targetRole === "coordinator" || workerRoles.has(targetRole))) return null;
  if (callerRole === "coordinator" && caller.project === project && workerRoles.has(targetRole))
    return null;
  if (targetRole !== "coordinator" && !workerRoles.has(targetRole)) return "role-unresolved";
  return "outside-role-scope";
}

export function createApprovalPrototype({ db, adapter, readRoles }) {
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
  `);
  const insert = db.prepare(`
    INSERT INTO prototype_approval_audit(target, attempt, claimed_actor, decision, outcome, sequence)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const claim = db.prepare(`
    INSERT OR IGNORE INTO prototype_approval_audit(target, attempt, claimed_actor, decision, outcome)
    VALUES (?, ?, ?, ?, 'claimed')
  `);
  const recorded = db.prepare(`
    SELECT sequence FROM prototype_approval_audit WHERE attempt = ? AND outcome = 'dispatch-recorded'
  `);
  const targetKey = ({ environmentId, projectId, threadId, requestId }) =>
    JSON.stringify([environmentId, projectId, threadId, requestId].map((id) => identifier(id) ? id : null));

  return {
    async respond(input) {
      const { environmentId, projectId, threadId, requestId, decision, claimedActor } = input;
      const target = targetKey(input);
      const record = (outcome, attempt = null, sequence = null) => {
        insert.run(
          target, attempt, identifier(claimedActor) ? claimedActor : null,
          decision === "accept" || decision === "decline" ? decision : null, outcome, sequence,
        );
        return { outcome, attempt, sequence, identityVerified: false };
      };

      if (![environmentId, projectId, threadId, requestId, claimedActor].every(identifier) ||
          (decision !== "accept" && decision !== "decline"))
        return record("invalid-request");

      const scope = () => {
        try {
          return roleRefusal(readRoles(environmentId), claimedActor, projectId, threadId);
        } catch {
          return "roles-unavailable";
        }
      };
      const initialRefusal = scope();
      if (initialRefusal) return record(initialRefusal);

      let pending;
      try {
        const observation = await adapter.readPending({ environmentId, projectId, threadId, requestId });
        // Own a snapshot: an adapter or role lookup must not mutate the card
        // between choice validation and handing it to a conditional transport.
        pending = observation == null ? null : structuredClone(observation);
      } catch {
        return record("preflight-unavailable");
      }
      if (!pending || targetKey(pending) !== target || pending.status !== "pending" ||
          !approvalKinds.has(pending.kind) || pending.responseCapability?.type !== "live" ||
          !identifier(pending.responseCapability.providerSessionId))
        return record("not-actionable");

      // Native defaults apply only when the matching approval item omits options.
      if (pending.options !== undefined && (!Array.isArray(pending.options) ||
          !pending.options.some((option) => option?.decision === decision)))
        return record("decision-unavailable");

      const currentRefusal = scope();
      if (currentRefusal) return record(currentRefusal);

      // Only a conditional operation may act. Its executor must check the
      // bound request and offered decision in the same operation that commits it.
      if (typeof adapter.dispatchIfCurrent !== "function")
        return record("environment-binding-unavailable");

      // One durable claim per exact target, across concurrent callers and reopen.
      const attempt = randomUUID();
      if (!claim.run(target, attempt, claimedActor, decision).changes) return record("duplicate");

      record("dispatching", attempt);
      try {
        const result = await adapter.dispatchIfCurrent({
          type: "runtime-request.respond", commandId: attempt, threadId, requestId, decision,
        }, {
          // A conditional transport needs the exact observed authority context;
          // native runtime-request.respond itself does not carry these fields.
          environmentId, projectId, threadId, requestId,
          nodeId: pending.nodeId ?? null,
          itemId: pending.itemId ?? null,
          providerSessionId: pending.responseCapability.providerSessionId,
          options: pending.options === undefined ? undefined : structuredClone(pending.options),
          decision,
        });
        if (result?.outcome === "choice-withdrawn")
          return record("choice-withdrawn", attempt);
        const sequence = confirmationSequence(result);
        if (sequence !== null) return record("dispatch-recorded", attempt, sequence);
      } catch {
        // An adapter error alone does not prove the command failed before commit.
      }
      return record("dispatch-unknown", attempt);
    },

    // A sequence cannot establish delivery. Only separate, correlated evidence can.
    async observeDelivery(attempt) {
      const dispatch = recorded.get(attempt);
      if (!dispatch) return "unverified";
      const result = await adapter.readDelivery(attempt);
      if (result?.attempt !== attempt || result.sequence !== dispatch.sequence ||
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
