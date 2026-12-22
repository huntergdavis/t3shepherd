import { setTimeout as delay } from "node:timers/promises";
import { boundedRetryJitter } from "./lib/retry-jitter.mjs";
import { createWakeTriage } from "./lib/decisions/wake-triage.mjs";
import { t3SocketFailureKind } from "./lib/t3-socket.mjs";
import { candidateStore } from "./completion-candidates.mjs";
import { isWorkerRole } from "./public/team-roles.js";
import { approvalNotices, eventText, exactHeadChecks, finishedBuilds, githubEvents, journalBuilds, retainedBuildPage } from "./completion-events.mjs";
import { checksGreen } from "./lib/merge-broker.mjs";
import { confirmationSequence } from "./public/confirmation.js";

const linkPart = value => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const id = value => typeof value === "string" && value.length > 0 && value.length <= 512 &&
  value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);
const active = item => item && !item.archivedAt && !item.deletedAt;
const byId = (items, value) => items?.filter(item => item.id === value) ?? [];
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const observationRetryMs = [100, 500, 2000];
const observationLifetimeMs = 10_000;
const observationLimit = 256;
// Legacy rows claimed before redelivery keep their two read-only checks.
const repeatReadbackMs = 90_000;
// A claim whose send was not confirmed is redelivered with the same command and
// message ID. T3 stores one receipt per command ID with the message in a single
// transaction, so a resend either replays the earlier receipt or writes the one message.
const redeliveryInitialMs = 20_000;
const redeliveryBaseMs = 20_000;
const redeliveryMaxMs = 10 * 60_000;
const redeliveryCheckMs = 15_000;
const readbackBatchLimit = 4;
const laneDiagnosticLimit = 64;
const readbacks = Symbol("receipt read-back");
const sweepIntervalMs = 90_000;
const sweepWindowMs = 6 * 60 * 60_000;
// Native T3 reports a delegated task to its parent itself, about 8 s after the child
// run ends in production traces. The 15 s scan stages a delegate this long after its
// run ends and wakes the Coordinator only when that report is absent.
const delegateGraceMs = 30_000;
export const declinedReason = "completion-wake:declined";
// T3 wraps a dispatchCommand in an Effect Exit. A recorded terminal rejection is a Failure
// whose cause's error _tag matches /PreviouslyRejected/i (wire tag OrchestratorCommandPreviouslyRejectedError).
// Any other Failure (defect, server exit) is transient/unrecorded and must not be treated as a decline.
// Exit shape: { _tag: "Exit", requestId, exit: { _tag: "Success"|"Failure", cause: [{ _tag: "Fail", error: { _tag } }] } }
// (see test/questions-view.test.mjs projectionExit/installProjectionSocket).
export function isRecordedRejection(exit) {
  if (!exit || exit._tag !== "Failure") return false;
  const causes = Array.isArray(exit.cause) ? exit.cause : [];
  const first = causes[0];
  const error = first && first._tag === "Fail" ? first.error : first;
  const tag = typeof error?._tag === "string" ? error._tag : "";
  return /PreviouslyRejected/i.test(tag);
}
export const transientDispatchError = "completion-wake:transient-dispatch";

class Settled extends Error {
  constructor(outcome) {
    super("Completion wake settled: " + outcome);
    this.outcome = outcome;
  }
}
const acceptedOutcomes = new Set(["delivered", "redelivered", "read-back"]);

const eligibleLane = thread => active(thread) && !thread.delegatedFrom &&
  thread.lineage?.relationshipToParent !== "subagent" && !thread.lineage?.sideChat;
const delegatedPrefix = "thread:delegated-task:";
// Only delegate_task children carry a native task node that reports back to the parent.
function delegateTask(thread) {
  const node = thread?.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : null;
  if (typeof node === "string" && node.startsWith("node:delegated-task:") && id(node)) return node;
  if (typeof thread?.id === "string" && thread.id.startsWith(delegatedPrefix) && id(thread.id))
    return "node:delegated-task:" + thread.id.slice(delegatedPrefix.length);
  return null;
}
const delegateLane = (thread, parent) => active(thread) && !thread.delegatedFrom && !thread.lineage?.sideChat &&
  thread.lineage?.relationshipToParent === "subagent" && thread.lineage.parentThreadId === parent &&
  linkPart(parent) && id(thread.id) && Boolean(delegateTask(thread));

function backgroundProgress(view, run, shell) {
  if (shell?.latestRunId === run.id && shell.latestRunBackgroundWake) return true;
  const messages = view.messages ?? [];
  const start = messages.find(message => message.id === run.userMessageId && message.threadId === run.threadId);
  return start?.delegatedCompletion == null && start?.notification?.outcome === "updated" &&
    ["background_task", "command", "monitor"].includes(start.notification.source?.kind) &&
    !messages.some(message => message.threadId === run.threadId && message.runId === run.id && message.createdBy === "user");
}

function destination(roles, project, source, refuse = () => null) {
  const workers = roles.filter(role => role.thread === source);
  if (!workers.length) return refuse("source-unregistered");
  if (workers.length !== 1) return refuse("source-ambiguous");
  if (workers[0].project !== project) return refuse("source-project-mismatch");
  if (!isWorkerRole(workers[0].role)) return refuse("source-role-ineligible");
  return coordinatorFor(roles, project, refuse, source);
}

// A delegate_task child of a registered lane routes to that project's Coordinator.
function delegateDestination(roles, project, parent, child, refuse = () => null) {
  if (roles.some(role => role.thread === child)) return refuse("delegate-registered");
  const parents = roles.filter(role => role.thread === parent);
  if (!parents.length) return refuse("parent-unregistered");
  if (parents.length !== 1) return refuse("parent-ambiguous");
  if (parents[0].project !== project) return refuse("parent-project-mismatch");
  if (!isWorkerRole(parents[0].role) && parents[0].role.toLowerCase() !== "coordinator")
    return refuse("parent-role-ineligible");
  return coordinatorFor(roles, project, refuse, child);
}

function coordinatorFor(roles, project, refuse = () => null, source) {
  const coordinators = roles.filter(role => role.project === project && role.role.toLowerCase() === "coordinator");
  if (!coordinators.length) return refuse("coordinator-unregistered");
  if (coordinators.length !== 1) return refuse("coordinator-ambiguous");
  const [{ thread }] = coordinators;
  if (!linkPart(thread) || thread === source) return refuse("coordinator-invalid");
  if (roles.filter(role => role.thread === thread).length !== 1) return refuse("coordinator-ambiguous");
  return thread;
}

function resultPointer(projection, { project, source, run }) {
  if (!active(projection?.thread) || projection.thread.id !== source || projection.thread.projectId !== project)
    return null;
  const runs = byId(projection.runs, run);
  if (runs.length !== 1 || runs[0].threadId !== source || runs[0].status !== "completed" ||
      !runs[0].completedAt || runs[0].delegatedTaskId) return null;
  const messages = (projection.messages ?? []).filter(message =>
    message.threadId === source && message.runId === run && message.role === "assistant" &&
    message.streaming === false && id(message.id) && typeof message.text === "string" &&
    message.text.trim() && Number.isFinite(Date.parse(message.createdAt)));
  messages.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    (a.id < b.id ? -1 : Number(a.id > b.id)));
  return messages[0]?.id ?? null;
}

const projection = threadId => ({ tag: "orchestration.getThreadProjection", payload: { threadId } });
// T3 settled the delegate's result with its parent. A follow-up run on a finished child
// gets its own task record (same childThreadId, a new ID) while forkedFrom still names
// the original task, so the run's task is resolved from the parent's records: the latest
// app-owned record for this child that started by the run's end, else the original. When
// another record for this child has no start time, the mapping is ambiguous and no task
// record suppresses the wake. A native report for that resolved task created after the run
// was requested also suppresses it; when the mapping is ambiguous, a report for any of this
// child's tasks does (#413). T3 also writes the exact task on each follow-up or continuation
// run (run.delegatedTaskId). When the watcher has read it (item.delegate_run_task), that task
// decides instead of the start-time rule.
const settledDelivery = new Set(["acknowledged", "delivered", "disposed"]);
function delegateRecords(view, item) {
  return (view?.subagents ?? []).filter(task => task?.origin === "app_owned" && task.childThreadId === item.source &&
    (task.threadId == null || task.threadId === item.delegate_parent) && id(task.id));
}
function resolvedDelegateTask(records, item) {
  const end = Number.isFinite(item.delegate_completed_at) ? item.delegate_completed_at : Infinity;
  // #419: T3 may record a task without a start time (startedAt is nullable). A child with
  // exactly one app-owned record has no ambiguity: that record is its task, whatever its ID
  // (a forked or continuation task need not match forkedFrom), unless it started after the run.
  if (records.length === 1) {
    const started = Date.parse(records[0].startedAt);
    if (!Number.isFinite(started) || started <= end) return records[0].id;
  }
  const timed = [];
  for (const task of records) {
    const started = Date.parse(task.startedAt);
    if (!Number.isFinite(started)) {
      if (task.id !== item.delegate_task) return null;
      continue;
    }
    if (started <= end) timed.push([started, task.id]);
  }
  timed.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : Number(a[1] > b[1])));
  return timed[0]?.[1] ?? item.delegate_task;
}
// "delivered": T3 settled the result natively. "pending": the resolved task record shows a
// delivery T3 still owes (pending or claimed). "unknown": no visible evidence either way, for
// example when the record is outside the parent's bounded projection window (#419).
const unsettledDelivery = new Set(["pending", "claimed"]);
function delegateDelivery(view, item) {
  const records = delegateRecords(view, item);
  if (nativeDelegateReport(view, item, records)) return "delivered";
  const resolved = id(item.delegate_run_task) ? item.delegate_run_task : resolvedDelegateTask(records, item);
  const owed = task => records.some(record => record.id === task && unsettledDelivery.has(record.completionDelivery?.state));
  return (resolved === null ? records.some(record => owed(record.id)) : owed(resolved)) ? "pending" : "unknown";
}
const activeRunStatus = new Set(["preparing", "starting", "running", "waiting"]);
const parentActive = (view, parent) => (view?.runs ?? []).some(run => run?.threadId === parent && activeRunStatus.has(run.status));
const nativeDelegateReport = (view, item, records = delegateRecords(view, item)) => {
  const reported = task => (view?.messages ?? []).some(message => message.threadId === item.delegate_parent &&
    Array.isArray(message.delegatedCompletion?.taskIds) && message.delegatedCompletion.taskIds.includes(task) &&
    Date.parse(message.createdAt) >= item.delegate_requested_at);
  const settled = task => records.some(record => record.id === task && settledDelivery.has(record.completionDelivery?.state));
  const resolved = id(item.delegate_run_task) ? item.delegate_run_task : resolvedDelegateTask(records, item);
  if (resolved === null) return [item.delegate_task, ...records.map(task => task.id)].some(reported);
  return reported(resolved) || settled(resolved);
};
const wakeKind = item => item.event ? JSON.parse(item.event).kind
  : item.delegate_parent ? "delegate" : item.sweep_status ? "sweep" : "live";
const messageText = (item, result) => item.event ? eventText(JSON.parse(item.event), item.environment) : item.delegate_parent ? [
  "A delegated task run " + item.sweep_status + " under a registered lane, and no native delegate report reached its parent. " +
    "Inspect the run before deciding whether the assignment is complete.",
  "Project ID " + JSON.stringify(item.project),
  "Parent lane " + `t3-thread://v2/${item.environment}/${item.delegate_parent}`,
  "Delegated thread ID " + JSON.stringify(item.source),
  "Run ID " + JSON.stringify(item.run),
].join("\n") : [
  item.sweep_status
    ? "A registered lane run " + item.sweep_status + ". Inspect the run before deciding whether the assignment is complete."
    : "A registered lane run completed. Inspect its result before deciding whether the assignment is complete.",
  "Project ID " + JSON.stringify(item.project),
  "Lane " + `t3-thread://v2/${item.environment}/${item.source}`,
  "Run ID " + JSON.stringify(item.run),
  ...(item.sweep_status ? [] : ["Result message ID " + JSON.stringify(result)]),
].join("\n");

export function createCompletionWake({ db, environment, allowedProjects, exchange, readRoles, withRoles,
  eventSources, wakeTriageFixture, wakeTriage, wakeTriageAudit, captureRefusal, log = console.error, now = Date.now }) {
  if (!linkPart(environment) || !allowedProjects.size || [...allowedProjects].some(project => !id(project)))
    throw new Error("Completion wake requires an exact environment and project scope.");
  const store = candidateStore(db);
  // Only candidates produced by this watcher can enter this delivery path.
  db.exec(`CREATE TABLE IF NOT EXISTS completion_shell_observations (
    command_id TEXT PRIMARY KEY,
    result_message TEXT
  );
  CREATE TABLE IF NOT EXISTS completion_shell_events (
    command_id TEXT PRIMARY KEY,
    event TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS completion_shell_build_start (
    environment TEXT NOT NULL,
    project TEXT NOT NULL,
    prefix TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY(environment, project, prefix)
  );
  CREATE TABLE IF NOT EXISTS completion_shell_pr_heads (
    environment TEXT NOT NULL,
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    head TEXT NOT NULL,
    PRIMARY KEY(environment, repository, number)
  );
  CREATE TABLE IF NOT EXISTS completion_shell_sweep_start (
    environment TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS completion_shell_swept (
    command_id TEXT PRIMARY KEY,
    sweep_status TEXT NOT NULL CHECK(sweep_status IN ('completed', 'failed'))
  );
  CREATE TABLE IF NOT EXISTS completion_shell_readbacks (
    command_id TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    due_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS completion_shell_readbacks_due
    ON completion_shell_readbacks(due_at) WHERE attempts < 2;
  CREATE TABLE IF NOT EXISTS completion_shell_delegates (
    command_id TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    task_node TEXT NOT NULL,
    requested_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS completion_shell_ledger (
    command_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    terminal_at INTEGER,
    sends INTEGER NOT NULL DEFAULT 0,
    outcome TEXT,
    outcome_at INTEGER
  );
  CREATE TRIGGER IF NOT EXISTS completion_shell_clear_readback
    AFTER UPDATE OF status ON completion_candidates
    WHEN OLD.status = 'uncertain' AND NEW.status IN ('accepted', 'denied')
    BEGIN
      DELETE FROM completion_shell_readbacks WHERE command_id = NEW.command_id;
    END`);
  // Rows scheduled before redelivery keep redeliver = 0 and their read-only checks.
  if (!db.prepare("PRAGMA table_info(completion_shell_readbacks)").all().some(column => column.name === "redeliver"))
    db.exec("ALTER TABLE completion_shell_readbacks ADD COLUMN redeliver INTEGER NOT NULL DEFAULT 0");
  // Keep the trigger name so an older release reopening this outbox reuses this body
  // instead of adding a second, conflicting schedule insert.
  db.exec(`CREATE INDEX IF NOT EXISTS completion_shell_redeliveries_due
    ON completion_shell_readbacks(due_at) WHERE redeliver = 1;
  DROP TRIGGER IF EXISTS completion_shell_schedule_readback;
  CREATE TRIGGER completion_shell_schedule_readback
    AFTER UPDATE OF status ON completion_candidates
    WHEN OLD.status = 'pending' AND NEW.status = 'uncertain'
      AND EXISTS (SELECT 1 FROM completion_shell_observations WHERE command_id = NEW.command_id)
    BEGIN
      INSERT INTO completion_shell_readbacks(command_id, attempts, due_at, redeliver)
        VALUES (NEW.command_id, 0, CAST(unixepoch('subsec') * 1000 AS INTEGER) + ${redeliveryInitialMs}, 1);
    END`);
  db.prepare("INSERT OR IGNORE INTO completion_shell_sweep_start VALUES (?, ?)").run(environment, now());
  // This watcher's own start, unlike firstStart, which persists across restarts (#419).
  const processStart = now();
  const firstStart = db.prepare("SELECT started_at FROM completion_shell_sweep_start WHERE environment=?").get(environment).started_at;
  const existing = db.prepare("SELECT 1 FROM completion_candidates WHERE environment=? AND project=? AND source=? AND run=?");
  const swept = db.prepare("INSERT INTO completion_shell_swept VALUES (?, ?)");
  const observe = db.prepare("INSERT OR IGNORE INTO completion_shell_observations(command_id) VALUES (?)");
  const setResult = db.prepare("UPDATE completion_shell_observations SET result_message=? WHERE command_id=? AND result_message IS NULL");
  const getResult = db.prepare("SELECT result_message FROM completion_shell_observations WHERE command_id=?");
  const detail = `s.sweep_status, e.event, c.rowid AS observation_order, l.kind AS ledger_kind, l.observed_at AS ledger_observed_at,
    d.parent AS delegate_parent, d.task_node AS delegate_task, d.requested_at AS delegate_requested_at,
    CASE WHEN d.command_id IS NULL THEN NULL ELSE l.terminal_at END AS delegate_completed_at`;
  const joins = `LEFT JOIN completion_shell_swept s USING (command_id)
    LEFT JOIN completion_shell_events e USING (command_id)
    LEFT JOIN completion_shell_delegates d USING (command_id)
    LEFT JOIN completion_shell_ledger l USING (command_id)`;
  const list = db.prepare(`SELECT c.*, ${detail}
    FROM completion_candidates c JOIN completion_shell_observations o USING (command_id)
    ${joins}
    WHERE c.environment = ? AND c.validated = 1 AND c.status = 'pending'
      AND (? IS NULL OR c.source = ? OR c.coordinator = ? OR d.parent = ?)`);
  const due = db.prepare(`SELECT c.*, ${detail}, r.attempts AS readback_attempts, r.redeliver
    FROM completion_shell_readbacks r JOIN completion_candidates c USING (command_id)
    ${joins}
    WHERE c.environment = ? AND c.validated = 1 AND c.status = 'uncertain'
      AND (r.redeliver = 1 OR r.attempts < 2) AND r.due_at <= ?
    ORDER BY r.due_at, c.rowid LIMIT ${readbackBatchLimit}`);
  const reserveReadback = db.prepare(`UPDATE completion_shell_readbacks
    SET attempts = attempts + 1, due_at = ?
    WHERE command_id = ? AND redeliver = 0 AND attempts < 2 AND due_at <= ?`);
  const reserveRedelivery = db.prepare(`UPDATE completion_shell_readbacks
    SET attempts = attempts + 1, due_at = ?
    WHERE command_id = ? AND redeliver = 1 AND due_at <= ?`);
  const deny = db.prepare(`UPDATE completion_candidates SET status = 'denied'
    WHERE command_id = ? AND status IN ('pending', 'uncertain') AND validated = 1`);
  const candidateStatus = db.prepare("SELECT status FROM completion_candidates WHERE command_id = ?");
  const saveDelegate = db.prepare("INSERT INTO completion_shell_delegates VALUES (?, ?, ?, ?)");
  const readyRow = db.prepare(`SELECT c.status, l.outcome FROM completion_candidates c
    LEFT JOIN completion_shell_ledger l USING (command_id)
    WHERE c.environment = ? AND c.project = ? AND c.source = 'event:ready' AND c.run = ?`);
  const reviveCandidate = db.prepare(`UPDATE completion_candidates SET status = 'pending'
    WHERE command_id = ? AND status = 'denied' AND validated = 1`);
  const refreshEvent = db.prepare("UPDATE completion_shell_events SET event = ? WHERE command_id = ?");
  const reopenLedger = db.prepare(`UPDATE completion_shell_ledger SET outcome = NULL, outcome_at = NULL, observed_at = ?
    WHERE command_id = ? AND outcome = 'missed:superseded'`);
  // The first redelivery is timed from the claim on the watcher's own clock.
  const scheduleFirst = db.prepare(`UPDATE completion_shell_readbacks SET due_at = ?
    WHERE command_id = ? AND redeliver = 1 AND attempts = 0`);
  const ledgerAdd = db.prepare(`INSERT OR IGNORE INTO completion_shell_ledger(command_id, kind, observed_at, terminal_at)
    VALUES (?, ?, ?, ?)`);
  const ledgerSend = db.prepare("UPDATE completion_shell_ledger SET sends = sends + 1 WHERE command_id = ?");
  const ledgerSettle = db.prepare(`UPDATE completion_shell_ledger SET outcome = ?, outcome_at = ?
    WHERE command_id = ? AND outcome IS NULL`);
  const ledgerRow = db.prepare("SELECT * FROM completion_shell_ledger WHERE command_id = ?");
  const timeOf = value => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const saveEvent = db.prepare("INSERT INTO completion_shell_events VALUES (?, ?)");
  const prHead = db.prepare("SELECT head FROM completion_shell_pr_heads WHERE environment=? AND repository=? AND number=?");
  const setPrHead = db.prepare(`INSERT INTO completion_shell_pr_heads VALUES (?, ?, ?, ?)
    ON CONFLICT(environment, repository, number) DO UPDATE SET head=excluded.head`);
  const saveBuildStart = db.prepare("INSERT OR IGNORE INTO completion_shell_build_start VALUES (?, ?, ?, ?)");
  const readBuildStart = db.prepare("SELECT started_at FROM completion_shell_build_start WHERE environment=? AND project=? AND prefix=?");
  const ciCursor = new Map(), unitCursor = new Map();
  const projects = new Map(), threads = new Map(), running = new Set(), queue = new Set(), staged = new Map();
  const obscured = new Map();
  let obscuredFlight;
  // A delegate child's ended run and the exact task T3 recorded on it (#413), read once.
  const runTasks = new Map();
  const runKey = (source, run) => source + "\n" + run;
  const counts = Object.create(null);
  const count = (reason, amount = 1) => { counts[reason] = (counts[reason] ?? 0) + amount; };
  const laneDiagnostics = new Map();
  function laneDrop(reason, thread) {
    count(`drop.${reason}`);
    const key = JSON.stringify([thread, reason]);
    if (laneDiagnostics.has(key)) laneDiagnostics.get(key).count++;
    else if (laneDiagnostics.size < laneDiagnosticLimit) laneDiagnostics.set(key, { thread, reason, count: 1 });
    else count("drop.lane-diagnostic-overflow");
    return null;
  }
  // One line per settled wake, so a later diagnosis can count delivered and missed
  // wakes. It carries fixed labels, numbers and a prefix of the opaque command hash.
  function record(item, outcome) {
    const at = now();
    try { ledgerSettle.run(outcome, at, item.command_id); } catch { count("defer.ledger"); }
    let row;
    try { row = ledgerRow.get(item.command_id); } catch { row = undefined; }
    const since = row ? row.terminal_at ?? row.observed_at : null;
    if (item.delegate_parent) runTasks.delete(runKey(item.source, item.run));
    count("outcome." + outcome);
    log("Completion wake delivery " + JSON.stringify({
      outcome, kind: row?.kind ?? wakeKind(item), sends: row?.sends ?? null,
      latencyMs: since === null ? null : Math.max(0, at - since),
      wake: item.command_id.slice("command:completion-candidate:".length, "command:completion-candidate:".length + 12),
    }));
  }
  function settle(item, outcome) {
    const changed = acceptedOutcomes.has(outcome) ? store.resolve(item, "accepted")
      : deny.run(item.command_id).changes === 1;
    if (changed) record(item, outcome);
    return changed;
  }
  function route(roles, item, refuse) {
    if (item.event) return eventDestination(roles, JSON.parse(item.event));
    if (item.delegate_parent) return delegateDestination(roles, item.project, item.delegate_parent, item.source, refuse);
    return destination(roles, item.project, item.source, refuse);
  }
  const laneOk = item => item.delegate_parent
    ? delegateLane(threads.get(item.source), item.delegate_parent) : eligibleLane(threads.get(item.source));
  let lastSequence = null, controller = new AbortController(), flight, retryTimer, sweepFlight, eventFlight, approvalCursor = 0, githubCursor = 0;
  let pendingTriage = wakeTriageFixture;
  const realWakeTriage = typeof wakeTriage === "function"
    ? wakeTriage
    : createWakeTriage(wakeTriage ?? process.env);

  function reset() {
    controller.abort();
    controller = new AbortController();
    lastSequence = null;
    projects.clear();
    threads.clear();
    running.clear();
    queue.clear();
  }
  function bound(item, signal) {
    return !signal.aborted && lastSequence !== null && allowedProjects.has(item.project) &&
      active(projects.get(item.project)) && [item.source, item.coordinator, item.delegate_parent ?? item.coordinator].every(thread => {
        const entry = threads.get(thread);
        return active(entry) && entry.projectId === item.project;
      });
  }

  function configured(event) {
    if (event.kind === "approval") return Boolean(eventSources?.wasDecided);
    if (event.kind === "ready" && !eventSources?.readiness) return false;
    if (event.kind === "build") return eventSources?.units.some(unit =>
      unit.project === event.project && event.unit.startsWith(unit.prefix));
    return eventSources?.repos.some(repo => repo.project === event.project && repo.repo === event.repo);
  }

  function eventBound(event, coordinator, signal) {
    if (signal.aborted || lastSequence === null || !allowedProjects.has(event.project) ||
        !active(projects.get(event.project)) || !configured(event)) return false;
    const scoped = thread => active(threads.get(thread)) && threads.get(thread).projectId === event.project;
    return scoped(coordinator) && (!event.source || scoped(event.source));
  }

  function eventDestination(roles, event) {
    if (event.source) {
      const source = roles.filter(role => role.thread === event.source);
      if (source.length !== 1 || source[0].project !== event.project) return null;
    }
    return coordinatorFor(roles, event.project, undefined, event.source);
  }

  function stageEvent(event, signal) {
    return withRoles(environment, roles => {
      const coordinator = eventDestination(roles, event);
      if (!coordinator || !eventBound(event, coordinator, signal)) return "unbound";
      const item = { environment, project: event.project, source: "event:" + event.kind,
        run: event.key, status: "completed", coordinator };
      const previous = store.get(item);
      if (previous) {
        if (previous.coordinator !== coordinator) return "unbound";
        if (event.kind !== "ready" || previous.status !== "denied" || !revive(previous, event)) return "duplicate";
        queue.add(coordinator);
        void drainQueued().catch(() => log("Completion wake could not read its outbox."));
        return "persisted";
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const candidate = store.observe(item, item);
        if (!candidate) throw new Error("Event candidate unavailable");
        observe.run(candidate.command_id);
        saveEvent.run(candidate.command_id, JSON.stringify(event));
        ledgerAdd.run(candidate.command_id, event.kind, now(), null);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
        throw error;
      }
      queue.add(coordinator);
      void drainQueued().catch(() => log("Completion wake could not read its outbox."));
      return "persisted";
    });
  }

  // A ready notice can requalify after it was superseded. A row never sent carries the
  // current verdict IDs. A row that was sent, and may have committed, keeps its exact
  // command and text, so T3's receipt replay prevents a second message.
  function readyOpen(project, key) {
    const row = readyRow.get(environment, project, key);
    return !row || (row.status === "denied" && row.outcome === "missed:superseded");
  }
  function revive(previous, event) {
    const ledger = ledgerRow.get(previous.command_id);
    if (ledger?.outcome !== "missed:superseded") return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!reviveCandidate.run(previous.command_id).changes) throw new Error("Ready notice changed.");
      if (ledger.sends === 0) refreshEvent.run(JSON.stringify(event), previous.command_id);
      reopenLedger.run(now(), previous.command_id);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
      throw error;
    }
    count("ready-revived");
    log("Completion wake delivery " + JSON.stringify({ outcome: "revived", kind: "ready", sends: ledger.sends,
      wake: previous.command_id.slice("command:completion-candidate:".length, "command:completion-candidate:".length + 12) }));
    return true;
  }
  async function readyStill(event, signal) {
    const passes = eventSources.readiness(event.repo, event.number, event.head);
    if (!Array.isArray(passes) || passes.length < 2) return false;
    return checksGreen(await exactHeadChecks(event.repo, event.head, eventSources.readers.github, signal));
  }

  const currentApprovals = (view, event, onlyRequest) => approvalNotices(view, environment, event.project,
    event.source, now(), eventSources.wasDecided, onlyRequest);

  async function sweepEvents(parent) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(55_000)]);
    const total = { approvalReads: 0, repositories: 0, unitPrefixes: 0, retainedUnits: 0, persisted: 0, duplicate: 0, unbound: 0, unavailable: 0 };
    const offer = event => {
      signal.throwIfAborted();
      const result = stageEvent(event, signal);
      total[result]++;
      return result !== "unbound";
    };
    async function scanApprovals() {
      if (!eventSources.wasDecided) return;
      const roles = readRoles(environment);
      const lanes = [...threads.values()].filter(thread => thread.pendingRuntimeRequest &&
        linkPart(thread.id) && allowedProjects.has(thread.projectId) &&
        eventDestination(roles, { project: thread.projectId, source: thread.id }));
      for (let n = 0; n < Math.min(lanes.length, 16) && !signal.aborted; n++) {
        const lane = lanes[approvalCursor++ % lanes.length];
        total.approvalReads++;
        try {
          const [view] = await exchange(environment, [projection(lane.id)], signal);
          for (const event of currentApprovals(view, { project: lane.projectId, source: lane.id })) offer(event);
        } catch { if (!signal.aborted) total.unavailable++; }
      }
    }
    function eligibleProject(source) {
      const coordinator = eventDestination(readRoles(environment), source);
      return Boolean(coordinator && active(projects.get(source.project)) &&
        active(threads.get(coordinator)) && threads.get(coordinator).projectId === source.project);
    }
    async function scanBuilds() {
      const configuredUnits = eventSources.units.filter(unit => {
        if (eligibleProject(unit)) return true;
        total.unbound++;
        return false;
      });
      if (!configuredUnits.length || signal.aborted) return;
      const watched = configuredUnits.map(unit => {
        saveBuildStart.run(environment, unit.project, unit.prefix, now());
        return { unit, started: readBuildStart.get(environment, unit.project, unit.prefix).started_at };
      });
      try {
        const journal = await eventSources.readers.buildJournal(signal);
        for (const { unit, started } of watched)
          for (const event of journalBuilds(journal, unit, started, now())) offer(event);
      } catch { if (!signal.aborted) total.unavailable++; }
      for (const { unit, started } of watched) {
        if (signal.aborted) break;
        total.unitPrefixes++;
        try {
          const list = await eventSources.readers.unitNames(unit.prefix, signal);
          const page = retainedBuildPage(list, unit.prefix, unitCursor.get(unit.prefix) ?? "");
          if (!page.length) continue;
          unitCursor.set(unit.prefix, page.at(-1));
          total.retainedUnits += page.length;
          const details = await eventSources.readers.units(page, signal);
          for (const event of finishedBuilds(details, unit, started, now())) offer(event);
        } catch { if (!signal.aborted) total.unavailable++; }
      }
    }
    async function scanGithub() {
      const repos = eventSources.repos;
      for (let n = 0; n < repos.length && !signal.aborted; n++) {
        const repo = repos[githubCursor++ % repos.length];
        if (!eligibleProject(repo)) { total.unbound++; continue; }
        total.repositories++;
        try {
          total.unavailable += await githubEvents(repo, { request: eventSources.readers.github, signal, offer,
            previousHead: (repo, number) => prHead.get(environment, repo, number)?.head,
            setHead: (repo, number, head) => setPrHead.run(environment, repo, number, head),
            needsCi: (project, key) => !existing.get(environment, project, "event:ci", key),
            ready: eventSources.readiness && {
              readiness: eventSources.readiness,
              needsReady: readyOpen,
              checks: (repo, head, signal) => exactHeadChecks(repo, head, eventSources.readers.github, signal),
            },
            takeCi(repo, pending) {
              if (pending.length <= 4) return pending;
              pending.sort((a, b) => a.number - b.number);
              const offset = ciCursor.get(repo) ?? 0;
              ciCursor.set(repo, (offset + 4) % pending.length);
              return Array.from({ length: 4 }, (_, index) => pending[(offset + index) % pending.length]);
            },
          });
        } catch { if (!signal.aborted) total.unavailable++; }
      }
    }
    for (const result of await Promise.allSettled([scanApprovals(), scanBuilds(), scanGithub()])) {
      if (result.status === "rejected" && !signal.aborted) total.unavailable++;
    }
    log("Completion wake event sweep " + JSON.stringify({ ...total, interrupted: signal.aborted }));
  }

  function stageCompletion(thread) {
    if (!allowedProjects.has(thread.projectId)) return count("drop.project-not-allowed");
    if (!active(projects.get(thread.projectId))) return count("drop.project-inactive");
    if (!linkPart(thread.id) || !id(thread.latestRunId)) return count("drop.invalid-identifiers");
    const exclusion = thread.delegatedFrom || thread.lineage?.relationshipToParent === "subagent" ? "delegated-lane"
      : thread.lineage?.sideChat ? "side-chat" : thread.latestRunBackgroundWake ? "background-wake" : null;
    if (exclusion) {
      count("drop.excluded-lane");
      return laneDrop(exclusion, thread.id);
    }
    const key = JSON.stringify([thread.projectId, thread.id, thread.latestRunId]);
    if (staged.has(key)) return count("drop.already-staged");
    if (staged.size >= observationLimit) {
      count("drop.buffer-full");
      log("Completion wake observation buffer full; observation not retained.");
      return;
    }
    const item = { environment, project: thread.projectId, source: thread.id, run: thread.latestRunId, status: "completed" };
    staged.set(key, { item, expires: performance.now() + observationLifetimeMs, retries: 0, coordinator: null });
  }

  function saveCompletion(observed) {
    const { item } = observed;
    const source = threads.get(item.source);
    if (!active(projects.get(item.project)) || !active(source) || source.projectId !== item.project)
      return count("drop.source-scope-changed");
    const recipient = destination(readRoles(environment), item.project, item.source,
      reason => laneDrop(reason, item.source));
    if (!recipient) return count("drop.role-binding-unavailable");
    if (observed.coordinator && observed.coordinator !== recipient) return count("drop.coordinator-changed");
    if (!active(threads.get(recipient)) || threads.get(recipient).projectId !== item.project)
      return count("drop.coordinator-out-of-scope");
    observed.coordinator = recipient;
    db.exec("BEGIN IMMEDIATE");
    try {
      const candidate = store.observe(item, { ...item, coordinator: recipient });
      if (candidate) {
        observe.run(candidate.command_id);
        ledgerAdd.run(candidate.command_id, "live", now(),
          source.latestRunId === item.run ? timeOf(source.latestRunCompletedAt) : null);
      }
      db.exec("COMMIT");
      if (candidate) {
        count("persisted");
        queue.add(item.source);
      } else count("drop.candidate-conflict");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original database error */ }
      throw error;
    }
  }

  // Keep the immutable transition in FIFO order until it is durably written.
  // A full snapshot replaces the routing hint, but it cannot replace the observation.
  function persistStaged() {
    if (lastSequence === null || retryTimer !== undefined) return;
    for (const [key, observed] of staged) {
      if (performance.now() < observed.expires) {
        try {
          saveCompletion(observed);
          staged.delete(key);
          continue;
        } catch {
          count("intake-retry");
          const wait = observationRetryMs[observed.retries++];
          if (wait !== undefined) {
            if (observed.retries === 1) log("Completion wake observation unavailable; retrying.");
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              persistStaged();
              void drainQueued().catch(() => log("Completion wake could not read its outbox."));
            }, wait);
            return;
          }
        }
      }
      staged.delete(key);
      count("drop.intake-budget");
      log("Completion wake observation retry budget exhausted; no dispatch.");
    }
  }

  function recentTerminal(view, run, item) {
    const finished = Date.parse(run.completedAt), current = now();
    return eligibleLane(view?.thread) && view.thread.id === item.source && view.thread.projectId === item.project &&
      id(run.id) && run.threadId === item.source && ["completed", "failed"].includes(run.status) &&
      run.delegatedTaskId == null && finished > firstStart && finished >= current - sweepWindowMs &&
      finished <= current && !backgroundProgress(view, run, threads.get(item.source));
  }

  function saveSwept(item, view, signal) {
    if (!bound(item, signal) || !eligibleLane(threads.get(item.source))) return 0;
    const runs = view?.runs ?? [];
    const unique = new Map();
    for (const run of runs) unique.set(run.id, unique.has(run.id) ? null : run);
    const candidates = [...unique.values()].filter(run => run && recentTerminal(view, run, item) &&
      !existing.get(environment, item.project, item.source, run.id));
    if (!candidates.length) return 0;
    return withRoles(environment, roles => {
      if (route(roles, item) !== item.coordinator) return 0;
      let saved = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const run of candidates) {
          if (existing.get(environment, item.project, item.source, run.id)) continue;
          const key = { environment, project: item.project, source: item.source, coordinator: item.coordinator, run: run.id };
          const candidate = store.observe({ ...key, status: run.status }, key);
          if (!candidate) continue;
          observe.run(candidate.command_id);
          swept.run(candidate.command_id, run.status);
          ledgerAdd.run(candidate.command_id, "sweep", now(), timeOf(run.completedAt));
          saved++;
        }
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
        throw error;
      }
      return saved;
    });
  }

  async function sweepRuns(signal) {
    const total = { lanes: 0, delegates: 0, candidates: 0, unavailable: 0 };
    try {
      const roles = readRoles(environment);
      const lanes = new Set(roles.filter(binding => isWorkerRole(binding.role)).map(binding => binding.thread));
      for (const source of lanes) {
        if (signal.aborted) break;
        const thread = threads.get(source);
        if (!linkPart(source) || !eligibleLane(thread) || !allowedProjects.has(thread.projectId)) continue;
        const project = thread.projectId;
        const item = { environment, project, source, coordinator: destination(roles, project, source) };
        if (!item.coordinator || !bound(item, signal)) continue;
        total.lanes++;
        try {
          const [view] = await exchange(environment, [projection(source)], signal);
          const saved = saveSwept(item, view, signal);
          total.candidates += saved;
          if (saved) {
            queue.add(source);
            void drainQueued().catch(() => log("Completion wake could not read its outbox."));
          }
        } catch {
          if (!signal.aborted) total.unavailable++;
        }
      }
      total.delegates = stageDelegates();
    } catch {
      if (!signal.aborted) total.unavailable++;
    } finally {
      log("Completion wake sweep " + JSON.stringify({ ...total, interrupted: signal.aborted }));
    }
  }

  // A registered lane whose latest run ended without an observed running state (shell
  // coalescing, or an end while disconnected) is staged from the shell's run ID, status
  // and end time, with no read. The send still re-reads the source run (recentTerminal).
  function stageShellTerminal(thread) {
    const finished = timeOf(thread.latestRunCompletedAt), current = now();
    if (!allowedProjects.has(thread.projectId) || !active(projects.get(thread.projectId)) || !linkPart(thread.id) ||
        !eligibleLane(thread) || !id(thread.latestRunId) || !["completed", "failed"].includes(thread.status) ||
        thread.latestRunBackgroundWake || finished === null || finished <= firstStart ||
        finished < current - sweepWindowMs || finished > current) return 0;
    try {
      if (existing.get(environment, thread.projectId, thread.id, thread.latestRunId)) return 0;
      const roles = readRoles(environment);
      const coordinator = destination(roles, thread.projectId, thread.id);
      const item = { environment, project: thread.projectId, source: thread.id, coordinator };
      if (!coordinator || !bound(item, controller.signal)) return 0;
      return withRoles(environment, current => {
        if (destination(current, item.project, item.source) !== coordinator) return 0;
        const key = { ...item, run: thread.latestRunId };
        db.exec("BEGIN IMMEDIATE");
        try {
          if (existing.get(environment, item.project, item.source, key.run)) { db.exec("COMMIT"); return 0; }
          const candidate = store.observe({ ...key, status: thread.status }, key);
          if (!candidate) { db.exec("COMMIT"); return 0; }
          observe.run(candidate.command_id);
          swept.run(candidate.command_id, thread.status);
          ledgerAdd.run(candidate.command_id, "shell", now(), finished);
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
          throw error;
        }
        count("shell-staged");
        queue.add(item.source);
        return 1;
      });
    } catch {
      count("defer.shell-stage");
      return 0;
    }
  }

  // Read each lane with an obscured run once per 15 s scan, all lanes concurrently, so
  // the wait is one RPC window however many lanes are registered or obscured.
  function scanObscured() {
    if (lastSequence === null || !obscured.size) return obscuredFlight;
    return obscuredFlight ??= (async () => {
      const signal = controller.signal;
      let roles;
      try { roles = readRoles(environment); } catch { count("defer.obscured-roles"); return; }
      await Promise.allSettled([...obscured].map(async ([source, run]) => {
        const thread = threads.get(source);
        if (!eligibleLane(thread) || !allowedProjects.has(thread.projectId) ||
            existing.get(environment, thread.projectId, source, run)) return obscured.delete(source);
        const item = { environment, project: thread.projectId, source, coordinator: destination(roles, thread.projectId, source) };
        if (!item.coordinator) return obscured.delete(source);
        if (!bound(item, signal)) return;
        try {
          const [view] = await exchange(environment, [projection(source)], signal);
          const saved = saveSwept(item, view, signal);
          const [target, extra] = byId(view?.runs, run);
          // Stop once the obscured run ended (staged or not eligible) or is no longer retained.
          if (saved || extra || !target || !["running", "waiting", "queued", "starting", "preparing"].includes(target.status))
            obscured.delete(source);
          if (saved) {
            count("obscured-staged");
            queue.add(source);
          }
        } catch { count("defer.obscured-read"); }
      }));
      void drainQueued().catch(() => log("Completion wake could not read its outbox."));
    })().finally(() => { obscuredFlight = null; });
  }

  // T3 records the exact task on a delegate's follow-up or continuation run
  // (run.delegatedTaskId). The read runs on its own, once per ended run, during the grace
  // period, so the send path adds no read. A failed read, or a run without the field,
  // leaves the start-time rule in place (#413).
  function readRunTask(thread, current) {
    const key = runKey(thread.id, thread.latestRunId);
    if (runTasks.has(key)) return;
    const entry = { at: current, task: null }, signal = controller.signal;
    runTasks.set(key, entry);
    entry.flight = (async () => {
      try {
        const [view] = await exchange(environment, [projection(thread.id)], signal);
        const [run, extra] = byId(view?.runs, thread.latestRunId);
        if (active(view?.thread) && view.thread.id === thread.id && view.thread.projectId === thread.projectId &&
            run && !extra && run.threadId === thread.id && id(run.delegatedTaskId)) entry.task = run.delegatedTaskId;
      } catch {
        if (signal.aborted) runTasks.delete(key);
        else count("defer.delegate-run-read");
      } finally { entry.flight = null; }
    })();
  }
  async function withRunTask(item) {
    const entry = runTasks.get(runKey(item.source, item.run));
    if (entry?.flight) await entry.flight;
    return { ...item, delegate_run_task: entry?.task ?? null };
  }

  // Delegate children of registered lanes are staged from the shell alone: its latest
  // run ID, status, request and end times identify the run, so staging needs no read.
  // The 15 s scan and every sweep call this; the outbox row dedupes each run.
  function stageDelegates() {
    if (lastSequence === null) return 0;
    const current = now();
    for (const [key, entry] of runTasks) if (entry.at < current - sweepWindowMs) runTasks.delete(key);
    const ended = [...threads.values()].filter(thread => {
      const parent = thread.lineage?.parentThreadId, finished = timeOf(thread.latestRunCompletedAt);
      return allowedProjects.has(thread.projectId) && delegateLane(thread, parent) && id(thread.latestRunId) &&
        ["completed", "failed"].includes(thread.status) && finished !== null && finished > firstStart &&
        finished >= current - sweepWindowMs && finished <= current &&
        !existing.get(environment, thread.projectId, thread.id, thread.latestRunId);
    });
    if (!ended.length) return 0;
    let roles;
    try { roles = readRoles(environment); } catch { count("defer.delegate-roles"); return 0; }
    let staged = 0;
    for (const thread of ended) {
      const project = thread.projectId, parent = thread.lineage.parentThreadId;
      const item = { environment, project, source: thread.id, delegate_parent: parent, run: thread.latestRunId,
        coordinator: delegateDestination(roles, project, parent, thread.id) };
      if (!item.coordinator || !bound(item, controller.signal)) continue;
      readRunTask(thread, current);
      if (timeOf(thread.latestRunCompletedAt) > current - delegateGraceMs) continue;
      try {
        staged += withRoles(environment, current => {
          if (delegateDestination(current, project, parent, thread.id) !== item.coordinator) return 0;
          const key = { environment, project, source: thread.id, coordinator: item.coordinator, run: thread.latestRunId };
          db.exec("BEGIN IMMEDIATE");
          try {
            if (existing.get(environment, project, thread.id, thread.latestRunId)) { db.exec("COMMIT"); return 0; }
            const candidate = store.observe({ ...key, status: thread.status }, key);
            if (!candidate) { db.exec("COMMIT"); return 0; }
            observe.run(candidate.command_id);
            swept.run(candidate.command_id, thread.status);
            saveDelegate.run(candidate.command_id, parent, delegateTask(thread), timeOf(thread.latestRunRequestedAt) ?? 0);
            ledgerAdd.run(candidate.command_id, "delegate", now(), timeOf(thread.latestRunCompletedAt));
            db.exec("COMMIT");
          } catch (error) {
            try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
            throw error;
          }
          queue.add(thread.id);
          return 1;
        });
      } catch { count("defer.delegate-stage"); }
    }
    if (staged) void drainQueued().catch(() => log("Completion wake could not read its outbox."));
    return staged;
  }

  function inspectCompletion(item, signal) {
    const fixture = pendingTriage;
    if (fixture && fixture.project === item.project && fixture.source === item.source && fixture.run === item.run) {
      pendingTriage = null;
      const status = item.sweep_status ?? "completed";
      // A caller-supplied synthetic sample is inspected once, outside wake delivery.
      setImmediate(async () => {
        if (signal.aborted) return;
        try {
          const triage = createWakeTriage(fixture);
          const advice = await triage({ ...fixture.sample, status });
          if (advice && !signal.aborted) {
            if (typeof fixture.inspect === "function") await fixture.inspect(advice);
            else if (typeof wakeTriageAudit === "function") wakeTriageAudit(advice);
            else log("Completion wake triage " + JSON.stringify(advice));
          }
        } catch { /* Fixture failures have no bearing on dispatch or retries. */ }
      });
      return;
    }
    // Read-only, opt-in advisory annotation for real wake candidates. It never affects
    // send/retry/settle decisions; advice is recorded in the wake audit (log) only.
    const status = item.sweep_status ?? "completed";
    setImmediate(async () => {
      if (signal.aborted) return;
      try {
        const advice = await realWakeTriage({
          status,
          excerpt: { kind: item.sweep_status === "failed" ? "retryable_read_failure" : "unconfirmed_delivery", verified: false },
          load: undefined,
          retriesRemaining: 0,
        });
        if (advice && !signal.aborted) {
          if (typeof wakeTriageAudit === "function") wakeTriageAudit(advice);
          else log("Completion wake triage " + JSON.stringify(advice));
        }
      } catch { /* Advisory failures have no bearing on dispatch or retries. */ }
    });
  }

  // Validates the recipient. With the expected text (redelivery) it settles a row whose
  // exact message already landed and refuses a different message under the same ID.
  function recipientRequest(item, text) {
    return {
      ...projection(item.coordinator),
      validate(view) {
        if (!active(view?.thread) || view.thread.id !== item.coordinator || view.thread.projectId !== item.project)
          throw new Error("Completion recipient changed.");
        if (item.delegate_parent && item.delegate_parent === item.coordinator)
          delegateSettlement(view, item, text === undefined);
        if (text === undefined) return;
        const matches = byId(view.messages, item.command_id);
        if (!matches.length) return;
        const [message] = matches;
        if (matches.length === 1 && message.threadId === item.coordinator && message.role === "user" && message.text === text)
          throw new Settled("read-back");
        throw new Settled("missed:message-conflict");
      },
    };
  }

  // A delegate whose parent already received T3's own delegate report needs no wake.
  // Before a first send (#419/#439): (1) a run that ended before this watcher started is
  // startup backlog. Its report usually reached the parent long ago and fell outside the
  // parent's bounded projection, so it wakes only when the parent visibly still owes the
  // delivery. (2) While the parent is running and its record for the run's task still owes
  // the delivery, T3 sends its own report after that run; the wake waits, and goes out only
  // if the parent is idle with the delivery still owed (a lost report). The deferral is
  // bounded by the sweep window so a long-busy parent with a stuck record cannot block it.
  function delegateSettlement(view, item, first) {
    const delivery = delegateDelivery(view, item);
    if (delivery === "delivered") throw new Settled("native-delivered");
    if (!first) return;
    if (delivery !== "pending" && Number.isFinite(item.delegate_completed_at) && item.delegate_completed_at < processStart) {
      count("suppressed.native-prestart");
      if (delivery === "unknown") count("suppressed.native-prestart.unknown-delivery");
      throw new Settled("native-prestart");
    }
    if (delivery === "pending" && parentActive(view, item.delegate_parent)) {
      const completed = Number.isFinite(item.delegate_completed_at) ? item.delegate_completed_at : item.ledger_observed_at;
      if (!Number.isFinite(completed) || now() - completed <= sweepWindowMs) {
        count("defer.delegate-parent-active");
        const error = new Error("Delegate parent is running with T3's own report pending.");
        error.deferReason = "parent-active";
        throw error;
      }
      count("defer.delegate-parent-active-expired");
    }
  }
  function parentRequests(item, first = false) {
    if (!item.delegate_parent || item.delegate_parent === item.coordinator) return [];
    return [{
      ...projection(item.delegate_parent),
      validate(view) {
        if (!active(view?.thread) || view.thread.id !== item.delegate_parent || view.thread.projectId !== item.project)
          throw new Error("Delegate parent changed.");
        delegateSettlement(view, item, first);
      },
    }];
  }

  const dispatchPayload = (item, text) => ({
    type: "message.dispatch", commandId: item.command_id, messageId: item.command_id,
    threadId: item.coordinator, text, attachments: [], createdBy: "user", creationSource: "web",
    dispatchMode: { type: "queue_after_active" },
  });
  const countSend = item => {
    try {
      ledgerSend.run(item.command_id);
      scheduleFirst.run(Date.now() + redeliveryInitialMs, item.command_id);
    } catch { count("defer.ledger"); }
  };
  // An event that stopped being true before its send is superseded, not delivered.
  function superseded(event) {
    if (event?.kind === "approval") return Boolean(eventSources.wasDecided(environment, event.project, event.source, event.request));
    if (event?.kind === "ready") return !eventSources.readiness(event.repo, event.number, event.head);
    return false;
  }
  function confirmed(item, receipt, outcome) {
    if (confirmationSequence(receipt) === null) return count("defer.dispatch-receipt");
    if (settle(item, outcome)) count("dispatch-recorded");
  }

  async function examine(item, signal) {
    if (!bound(item, signal) || route(readRoles(environment), item) !== item.coordinator)
      return count("defer.delivery-scope");
    inspectCompletion(item, signal);
    if (item.delegate_parent) item = await withRunTask(item);
    let result = getResult.get(item.command_id)?.result_message;
    let pendingCapture = null;
    const source = {
      ...projection(item.source),
      validate(view) {
        if (item.sweep_status) {
          const [run, extra] = byId(view?.runs, item.run);
          if (!run || extra || run.status !== item.sweep_status) throw new Error("Completion sweep run not yet readable.");
          if (recentTerminal(view, run, item)) {
            // Only failed runs (never normally completed) are capture candidates (#437).
            // Error item's text is preferred when visible, else the last message of the failed run.
            if (captureRefusal && run.status === "failed") {
              const messages = (view.messages ?? []).filter(message =>
                message.threadId === item.source && message.runId === item.run &&
                typeof message.text === "string" && message.text.trim() &&
                Number.isFinite(Date.parse(message.createdAt)));
              const errors = messages.filter(message => message.role === "error");
              const pool = (errors.length ? errors : messages).sort((a, b) =>
                Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : Number(a.id > b.id)));
              if (pool[0]?.text) pendingCapture = { message: pool[0].text, item, thread: view.thread, run };
            }
            return;
          }
          // A shell-staged run is first read here (#413). Once the active source shows this
          // exact ended run and refuses it for a reason later reads cannot undo (lineage,
          // owner, delegated task, progress wake, start cutoff or age), settle the row.
          // A missing end time, or one still in the future, may become eligible, so that
          // keeps deferring. A row the sweep staged was eligible when read, so its refusal
          // is final only once its run is older than the sweep window.
          const finished = Date.parse(run.completedAt), current = now();
          if (active(view?.thread) && view.thread.id === item.source && view.thread.projectId === item.project &&
              Number.isFinite(finished) && finished <= current &&
              (item.ledger_kind === "shell" || finished < current - sweepWindowMs))
            throw new Settled("missed:ineligible");
          throw new Error("Completion sweep run no longer eligible.");
        }
        const verified = resultPointer(view, item);
        if (!verified) {
          count("defer.result-unavailable");
          throw new Error("Completion result unavailable.");
        }
        setResult.run(verified, item.command_id);
        result = getResult.get(item.command_id)?.result_message;
        if (result !== verified) throw new Error("Completion result changed.");
      },
    };
    // A delegate's run was identified from the shell and its scope is rechecked at the send.
    const receipt = (await exchange(environment, [recipientRequest(item), ...parentRequests(item, true),
      ...(item.delegate_parent ? [] : [source]), {
      tag: "orchestration.dispatchCommand",
      // The source validator establishes and persists the result before this send.
      get payload() { return dispatchPayload(item, messageText(item, result)); },
      rejection: exit => isRecordedRejection(exit) ? declinedReason : transientDispatchError,
      onSendAttempt() {
        if ((!result && !item.sweep_status) || !bound(item, signal) ||
            (item.sweep_status && !laneOk(item)) || !withRoles(environment, roles =>
          route(roles, item) === item.coordinator && store.claim(item, item))) {
          count("defer.final-scope-or-claim");
          throw new Error("Completion is no longer eligible for a send.");
        }
        countSend(item);
      },
    }], signal)).at(-1);
    confirmed(item, receipt, "delivered");
    if (pendingCapture) setImmediate(async () => {
      try { await captureRefusal(pendingCapture); } catch { log("Completion refusal capture failed."); }
    });
  }

  function approvalRequest(event, settleWhenGone) {
    return {
      ...projection(event.source),
      validate(view) {
        if (!eventSources?.wasDecided || !currentApprovals(view, event, event.request).some(candidate => candidate.key === event.key)) {
          // Fail closed when the exact card is missing, no longer pending, or outside the projection window.
          if (settleWhenGone) throw new Settled("missed:superseded");
          throw new Error("Approval is no longer observable as undecided.");
        }
      },
    };
  }

  async function examineEvent(item, signal) {
    const event = JSON.parse(item.event);
    if (!eventBound(event, item.coordinator, signal) ||
        eventDestination(readRoles(environment), event) !== item.coordinator) return count("defer.event-scope");
    // Re-read verdicts and exact-head checks right before delivery. A row never sent is
    // superseded here and can requalify later (readyOpen).
    if (event.kind === "ready" && !(await readyStill(event, signal))) throw new Settled("missed:superseded");
    const requests = [recipientRequest(item)];
    if (event.kind === "approval") requests.push(approvalRequest(event, false));
    requests.push({
      tag: "orchestration.dispatchCommand",
      payload: dispatchPayload(item, messageText(item)),
      rejection: exit => isRecordedRejection(exit) ? declinedReason : transientDispatchError,
      onSendAttempt() {
        if (event.kind === "ready" && superseded(event)) throw new Settled("missed:superseded");
        if (!eventBound(event, item.coordinator, signal) ||
            !withRoles(environment, roles => eventDestination(roles, event) === item.coordinator &&
              (event.kind !== "approval" || !eventSources.wasDecided(environment, event.project, event.source, event.request)) &&
              store.claim(item, item))) throw new Error("Event scope or claim changed.");
        countSend(item);
      },
    });
    const receipt = (await exchange(environment, requests, signal)).at(-1);
    confirmed(item, receipt, "delivered");
  }

  // A durable row that names why a wake can no longer reach its original recipient.
  function scopeLoss(item) {
    const event = item.event && JSON.parse(item.event);
    if (!allowedProjects.has(item.project) || !active(projects.get(item.project))) return "project-out-of-scope";
    if (event && !configured(event)) return "source-unconfigured";
    const inScope = thread => active(threads.get(thread)) && threads.get(thread).projectId === item.project;
    if (![item.coordinator, event ? event.source : item.source, item.delegate_parent].filter(Boolean).every(inScope))
      return "scope-changed";
    if (route(readRoles(environment), item) !== item.coordinator) return "recipient-changed";
    return null;
  }

  // Resend an unconfirmed claim with its original command ID, message ID and text,
  // on a backoff schedule, until it is confirmed, found, or its scope is gone.
  async function redeliver(item, signal) {
    const current = Date.now();
    const delay = Math.min(redeliveryBaseMs * 2 ** Math.min(item.readback_attempts, 16), redeliveryMaxMs);
    if (!reserveRedelivery.run(current + delay, item.command_id, current).changes) return;
    if (signal.aborted || lastSequence === null) return count("defer.redelivery-baseline");
    const lost = scopeLoss(item);
    if (lost) return settle(item, "missed:" + lost);
    if (item.delegate_parent) item = await withRunTask(item);
    const event = item.event && JSON.parse(item.event);
    const result = getResult.get(item.command_id)?.result_message;
    if (!event && !item.sweep_status && !result) return settle(item, "missed:result-unavailable");
    if (event?.kind === "ready" && !(await readyStill(event, signal))) return settle(item, "missed:superseded");
    const text = messageText(item, result);
    const requests = [recipientRequest(item, text), ...parentRequests(item)];
    if (event?.kind === "approval") requests.push(approvalRequest(event, true));
    requests.push({
      tag: "orchestration.dispatchCommand",
      payload: dispatchPayload(item, text),
      rejection: exit => isRecordedRejection(exit) ? declinedReason : transientDispatchError,
      onSendAttempt() {
        if (signal.aborted || lastSequence === null || scopeLoss(item))
          throw new Error("Completion redelivery scope changed.");
        if (event && superseded(event)) throw new Settled("missed:superseded");
        if (!withRoles(environment, roles => route(roles, item) === item.coordinator))
          throw new Error("Completion redelivery recipient changed.");
        countSend(item);
        count("redelivery-sent");
      },
    });
    const receipt = (await exchange(environment, requests, signal)).at(-1);
    confirmed(item, receipt, "redelivered");
  }

  async function readBack(item, signal) {
    const now = Date.now();
    if (!reserveReadback.run(now + repeatReadbackMs, item.command_id, now).changes) return;
    const result = getResult.get(item.command_id)?.result_message;
    const event = item.event && JSON.parse(item.event);
    const scoped = () => event
      ? eventBound(event, item.coordinator, signal) &&
        eventDestination(readRoles(environment), event) === item.coordinator
      : bound(item, signal) && destination(readRoles(environment), item.project, item.source) === item.coordinator;
    if ((!event && !result && !item.sweep_status) || !scoped())
      return count("defer.read-back-scope");
    const [view] = await exchange(environment, [projection(item.coordinator)], signal);
    const [message, extra] = byId(view?.messages, item.command_id);
    if (scoped() && active(view?.thread) && view.thread.id === item.coordinator && view.thread.projectId === item.project &&
        message && !extra && message.threadId === item.coordinator && message.role === "user" &&
        message.text === messageText(item, result) && store.resolve(item, "accepted")) {
      count("read-back");
      record(item, "read-back");
    } else count("defer.read-back");
  }

  function unconfirmed(item) {
    let row;
    try { row = candidateStatus.get(item.command_id); } catch { return; }
    if (row?.status !== "uncertain") return;
    count("retry-scheduled");
    log("Completion wake delivery " + JSON.stringify({ outcome: "retry-scheduled", kind: wakeKind(item),
      wake: item.command_id.slice("command:completion-candidate:".length, "command:completion-candidate:".length + 12) }));
  }

  async function drain() {
    while (queue.size) {
      const keys = [...queue], signal = controller.signal;
      let rows;
      try {
        // A delegate row waiting on its parent's run (#419) is re-examined on the parent's updates.
        rows = keys.includes(null) ? list.all(environment, null, null, null, null)
          : keys.filter(key => key !== readbacks).flatMap(key => list.all(environment, key, key, key, key));
        if (keys.includes(readbacks)) rows.push(...due.all(environment, Date.now()));
      } catch {
        // Keep the keys for the next shell event or safety scan.
        count("defer.outbox-read");
        log("Completion wake could not read its outbox.");
        return false;
      }
      queue.clear();
      const unique = new Map(rows.map(row => [row.command_id, row]));
      const ordered = [...unique.values()].sort((a, b) => Number(a.status === "uncertain") -
        Number(b.status === "uncertain") || a.observation_order - b.observation_order);
      for (const item of ordered) {
        if (signal.aborted) break;
        try {
          if (item.status === "uncertain") await (item.redeliver ? redeliver(item, signal) : readBack(item, signal));
          else if (item.event) await examineEvent(item, signal);
          else await examine(item, signal);
        }
        catch (error) {
          if (error instanceof Settled) settle(item, error.outcome);
          else if (error?.message === declinedReason) settle(item, "missed:declined");
          else if (!signal.aborted) {
            if (error?.deferReason === "parent-active") {
              log("Completion wake deferred: delegate parent is running with T3's own report pending.");
            } else {
              count("defer.exchange");
              log("Completion wake result unavailable or dispatch unconfirmed.");
            }
            unconfirmed(item);
          }
        }
      }
    }
    return true;
  }

  function drainQueued() {
    return flight ??= Promise.resolve().then(drain).then(complete => {
      flight = null;
      if (complete && queue.size) return drainQueued();
    }, error => {
      flight = null;
      throw error;
    });
  }

  return {
    reset,
    stop() {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      reset();
      if (staged.size) log("Completion wake stopped with uncommitted observations.");
      staged.clear();
      obscured.clear();
    },
    async idle() {
      await Promise.all([sweepFlight, eventFlight, obscuredFlight, ...[...runTasks.values()].map(entry => entry.flight)]);
      await flight;
    },
    sweep() {
      if (lastSequence === null) return Promise.resolve();
      const runSweep = sweepFlight ??= sweepRuns(controller.signal).finally(() => { sweepFlight = null; });
      if (!eventSources) return runSweep;
      const eventSweep = eventFlight ??= sweepEvents(controller.signal).finally(() => { eventFlight = null; });
      return Promise.all([runSweep, eventSweep]);
    },
    report() {
      if (laneDiagnostics.size) {
        log("Completion wake lane drops " + JSON.stringify([...laneDiagnostics.values()]));
        laneDiagnostics.clear();
      }
      log("Completion wake counters " + JSON.stringify(counts));
    },
    checkReadbacks() {
      if (lastSequence !== null) {
        queue.add(readbacks);
        stageDelegates();
        void scanObscured()?.catch(() => count("defer.obscured-read"));
      }
      return drainQueued();
    },
    recheck() {
      if (lastSequence !== null) queue.add(null);
      persistStaged();
      return drainQueued();
    },
    ingest(items) {
      for (const item of items) {
        if (item.kind === "snapshot" && !("resolvedRepositoryIdentityRoots" in item)) {
          reset();
          lastSequence = item.snapshot.snapshotSequence;
          if (!sequence(lastSequence)) { reset(); continue; }
          for (const project of item.snapshot.projects) if (active(project)) projects.set(project.id, project);
          count("shell-snapshots");
          for (const thread of item.snapshot.threads) {
            if (!active(thread)) continue;
            threads.set(thread.id, thread);
            if (thread.status === "running") running.add(thread.id);
          }
          // A run that ended while the watcher was disconnected is staged from the baseline.
          for (const thread of threads.values()) stageShellTerminal(thread);
          queue.add(null);
        } else if (lastSequence !== null && sequence(item.sequence) && item.sequence >= lastSequence) {
          lastSequence = item.sequence;
          if (item.kind === "project.updated" && active(item.project)) projects.set(item.project.id, item.project);
          if (item.kind === "project.updated" && !active(item.project)) projects.delete(item.project.id);
          if (item.kind === "project.removed") projects.delete(item.projectId);
          if (item.kind === "thread.removed") {
            threads.delete(item.threadId);
            running.delete(item.threadId);
          }
          if (item.kind !== "thread.updated") continue;
          count("thread-updates");
          const { thread } = item;
          const previous = threads.get(thread.id);
          if (item.location !== "active" || !active(thread)) {
            threads.delete(thread.id);
            running.delete(thread.id);
            continue;
          }
          const sameRun = previous?.latestRunId === thread.latestRunId && previous?.projectId === thread.projectId;
          const observedRunning = sameRun && running.has(thread.id);
          // A follow-up run replaced a run seen running before its end appeared. The shell
          // will never show that end, so the 15 s scan reads this lane until it does.
          if (previous && !sameRun && running.has(thread.id) && id(previous.latestRunId) &&
              previous.projectId === thread.projectId && allowedProjects.has(thread.projectId) && linkPart(thread.id))
            obscured.set(thread.id, previous.latestRunId);
          threads.set(thread.id, thread);
          // T3 can mark a run waiting while it releases background work just
          // before completion. Keep only this run's observed running state.
          if (thread.status === "running" || (thread.status === "waiting" && observedRunning))
            running.add(thread.id);
          else running.delete(thread.id);
          if (thread.status === "completed" && !(sameRun && previous.status === "completed")) {
            count("completed-updates");
            if (observedRunning) stageCompletion(thread);
            else {
              // Coalescing hid the running state; the shell still names the ended run.
              count("drop.no-running-observation");
              stageShellTerminal(thread);
            }
          } else if (thread.status === "failed" && !(sameRun && previous.status === "failed")) stageShellTerminal(thread);
          if (allowedProjects.has(thread.projectId)) queue.add(thread.id);
        }
      }
      // Intake is synchronous and independent of any held network exchange.
      persistStaged();
      return drainQueued();
    },
  };
}


export const completionInitialSnapshotTimeoutMs = 120_000;

export async function followCompletionShell({ wake, subscribe, signal, log = console.error,
  onStartup, onVerifiedSnapshot, onDisconnect, random = Math.random, sleep = delay }) {
  let backoff = 1000;
  const notify = callback => {
    if (!callback) return;
    try { Promise.resolve(callback()).catch(() => log("Completion wake alert callback unavailable.")); }
    catch { log("Completion wake alert callback unavailable."); }
  };
  notify(onStartup);
  while (!signal.aborted) {
    const stream = new AbortController();
    const abort = AbortSignal.any([signal, stream.signal]);
    let safety, sweepTimer;
    const checkOutbox = promise => {
      void promise.catch(() => log("Completion wake could not read its outbox."));
    };
    const receiptCheck = setInterval(() => checkOutbox(wake.checkReadbacks()), redeliveryCheckMs);
    try {
      await subscribe(items => {
        if (abort.aborted) return;
        if (items.some(item => item.kind === "snapshot-required")) {
          wake.reset();
          stream.abort();
          log("Completion wake shell coverage interrupted.");
          return;
        }
        const baseline = items.some(item => item.kind === "snapshot" && !("resolvedRepositoryIdentityRoots" in item));
        if (baseline) {
          backoff = 1000;
          notify(onVerifiedSnapshot);
          clearInterval(safety);
          clearInterval(sweepTimer);
          sweepTimer = setInterval(() => checkOutbox(wake.sweep()), sweepIntervalMs);
          safety = setInterval(() => {
            wake.report();
            checkOutbox(wake.recheck());
          }, 10 * 60_000);
        }
        // Updates are consumed synchronously before network work begins.
        // A later removal or reset can still fence a held send.
        checkOutbox(wake.ingest(items));
        if (baseline) {
          checkOutbox(wake.sweep());
          wake.report();
        }
      }, abort);
    } catch (error) {
      if (!abort.aborted) log(`Completion wake shell unavailable (${t3SocketFailureKind(error)}).`);
    } finally {
      clearInterval(safety);
      clearInterval(sweepTimer);
      clearInterval(receiptCheck);
      wake.reset();
    }
    if (signal.aborted) break;
    notify(onDisconnect);
    const wait = boundedRetryJitter(backoff, random);
    backoff = Math.min(backoff * 2, 30_000);
    await sleep(wait, undefined, { signal }).catch(() => {});
  }
  wake.stop();
  await wake.idle();
}

// Shared by the offline evidence report. Importing this module does not start a watcher.
export { destination as completionDestination, messageText as completionNoticeText };
