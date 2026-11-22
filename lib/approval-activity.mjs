import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { approvalSnapshot, canChooseApproval, matchApproval } from "../public/native-approval.js";
import { confirmationSequence } from "../public/confirmation.js";
import { isApprovalTarget, registeredApprover } from "../public/team-roles.js";

const shellThreads = (shell) => [...shell.threads, ...(shell.archivedThreads || [])];
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const approvalDigest = (card) => createHash("sha256").update(approvalSnapshot(card)).digest("hex");
const activityId = ({ expectedEnvironmentId, projectId, threadId, requestId, approverThreadId, reviewedCard }) =>
  "approval-activity-" + createHash("sha256").update(JSON.stringify(
    [expectedEnvironmentId, projectId, threadId, requestId, approverThreadId, reviewedCard],
  )).digest("hex");

export const approvalCheckInterval = 180_000;
const shellArgument = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const brokerScript = fileURLToPath(new URL("../scripts/approval-broker.mjs", import.meta.url));

export function formatApprovalActivity(
  { expectedEnvironmentId: environmentId, projectId, threadId, requestId, approverThreadId },
  { node = process.execPath, script = brokerScript,
    deskData = resolve(process.env.DESK_DATA || resolve(homedir(), ".local/share/t3shepard/desk")) } = {},
) {
  const target = [approverThreadId, environmentId, projectId, threadId, requestId];
  if (![...target, node, script, deskData].every(value =>
    typeof value === "string" && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value)))
    fail(400, "The approval client or target cannot be represented as a single shell argument.");
  const setTarget = "set -- " + target.map(shellArgument).join(" ");
  const command = `DESK_DATA=${shellArgument(deskData)} ${shellArgument(node)} ${shellArgument(script)}`;
  return [
    "Approval activity for the registered Approvals lane. The broker can check every " +
      approvalCheckInterval / 1000 + " seconds. A check only routes review activity.",
    "Exact claimedActor (first argument for review and respond): " + JSON.stringify(approverThreadId),
    "Review argument order: claimedActor, environmentId, projectId, threadId, requestId.",
    "Respond argument order: claimedActor, environmentId, projectId, threadId, requestId, DECISION, REVIEWED_CARD.",
    "The claimant is a procedural claim under shared-UID trust. Use these exact request arguments.",
    "First read the current card with review. These commands use the existing broker socket and need no credential.",
    "Run the review block as its own shell call:",
    "```sh",
    "unset DECISION REVIEWED_CARD ATTEMPT",
    setTarget,
    command + ' review "$@"',
    "```",
    "Proceed only on review-ready. Assess the action and warnings in the context of this one request. " +
      "Replace the two empty assignments below with the one offered accept or decline you chose and the digest from that exact review. " +
      "Run the entire respond block as a separate shell call. It sets the same target again. Leave unclear, missing, changed or unsupported requests pending for the owner.",
    "```sh",
    "DECISION=''",
    "REVIEWED_CARD=''",
    setTarget,
    'if [ "$DECISION" != accept ] && [ "$DECISION" != decline ] || [ -z "$REVIEWED_CARD" ]; then',
    "  printf '%s\\n' 'Set one offered decision and the exact review digest first.' >&2",
    "  exit 2",
    "fi",
    command + ' respond "$@" "$DECISION" "$REVIEWED_CARD"',
    "```",
    "Never approve yourself or use a session or permanent grant. Registered worker and Coordinator targets can be reviewed across projects. " +
      "VP and Approvals targets go to the owner. Preserve explicit denials.",
    "If the send is unconfirmed or duplicate, do not replay it. If there is an attempt ID, replace the empty assignment and run the inspect block separately:",
    "```sh",
    "ATTEMPT=''",
    '[ -n "$ATTEMPT" ] || exit 2',
    command + " inspect " + shellArgument(approverThreadId) + ' "$ATTEMPT"',
    "```",
    "Record the result, then reconcile uncertain outcomes with the owner in T3. A dispatch sequence alone does not establish provider delivery.",
    JSON.stringify({ environmentId, projectId, threadId, requestId }),
  ].join("\n");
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
  const id = activityId(input);
  const message = {
    type: "message.dispatch", commandId: id, messageId: id, threadId: approverThreadId,
    text: formatApprovalActivity(input),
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
          beforeSend?.(id);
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

export function createApprovalActivityPoller({ db, environmentId, approverThreadId, exchange, readRoles }) {
  db.exec(`CREATE TABLE IF NOT EXISTS approval_activity_handoffs (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, project TEXT NOT NULL, thread TEXT NOT NULL,
    request TEXT NOT NULL, recipient TEXT NOT NULL, outcome TEXT NOT NULL, sequence INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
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
  async function poll() {
    const counts = { recorded: 0, unavailable: 0 };
    const initial = scope();
    if (stopped || !initial) return counts;
    const [shell] = await exchange(environmentId, [
      { tag: "orchestration.subscribeShell", payload: {}, snapshot: true },
    ]);
    const eligible = new Map();
    for (const binding of initial.bindings) {
      if (binding.thread === approverThreadId || !isApprovalTarget(binding.role) ||
          initial.bindings.filter(candidate => candidate.thread === binding.thread).length !== 1) continue;
      eligible.set(binding.thread, binding.project);
    }
    for (const thread of shell.threads) {
      if (stopped || !scope()) break;
      if (thread.archivedAt || !thread.pendingRuntimeRequest || eligible.get(thread.id) !== thread.projectId) continue;
      try {
        const [projection] = await exchange(environmentId, [
          { tag: "orchestration.getThreadProjection", payload: { threadId: thread.id } },
        ]);
        for (const request of projection.runtimeRequests ?? []) {
          if (stopped || !scope()) return counts;
          const target = { environmentId, projectId: thread.projectId, threadId: thread.id, requestId: request.id };
          const card = matchApproval(projection, target);
          if (!["accept", "decline"].some(choice => canChooseApproval(card, choice))) continue;
          const input = { ...target, expectedEnvironmentId: environmentId, approverThreadId, reviewedCard: approvalDigest(card) };
          const id = activityId(input);
          if (seen.get(id)) continue;
          try {
            const { sequence } = await deliverApprovalActivity(input, {
              exchange, readRoles,
              beforeSend() {
                if (stopped || !claim.run(id, environmentId, thread.projectId, thread.id, request.id, approverThreadId).changes)
                  fail(409, "Activity was stopped or already attempted.");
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
    check() {
      return flight ??= poll().finally(() => { flight = null; });
    },
    stop() {
      stopped = true;
      return flight;
    },
  };
}
