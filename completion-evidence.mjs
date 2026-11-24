import { completionDestination, completionNoticeText } from "./completion-shell-wake.mjs";

import { completionCommandId } from "./completion-candidates.mjs";

const laneId = value => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 512 &&
  value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const intervalLimit = 256;

const readCompletions = `
  SELECT e.sequence, json_extract(e.payload_json, '$.id') AS run
  FROM orchestration_events e
  WHERE e.application_event_version=2 AND e.aggregate_kind='thread' AND e.stream_id=?
    AND e.sequence>? AND e.sequence<=? AND e.event_type='run.updated'
    AND json_extract(e.payload_json, '$.status')='completed'
  ORDER BY e.sequence
  LIMIT ${intervalLimit + 1}
`;

function receiptEvidence(native, item) {
  if (!identifier(item.run) || (!item.sweep_status && !identifier(item.result_message)) ||
      item.command_id !== completionCommandId([item.environment, item.project, item.source, item.run])) return { outcome: "uncertain" };
  const expected = completionNoticeText(item, item.result_message);
  const receipt = native.prepare(`
    SELECT r.result_sequence AS sequence
    FROM orchestration_command_receipts r
    WHERE r.command_id=? AND r.command_type='message.dispatch' AND r.status='accepted'
      AND r.aggregate_kind='thread' AND r.aggregate_id=?
      AND EXISTS (
        SELECT 1 FROM orchestration_events e WHERE e.sequence=r.result_sequence
          AND e.command_id=r.command_id AND e.aggregate_kind='thread'
          AND e.stream_id=r.aggregate_id AND e.application_event_version=2
      )
  `).get(item.command_id, item.coordinator);
  if (!sequence(receipt?.sequence) || receipt.sequence === 0) return { outcome: "uncertain" };
  const matching = native.prepare(`
    SELECT count(*) AS messages, sum(
      json_extract(payload_json,'$.threadId')=? AND json_extract(payload_json,'$.role')='user'
      AND json_extract(payload_json,'$.text')=?
    ) AS matching
    FROM orchestration_events
    WHERE command_id=? AND stream_id=? AND aggregate_kind='thread' AND application_event_version=2
      AND event_type='message.updated' AND sequence<=?
      AND json_extract(payload_json,'$.id')=?
  `).get(item.coordinator, expected, item.command_id, item.coordinator, receipt.sequence, item.command_id);
  return matching.messages === 1 && matching.matching === 1 ? { outcome: "receipt-and-exact-message-event", sequence: receipt.sequence }
    : { outcome: "uncertain" };
}

// Advisory evidence only. The caller supplies independent provenance for the
// three captured databases. The native DB does not attest the environment ID.
export function inspectCompletionEvidence({ native, roles, outbox, environment, project, source, after, through }) {
  if (!laneId(environment) || !identifier(project) || !laneId(source) ||
      !sequence(after) || !sequence(through) || through <= after) throw new Error("Invalid evidence scope.");
  const bindings = roles.prepare("SELECT project, role, thread FROM bindings WHERE environment_id=? AND until IS NULL").all(environment);
  const coordinator = completionDestination(bindings, project, source);
  const report = { environment, project, source, coordinator, after, through,
    coverage: "unproven", completions: [], uncertain: [] };
  if (!coordinator) return { ...report, status: "routing-unverified" };

  const prior = outbox.prepare(`
    SELECT status, coordinator, validated FROM completion_candidates
    WHERE environment=? AND project=? AND source=? AND run=?
  `);
  native.exec("BEGIN");
  try {
    const thread = native.prepare(`
      SELECT project_id, archived_at, deleted_at, payload_json
      FROM orchestration_v2_projection_threads WHERE thread_id=?
    `);
    const active = id => {
      const row = thread.get(id);
      if (!row || row.project_id !== project || row.archived_at != null || row.deleted_at != null) return false;
      const payload = JSON.parse(row.payload_json);
      return payload.id === id && payload.projectId === project && payload.delegatedFrom == null &&
        (payload.lineage?.relationshipToParent === null || payload.lineage?.relationshipToParent === "fork") &&
        payload.lineage.sideChat !== true;
    };
    const activeProject = native.prepare("SELECT 1 FROM projection_projects WHERE project_id=? AND archived_at IS NULL AND deleted_at IS NULL");
    if (!activeProject.get(project) || !active(source) || !active(coordinator))
      return { ...report, status: "routing-unverified" };
    const sweepLedger = outbox.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='completion_shell_swept'").get();
    const unresolved = outbox.prepare(`
      SELECT c.*, o.result_message${sweepLedger ? ", s.sweep_status" : ""} FROM completion_candidates c
      JOIN completion_shell_observations o USING(command_id)
      ${sweepLedger ? "LEFT JOIN completion_shell_swept s USING(command_id)" : ""}
      WHERE c.validated=1 AND c.environment=? AND c.project=? AND c.source=?
        AND c.coordinator=? AND c.status='uncertain'
      ORDER BY c.rowid LIMIT ${intervalLimit + 1}
    `).all(environment, project, source, coordinator);
    if (unresolved.length > intervalLimit) report.uncertainStatus = "over-budget";
    else report.uncertain = unresolved.map(item => ({ commandId: item.command_id, ...receiptEvidence(native, item) }));
    const boundary = native.prepare(`
      SELECT 1 FROM orchestration_events WHERE sequence=? AND application_event_version=2
      AND aggregate_kind='thread' AND stream_id=?
    `);
    if (!boundary.get(after, source) || !boundary.get(through, source))
      return { ...report, status: "interval-boundary-unavailable" };
    const events = native.prepare(readCompletions).all(source, after, through);
    if (events.length > intervalLimit) return { ...report, status: "interval-over-budget" };

    const run = native.prepare(`
      SELECT payload_json, completed_at FROM orchestration_v2_projection_runs
      WHERE run_id=? AND thread_id=? AND status='completed'
    `);
    const unique = new Map();
    for (const event of events) {
      if (!identifier(event.run)) continue;
      const record = run.get(event.run, source);
      if (!record || !Number.isFinite(Date.parse(record.completed_at))) continue;
      const payload = JSON.parse(record.payload_json);
      if (payload.id !== event.run || payload.threadId !== source || payload.status !== "completed" ||
          payload.delegatedTaskId != null) continue;
      const item = prior.get(environment, project, source, event.run);
      const outboxStatus = !item ? "no-row" : item.validated !== 1 ? "unvalidated-row" :
        item.coordinator !== coordinator ? "different-recipient" : item.status;
      unique.set(event.run, { run: event.run, sequence: event.sequence, outboxStatus });
    }
    report.completions = [...unique.values()];
    return { ...report, status: "retained-evidence-only" };
  } finally {
    native.exec("ROLLBACK");
  }
}
