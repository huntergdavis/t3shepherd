import { setTimeout as delay } from "node:timers/promises";
import { t3SocketFailureKind } from "./lib/t3-socket.mjs";
import { candidateStore } from "./completion-candidates.mjs";
import { isWorkerRole } from "./public/team-roles.js";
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
const initialReadbackMs = 30_000;
const repeatReadbackMs = 90_000;
const readbackBatchLimit = 4;
const laneDiagnosticLimit = 64;
const readbacks = Symbol("receipt read-back");

function destination(roles, project, source, refuse = () => null) {
  const workers = roles.filter(role => role.thread === source);
  if (!workers.length) return refuse("source-unregistered");
  if (workers.length !== 1) return refuse("source-ambiguous");
  if (workers[0].project !== project) return refuse("source-project-mismatch");
  if (!isWorkerRole(workers[0].role)) return refuse("source-role-ineligible");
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
const messageText = (item, result) => [
  "A registered lane run completed. Inspect its result before deciding whether the assignment is complete.",
  "Project ID " + JSON.stringify(item.project),
  "Lane " + `t3-thread://v2/${item.environment}/${item.source}`,
  "Run ID " + JSON.stringify(item.run),
  "Result message ID " + JSON.stringify(result),
].join("\n");

export function createCompletionWake({ db, environment, allowedProjects, exchange, readRoles, withRoles, log = console.error }) {
  if (!linkPart(environment) || !allowedProjects.size || [...allowedProjects].some(project => !id(project)))
    throw new Error("Completion wake requires an exact environment and project scope.");
  const store = candidateStore(db);
  // Only candidates produced by this watcher can enter this delivery path.
  db.exec(`CREATE TABLE IF NOT EXISTS completion_shell_observations (
    command_id TEXT PRIMARY KEY,
    result_message TEXT
  );
  CREATE TABLE IF NOT EXISTS completion_shell_readbacks (
    command_id TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    due_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS completion_shell_readbacks_due
    ON completion_shell_readbacks(due_at) WHERE attempts < 2;
  CREATE TRIGGER IF NOT EXISTS completion_shell_schedule_readback
    AFTER UPDATE OF status ON completion_candidates
    WHEN OLD.status = 'pending' AND NEW.status = 'uncertain'
      AND EXISTS (SELECT 1 FROM completion_shell_observations WHERE command_id = NEW.command_id)
    BEGIN
      INSERT INTO completion_shell_readbacks(command_id, attempts, due_at)
        VALUES (NEW.command_id, 0, CAST(unixepoch('subsec') * 1000 AS INTEGER) + ${initialReadbackMs});
    END;
  CREATE TRIGGER IF NOT EXISTS completion_shell_clear_readback
    AFTER UPDATE OF status ON completion_candidates
    WHEN OLD.status = 'uncertain' AND NEW.status IN ('accepted', 'denied')
    BEGIN
      DELETE FROM completion_shell_readbacks WHERE command_id = NEW.command_id;
    END`);
  const observe = db.prepare("INSERT OR IGNORE INTO completion_shell_observations(command_id) VALUES (?)");
  const setResult = db.prepare("UPDATE completion_shell_observations SET result_message=? WHERE command_id=? AND result_message IS NULL");
  const getResult = db.prepare("SELECT result_message FROM completion_shell_observations WHERE command_id=?");
  const list = db.prepare(`SELECT c.*, c.rowid AS observation_order
    FROM completion_candidates c JOIN completion_shell_observations o USING (command_id)
    WHERE c.environment = ? AND c.validated = 1 AND c.status = 'pending'
      AND (? IS NULL OR c.source = ? OR c.coordinator = ?)`);
  const due = db.prepare(`SELECT c.*, c.rowid AS observation_order
    FROM completion_shell_readbacks r JOIN completion_candidates c USING (command_id)
    WHERE c.environment = ? AND c.validated = 1 AND c.status = 'uncertain'
      AND r.attempts < 2 AND r.due_at <= ?
    ORDER BY r.due_at, c.rowid LIMIT ${readbackBatchLimit}`);
  const reserveReadback = db.prepare(`UPDATE completion_shell_readbacks
    SET attempts = attempts + 1, due_at = ?
    WHERE command_id = ? AND attempts < 2 AND due_at <= ?`);


  const projects = new Map(), threads = new Map(), running = new Set(), queue = new Set(), staged = new Map();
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
  let lastSequence = null, controller = new AbortController(), flight, retryTimer;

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
      active(projects.get(item.project)) && [item.source, item.coordinator].every(thread => {
        const entry = threads.get(thread);
        return active(entry) && entry.projectId === item.project;
      });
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
      if (candidate) observe.run(candidate.command_id);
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

  async function examine(item, signal) {
    if (!bound(item, signal) || destination(readRoles(environment), item.project, item.source) !== item.coordinator)
      return count("defer.delivery-scope");
    let result = getResult.get(item.command_id)?.result_message;
    const recipient = {
      ...projection(item.coordinator),
      validate(view) {
        if (!active(view?.thread) || view.thread.id !== item.coordinator || view.thread.projectId !== item.project)
          throw new Error("Completion recipient changed.");
      },
    };

    const source = {
      ...projection(item.source),
      validate(view) {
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
    const [, , receipt] = await exchange(environment, [recipient, source, {
      tag: "orchestration.dispatchCommand",
      // The source validator establishes and persists the result before this send.
      get payload() {
        return {
          type: "message.dispatch", commandId: item.command_id, messageId: item.command_id,
          threadId: item.coordinator, text: messageText(item, result),
          attachments: [], createdBy: "user", creationSource: "web", dispatchMode: { type: "queue_after_active" },
        };
      },
      onSendAttempt() {
        if (!result || !bound(item, signal) || !withRoles(environment, roles =>
          destination(roles, item.project, item.source) === item.coordinator && store.claim(item, item))) {
          count("defer.final-scope-or-claim");
          throw new Error("Completion is no longer eligible for a send.");
        }
      },
    }], signal);
    if (confirmationSequence(receipt) !== null && store.resolve(item, "accepted")) count("dispatch-recorded");
    else count("defer.dispatch-receipt");
  }

  async function readBack(item, signal) {
    const now = Date.now();
    if (!reserveReadback.run(now + repeatReadbackMs, item.command_id, now).changes) return;
    const result = getResult.get(item.command_id)?.result_message;
    if (!result || !bound(item, signal) ||
        destination(readRoles(environment), item.project, item.source) !== item.coordinator)
      return count("defer.read-back-scope");
    const [view] = await exchange(environment, [projection(item.coordinator)], signal);
    const [message, extra] = byId(view?.messages, item.command_id);
    if (bound(item, signal) && destination(readRoles(environment), item.project, item.source) === item.coordinator &&
        active(view?.thread) && view.thread.id === item.coordinator && view.thread.projectId === item.project &&
        message && !extra && message.threadId === item.coordinator && message.role === "user" &&
        message.text === messageText(item, result) && store.resolve(item, "accepted")) count("read-back");
    else count("defer.read-back");
  }

  async function drain() {
    while (queue.size) {
      const keys = [...queue], signal = controller.signal;
      let rows;
      try {
        rows = keys.includes(null) ? list.all(environment, null, null, null)
          : keys.filter(key => key !== readbacks).flatMap(key => list.all(environment, key, key, key));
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
          if (item.status === "uncertain") await readBack(item, signal);
          else await examine(item, signal);
        }
        catch {
          if (!signal.aborted) {
            count("defer.exchange");
            log("Completion wake result unavailable or dispatch unconfirmed.");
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
    },
    idle: () => flight,
    report() {
      if (laneDiagnostics.size) {
        log("Completion wake lane drops " + JSON.stringify([...laneDiagnostics.values()]));
        laneDiagnostics.clear();
      }
      log("Completion wake counters " + JSON.stringify(counts));
    },
    checkReadbacks() {
      if (lastSequence !== null) queue.add(readbacks);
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
          threads.set(thread.id, thread);
          // T3 can mark a run waiting while it releases background work just
          // before completion. Keep only this run's observed running state.
          if (thread.status === "running" || (thread.status === "waiting" && observedRunning))
            running.add(thread.id);
          else running.delete(thread.id);
          if (thread.status === "completed" && !(sameRun && previous.status === "completed")) {
            count("completed-updates");
            if (observedRunning) stageCompletion(thread);
            else count("drop.no-running-observation");
          }
          if (allowedProjects.has(thread.projectId)) queue.add(thread.id);
        }
      }
      // Intake is synchronous and independent of any held network exchange.
      persistStaged();
      return drainQueued();
    },
  };
}


export async function followCompletionShell({ wake, subscribe, signal, log = console.error }) {
  let backoff = 1000;
  while (!signal.aborted) {
    const stream = new AbortController();
    const abort = AbortSignal.any([signal, stream.signal]);
    let safety;
    const checkOutbox = promise => {
      void promise.catch(() => log("Completion wake could not read its outbox."));
    };
    const receiptCheck = setInterval(() => checkOutbox(wake.checkReadbacks()), initialReadbackMs);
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
          clearInterval(safety);
          safety = setInterval(() => {
            wake.report();
            checkOutbox(wake.recheck());
          }, 10 * 60_000);
        }
        // Updates are consumed synchronously before network work begins.
        // A later removal or reset can still fence a held send.
        checkOutbox(wake.ingest(items));
        if (baseline) wake.report();
      }, abort);
    } catch (error) {
      if (!abort.aborted) log(`Completion wake shell unavailable (${t3SocketFailureKind(error)}).`);
    } finally {
      clearInterval(safety);
      clearInterval(receiptCheck);
      wake.reset();
    }
    if (signal.aborted) break;
    const wait = backoff;
    backoff = Math.min(backoff * 2, 30_000);
    await delay(wait, undefined, { signal }).catch(() => {});
  }
  wake.stop();
  await wake.idle();
}

// Shared by the offline evidence report. Importing this module does not start a watcher.
export { destination as completionDestination, messageText as completionNoticeText };
