import { approvalTargetBinding, delegatedApprovalParent } from "./approval-delegation.mjs";
import { encodeApprovalRequestId } from "./approval-request-token.mjs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { approvalKinds, approvalSnapshot, canChooseApproval, matchApproval, offersApprovalDecision, validApprovalRequestId } from "../public/native-approval.js";
import { confirmationSequence } from "../public/confirmation.js";
import { isApprovalTarget, isApprovalsRole, registeredApprover } from "../public/team-roles.js";

const shellThreads = (shell) => [...shell.threads, ...(shell.archivedThreads || [])];
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const approvalDigest = (card) => createHash("sha256").update(approvalSnapshot(card)).digest("hex");
export const approvalActivityId = ({ expectedEnvironmentId, projectId, threadId, requestId, approverThreadId, reviewedCard }) =>
  "approval-activity-" + createHash("sha256").update(JSON.stringify(
    [expectedEnvironmentId, projectId, threadId, requestId, approverThreadId, reviewedCard],
  )).digest("hex");

export const initialSnapshotTimeoutMs = 120_000;
export const approvalCardTimeoutMs = 4000;

const shellArgument = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const brokerScript = fileURLToPath(new URL("../scripts/approval-broker.mjs", import.meta.url));

export function formatApprovalActivity(
  { expectedEnvironmentId: environmentId, projectId, threadId, requestId, approverThreadId },
  { node = process.execPath, script = brokerScript, handoffReference,
    deskData = resolve(process.env.DESK_DATA || resolve(homedir(), ".local/share/t3shepard/desk")) } = {},
) {
  if (handoffReference !== undefined && !isApprovalHandoffReference(handoffReference))
    fail(400, "Invalid approval handoff reference.");
  const target = handoffReference ? [approverThreadId, handoffReference]
    : [approverThreadId, environmentId, projectId, threadId, encodeApprovalRequestId(requestId)];
  if (![...target, node, script, deskData].every(value =>
    typeof value === "string" && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value)))
    fail(400, "The approval client or target cannot be represented as a single shell argument.");
  const literalTarget = target.map(shellArgument).join(" ");
  const command = `DESK_DATA=${shellArgument(deskData)} ${shellArgument(node)} ${shellArgument(script)}`;
  return [
    "Approval activity for the registered Approvals lane. The watcher routes review activity as pending requests appear.",
    "Exact claimedActor (first argument for review and respond): " + JSON.stringify(approverThreadId),
    handoffReference ? "Copy the handoff reference verbatim. The broker looks up the exact stored card." : "Review argument order: claimedActor, environmentId, projectId, threadId, opaque request token.",
    handoffReference ? "Respond uses the same handoff reference and the fresh review digest." : "Respond argument order: claimedActor, environmentId, projectId, threadId, opaque request token, DECISION, REVIEWED_CARD.",
    "The claimant is a procedural claim under shared-UID trust. Copy the supplied command verbatim.",
    "First read the current card with review. These commands use the existing broker socket and need no credential.",
    ...(handoffReference ? ["If the handoff is unavailable, retry only the read-only review after the message is visible, or use the owner’s T3 view."] : []),
    "Run the review block as its own shell call:",
    "```sh",
    command + (handoffReference ? " review-handoff " : " review-v1 ") + literalTarget,
    "```",
    "Proceed only on review-ready. Assess the action and warnings in the context of this one request. " +
      "Replace only the final two empty quoted arguments with one offered accept or decline and the digest from that exact review. " +
      "Run the entire respond line in a separate shell call. Leave unclear, missing, changed or unsupported requests pending for the owner.",
    "```sh",
    command + (handoffReference ? " respond-handoff " : " respond-v1 ") + literalTarget + " '' ''",
    "```",
    "Never approve yourself or use a session or permanent grant. Registered worker and Coordinator targets can be reviewed across projects. " +
      "VP and Approvals targets go to the owner. Preserve explicit denials.",
    "If the send is unconfirmed or duplicate, do not replay it. If there is an attempt ID, replace the final empty quoted argument and run the inspect block separately:",
    "```sh",
    command + " inspect " + shellArgument(approverThreadId) + " ''",
    "```",
    "Record the result, then reconcile uncertain outcomes with the owner in T3. A dispatch sequence alone does not establish provider delivery.",
    JSON.stringify({ environmentId, projectId, threadId, requestId }),
  ].join("\n");
}

export const isApprovalHandoffReference = ref => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref);

export function registeredHandoffRecipient(roles, claimedActor) {
  const approvers = roles.filter(registeredApprover);
  if (approvers.length === 1 && approvers[0].thread === claimedActor &&
      roles.filter(role => role.thread === claimedActor).length === 1) return approvers[0];
  return null;
}

export function resolveApprovalHandoff(db, readRoles, { handoffReference, claimedActor }) {
  if (!isApprovalHandoffReference(handoffReference) || typeof claimedActor !== "string" ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approval_activity_handoffs'").get()) return null;
  const id = "approval-activity-" + handoffReference;
  const target = db.prepare(`SELECT environment_id AS environmentId, project AS projectId,
    thread AS threadId, request AS requestId FROM approval_activity_handoffs
    WHERE id=? AND recipient=? AND outcome IN ('dispatch-recorded','message-observed')`).get(id, claimedActor);
  if (!target) return null;
  if (!registeredHandoffRecipient(readRoles(target.environmentId), claimedActor)) return null;
  return { ...target, claimedActor };
}

const textHash = text => createHash("sha256").update(text).digest("hex");
export async function reconcileApprovalHandoff(db, readRoles, input, exchange) {
  const ready = () => resolveApprovalHandoff(db, readRoles, input);
  const target = ready();
  if (target || !exchange || !isApprovalHandoffReference(input.handoffReference) ||
      typeof input.claimedActor !== "string" ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approval_activity_message_proofs'").get()) return target;
  const id = "approval-activity-" + input.handoffReference;
  const pending = db.prepare(`SELECT h.environment_id AS environmentId, p.recipient_project AS projectId, p.text_hash AS textHash
    FROM approval_activity_handoffs h JOIN approval_activity_message_proofs p ON h.id=p.id
    WHERE h.id=? AND h.recipient=? AND h.outcome='unconfirmed'`).get(id, input.claimedActor);
  if (!pending) return ready();
  const stillBound = () => {
    const recipient = registeredHandoffRecipient(readRoles(pending.environmentId), input.claimedActor);
    return recipient?.project === pending.projectId;
  };
  if (!stillBound()) return null;
  try {
    const [projection] = await exchange(pending.environmentId, [
      { tag: "orchestration.getThreadProjection", payload: { threadId: input.claimedActor } },
    ]);
    const thread = projection?.thread;
    const messages = Array.isArray(projection?.messages) ? projection.messages.filter(message => message.id === id) : [];
    if (thread?.id === input.claimedActor && thread.projectId === pending.projectId && !thread.archivedAt && !thread.deletedAt &&
        messages.length === 1 && messages[0].threadId === input.claimedActor && messages[0].role === "user" &&
        typeof messages[0].text === "string" && textHash(messages[0].text) === pending.textHash && stillBound())
      db.prepare("UPDATE approval_activity_handoffs SET outcome='message-observed' WHERE id=? AND recipient=? AND outcome='unconfirmed'")
        .run(id, input.claimedActor);
  } catch {
    // A read failure cannot justify re-sending or releasing a claim.
  }
  return ready();
}

export function matchesApprovalHandoff(reference, target, reviewedCard) {
  return typeof reviewedCard === "string" && /^[a-f0-9]{64}$/.test(reviewedCard) &&
    approvalActivityId({ ...target, expectedEnvironmentId: target.environmentId,
      approverThreadId: target.claimedActor, reviewedCard }) === "approval-activity-" + reference;
}

export async function deliverApprovalActivity(input, { exchange, readRoles, beforeSend }) {
  const { expectedEnvironmentId, projectId, threadId, requestId, approverThreadId, reviewedCard } = input;
  const verifyRoles = () => {
    const bindings = readRoles(expectedEnvironmentId);
    const recipients = bindings.filter(registeredApprover);
    const targets = bindings.filter((binding) => binding.thread === threadId);
    if (recipients.length !== 1 || recipients[0].thread !== approverThreadId ||
        bindings.filter((binding) => binding.thread === approverThreadId).length !== 1 ||
        approverThreadId === threadId || targets.length !== 1 ||
        targets[0].project !== projectId || !isApprovalTarget(targets[0].role))
      fail(409, "The approval or its registered recipient is outside Approvals scope.");
    return recipients[0].project;
  };
  const recipientProject = verifyRoles();
  let sendAttempted = false;
  const stillBound = () => {
    if (verifyRoles() !== recipientProject)
      fail(409, "The Approvals binding changed. Refresh Questions.");
  };
  const id = approvalActivityId(input);
  const message = {
    type: "message.dispatch", commandId: id, messageId: id, threadId: approverThreadId,
    text: formatApprovalActivity(input, beforeSend ? { handoffReference: id.slice("approval-activity-".length) } : undefined),
    attachments: [], createdBy: "user", creationSource: "web",
    dispatchMode: { type: "queue_after_active" },
  };
  try {
    const [, , , receipt] = await exchange(expectedEnvironmentId, [
      {
        tag: "orchestration.subscribeShell", payload: {}, snapshot: true,
        validate(shell) {
          for (const [id, project] of [[approverThreadId, recipientProject], [threadId, projectId]]) {
            const projects = shell.projects.filter((entry) => entry.id === project);
            const threads = shellThreads(shell).filter((entry) => entry.id === id);
            if (projects.length !== 1 || projects[0].archivedAt || threads.length !== 1 ||
                threads[0].archivedAt || threads[0].projectId !== project)
              fail(409, "The approval or its recipient no longer belongs to an active project.");
          }
        },
      },
      {
        tag: "orchestration.getThreadProjection", payload: { threadId: approverThreadId },
        validate({ thread }) {
          if (thread?.id !== approverThreadId || thread.projectId !== recipientProject ||
              thread.archivedAt || thread.deletedAt) fail(409, "The Approvals thread is unavailable.");
        },
      },
      {
        tag: "orchestration.getThreadProjection", payload: { threadId },
        validate(projection) {
          const card = matchApproval(projection, { environmentId: expectedEnvironmentId, projectId, threadId, requestId });
          if (!["accept", "decline"].some((decision) => canChooseApproval(card, decision)) ||
              approvalDigest(card) !== reviewedCard)
            fail(409, "The pending approval changed. Refresh Questions.");
        },
      },
      {
        tag: "orchestration.dispatchCommand", payload: message,
        onSendAttempt() {
          stillBound();
          beforeSend?.(id, message, recipientProject);
          sendAttempted = true;
        },
      },
    ]);
    const sequence = confirmationSequence(receipt);
    if (sequence === null) throw new Error("No dispatch sequence");
    return { sequence };
  } catch (error) {
    if (error.status) throw error;
    fail(503, sendAttempted
      ? "Approval activity delivery is unconfirmed. Check the Approvals thread before retrying."
      : "T3 could not verify the approval activity target. Refresh Questions.");
  }
}

export function createApprovalActivityPoller({ db, environmentId, approverThreadId, exchange, readRoles, automatic }) {
  db.exec(`CREATE TABLE IF NOT EXISTS approval_activity_handoffs (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, project TEXT NOT NULL, thread TEXT NOT NULL,
    request TEXT NOT NULL, recipient TEXT NOT NULL, outcome TEXT NOT NULL, sequence INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS approval_activity_message_proofs (
    id TEXT PRIMARY KEY, recipient_project TEXT NOT NULL, text_hash TEXT NOT NULL
  )`);
  const saveProof = db.prepare("INSERT INTO approval_activity_message_proofs VALUES (?,?,?)");
  const claim = db.prepare(`INSERT OR IGNORE INTO approval_activity_handoffs
    (id, environment_id, project, thread, request, recipient, outcome) VALUES (?,?,?,?,?,?,'unconfirmed')`);
  const seen = db.prepare("SELECT 1 FROM approval_activity_handoffs WHERE id=?");
  const record = db.prepare("UPDATE approval_activity_handoffs SET outcome='dispatch-recorded', sequence=? WHERE id=?");
  let flight, stopped = false;
  const scope = () => {
    const bindings = readRoles(environmentId);
    const recipients = bindings.filter(registeredApprover);
    if (recipients.length !== 1 || recipients[0].thread !== approverThreadId ||
        bindings.filter(binding => binding.thread === approverThreadId).length !== 1) return null;
    return { recipient: recipients[0], bindings };
  };
  function automaticTarget(bindings, thread, projection) {
    const unbound = !bindings.some(binding => binding.thread === thread.id);
    if (unbound && !projection) return thread.delegatedHint || delegatedApprovalParent(thread) ? {} : null;
    const parentId = unbound ? delegatedApprovalParent(projection?.thread) : null;
    const target = approvalTargetBinding(bindings, thread.projectId, thread.id, parentId);
    if (!target) return null;
    const { role } = target;
    if (thread.id === approverThreadId) return { exception: "self-approval" };
    if (role.toLowerCase() === "vp" || isApprovalsRole(role)) return { exception: "owner-reserved" };
    return isApprovalTarget(role) ? { parentId } : null;
  }

  async function decide(projection, request, target, classification, isCurrent, isRecoveryCurrent) {
    if (request?.status !== "pending" || request.decision != null || !approvalKinds.has(request.kind)) return;
    const input = { ...target, claimedActor: approverThreadId };
    if (classification.exception) return automatic.recordAutomaticException(input, classification.exception);
    if (!validApprovalRequestId(request.id)) return automatic.recordAutomaticException(input, "request-id-out-of-budget");
    const card = matchApproval(projection, target);
    if (!card || card.cardStatus !== "waiting") return;
    if (!offersApprovalDecision(card.options, "accept")) return automatic.recordAutomaticException(input, "accept-not-offered");
    if (!canChooseApproval(card, "accept")) return;
    if (classification.parentId) card.delegatedParentId = classification.parentId;
    return automatic.respond({ ...input, decision: "accept", reviewedCard: approvalDigest(card) },
      undefined, { card, isCurrent, isRecoveryCurrent });
  }

  async function poll(threads, isCurrent, isRecoveryCurrent, projectionRetry) {
    const counts = { recorded: 0, unavailable: 0 };
    const initial = scope();
    if (stopped || !initial) return counts;
    const eligible = new Map();
    if (!automatic) for (const binding of initial.bindings) {
      if (binding.thread === approverThreadId || !isApprovalTarget(binding.role) ||
          initial.bindings.filter(candidate => candidate.thread === binding.thread).length !== 1) continue;
      eligible.set(binding.thread, binding.project);
    }
    for (const thread of threads) {
      const current = scope();
      if (stopped || !current) break;
      if (!isCurrent(thread) || thread.archivedAt || (!thread.pendingRuntimeRequest && !thread.probe) ||
          (automatic ? !automaticTarget(current.bindings, thread) : eligible.get(thread.id) !== thread.projectId)) continue;
      let projection;
      try {
        [projection] = await exchange(environmentId, [
          { tag: "orchestration.getThreadProjection", payload: { threadId: thread.id } },
        ], approvalCardTimeoutMs);
      } catch (error) {
        counts.unavailable++;
        if (!stopped && isCurrent(thread)) projectionRetry?.unavailable(thread, error);
        continue;
      }
      try {
        if (automatic && (projection?.thread?.id !== thread.id || projection.thread.projectId !== thread.projectId ||
            projection.thread.archivedAt || projection.thread.deletedAt)) continue;
        for (const request of projection.runtimeRequests ?? []) {
          // The short retry belongs to one shell hint, even if the projection
          // also contains another pending request on the same thread.
          if (projectionRetry?.isRetry(thread) && request?.id !== thread.pendingRuntimeRequest.id) continue;
          const current = scope();
          if (stopped || !current) return counts;
          if (!isCurrent(thread)) break;
          const target = { environmentId, projectId: thread.projectId, threadId: thread.id, requestId: request?.id };
          if (automatic) {
            const classification = automaticTarget(current.bindings, thread, projection);
            if (!classification) break;
            const result = await decide(projection, request, target, classification,
              () => !stopped && isCurrent(thread), () => !stopped && isRecoveryCurrent(thread, target.requestId));
            if (result?.outcome === "dispatch-recorded") counts.recorded++;
            else if (result && result.outcome !== "duplicate") counts.unavailable++;
            continue;
          }
          const card = matchApproval(projection, target);
          if (!["accept", "decline"].some(choice => canChooseApproval(card, choice))) continue;
          const input = { ...target, expectedEnvironmentId: environmentId, approverThreadId, reviewedCard: approvalDigest(card) };
          const id = approvalActivityId(input);
          if (seen.get(id)) continue;
          try {
            const { sequence } = await deliverApprovalActivity(input, {
              // The final socket also verifies a full shell before reading its two cards.
              exchange: (env, commands) => exchange(env, commands, initialSnapshotTimeoutMs, approvalCardTimeoutMs),
              readRoles,
              beforeSend(_, message, recipientProject) {
                if (!isCurrent(thread)) fail(409, "Activity target changed.");
                db.exec("BEGIN IMMEDIATE");
                try {
                  if (stopped || !claim.run(id, environmentId, thread.projectId, thread.id, request.id, approverThreadId).changes)
                    fail(409, "Activity was stopped or already attempted.");
                  saveProof.run(id, recipientProject, textHash(message.text));
                  db.exec("COMMIT");
                } catch (error) {
                  db.exec("ROLLBACK");
                  throw error;
                }
              },
            });
            record.run(sequence, id);
            counts.recorded++;
          } catch {
            counts.unavailable++;
          }
        }
      } catch {
        counts.unavailable++;
      }
    }
    return counts;
  }
  return {
    check(threads, isCurrent = () => true,
      isRecoveryCurrent = (thread, requestId) => isCurrent(thread) && thread.pendingRuntimeRequest?.id === requestId,
      projectionRetry) {
      return flight ??= poll(threads, isCurrent, isRecoveryCurrent, projectionRetry).finally(() => { flight = null; });
    },
    stop() {
      stopped = true;
      return flight;
    },
  };
}
