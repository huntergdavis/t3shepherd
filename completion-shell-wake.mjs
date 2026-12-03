import { setTimeout as delay } from "node:timers/promises";
import { createWakeTriage } from "./lib/decisions/wake-triage.mjs";
import { t3SocketFailureKind } from "./lib/t3-socket.mjs";
import { candidateStore } from "./completion-candidates.mjs";
import { isWorkerRole } from "./public/team-roles.js";
import { approvalNotices, eventText, finishedBuilds, githubEvents, journalBuilds, retainedBuildPage } from "./completion-events.mjs";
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
const sweepIntervalMs = 120_000;
const sweepWindowMs = 6 * 60 * 60_000;

const eligibleLane = thread => active(thread) && !thread.delegatedFrom &&
  thread.lineage?.relationshipToParent !== "subagent" && !thread.lineage?.sideChat;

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
const messageText = (item, result) => item.event ? eventText(JSON.parse(item.event), item.environment) : [
  item.sweep_status
    ? "A registered lane run " + item.sweep_status + ". Inspect the run before deciding whether the assignment is complete."
    : "A registered lane run completed. Inspect its result before deciding whether the assignment is complete.",
  "Project ID " + JSON.stringify(item.project),
  "Lane " + `t3-thread://v2/${item.environment}/${item.source}`,
  "Run ID " + JSON.stringify(item.run),
  ...(item.sweep_status ? [] : ["Result message ID " + JSON.stringify(result)]),
].join("\n");

export function createCompletionWake({ db, environment, allowedProjects, exchange, readRoles, withRoles,
  eventSources, wakeTriageFixture, log = console.error, now = Date.now }) {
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
  db.prepare("INSERT OR IGNORE INTO completion_shell_sweep_start VALUES (?, ?)").run(environment, now());
  const firstStart = db.prepare("SELECT started_at FROM completion_shell_sweep_start WHERE environment=?").get(environment).started_at;
  const existing = db.prepare("SELECT 1 FROM completion_candidates WHERE environment=? AND project=? AND source=? AND run=?");
  const swept = db.prepare("INSERT INTO completion_shell_swept VALUES (?, ?)");
  const observe = db.prepare("INSERT OR IGNORE INTO completion_shell_observations(command_id) VALUES (?)");
  const setResult = db.prepare("UPDATE completion_shell_observations SET result_message=? WHERE command_id=? AND result_message IS NULL");
  const getResult = db.prepare("SELECT result_message FROM completion_shell_observations WHERE command_id=?");
  const list = db.prepare(`SELECT c.*, s.sweep_status, e.event, c.rowid AS observation_order
    FROM completion_candidates c JOIN completion_shell_observations o USING (command_id)
    LEFT JOIN completion_shell_swept s USING (command_id)
    LEFT JOIN completion_shell_events e USING (command_id)
    WHERE c.environment = ? AND c.validated = 1 AND c.status = 'pending'
      AND (? IS NULL OR c.source = ? OR c.coordinator = ?)`);
  const due = db.prepare(`SELECT c.*, s.sweep_status, e.event, c.rowid AS observation_order
    FROM completion_shell_readbacks r JOIN completion_candidates c USING (command_id)
    LEFT JOIN completion_shell_swept s USING (command_id)
    LEFT JOIN completion_shell_events e USING (command_id)
    WHERE c.environment = ? AND c.validated = 1 AND c.status = 'uncertain'
      AND r.attempts < 2 AND r.due_at <= ?
    ORDER BY r.due_at, c.rowid LIMIT ${readbackBatchLimit}`);
  const reserveReadback = db.prepare(`UPDATE completion_shell_readbacks
    SET attempts = attempts + 1, due_at = ?
    WHERE command_id = ? AND attempts < 2 AND due_at <= ?`);


  const saveEvent = db.prepare("INSERT INTO completion_shell_events VALUES (?, ?)");
  const prHead = db.prepare("SELECT head FROM completion_shell_pr_heads WHERE environment=? AND repository=? AND number=?");
  const setPrHead = db.prepare(`INSERT INTO completion_shell_pr_heads VALUES (?, ?, ?, ?)
    ON CONFLICT(environment, repository, number) DO UPDATE SET head=excluded.head`);
  const saveBuildStart = db.prepare("INSERT OR IGNORE INTO completion_shell_build_start VALUES (?, ?, ?, ?)");
  const readBuildStart = db.prepare("SELECT started_at FROM completion_shell_build_start WHERE environment=? AND project=? AND prefix=?");
  const ciCursor = new Map(), unitCursor = new Map();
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
  let lastSequence = null, controller = new AbortController(), flight, retryTimer, sweepFlight, eventFlight, approvalCursor = 0, githubCursor = 0;
  let pendingTriage = wakeTriageFixture;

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

  function configured(event) {
    if (event.kind === "approval") return Boolean(eventSources?.wasDecided);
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
      if (previous) return previous.coordinator === coordinator ? "duplicate" : "unbound";
      db.exec("BEGIN IMMEDIATE");
      try {
        const candidate = store.observe(item, item);
        if (!candidate) throw new Error("Event candidate unavailable");
        observe.run(candidate.command_id);
        saveEvent.run(candidate.command_id, JSON.stringify(event));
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
      if (destination(roles, item.project, item.source) !== item.coordinator) return 0;
      let saved = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const run of candidates) {
          if (existing.get(environment, item.project, item.source, run.id)) continue;
          const candidate = store.observe({ ...item, run: run.id, status: run.status }, { ...item, run: run.id });
          if (!candidate) continue;
          observe.run(candidate.command_id);
          swept.run(candidate.command_id, run.status);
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
    const total = { lanes: 0, candidates: 0, unavailable: 0 };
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
    } catch {
      if (!signal.aborted) total.unavailable++;
    } finally {
      log("Completion wake sweep " + JSON.stringify({ ...total, interrupted: signal.aborted }));
    }
  }

  function inspectCompletion(item, signal) {
    const fixture = pendingTriage;
    if (!fixture || fixture.project !== item.project || fixture.source !== item.source || fixture.run !== item.run)
      return;
    pendingTriage = null;
    const status = item.sweep_status ?? "completed";
    // A caller-supplied synthetic sample is inspected once, outside wake delivery.
    setImmediate(async () => {
      if (signal.aborted) return;
      try {
        const triage = createWakeTriage(fixture);
        const advice = await triage({ ...fixture.sample, status });
        if (advice && !signal.aborted) await fixture.inspect(advice);
      } catch { /* Fixture failures have no bearing on dispatch or retries. */ }
    });
  }

  async function examine(item, signal) {
    if (!bound(item, signal) || destination(readRoles(environment), item.project, item.source) !== item.coordinator)
      return count("defer.delivery-scope");
    inspectCompletion(item, signal);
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
        if (item.sweep_status) {
          const [run, extra] = byId(view?.runs, item.run);
          if (!run || extra || run.status !== item.sweep_status || !recentTerminal(view, run, item))
            throw new Error("Completion sweep run no longer eligible.");
          return;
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
        if ((!result && !item.sweep_status) || !bound(item, signal) ||
            (item.sweep_status && !eligibleLane(threads.get(item.source))) || !withRoles(environment, roles =>
          destination(roles, item.project, item.source) === item.coordinator && store.claim(item, item))) {
          count("defer.final-scope-or-claim");
          throw new Error("Completion is no longer eligible for a send.");
        }
      },
    }], signal);
    if (confirmationSequence(receipt) !== null && store.resolve(item, "accepted")) count("dispatch-recorded");
    else count("defer.dispatch-receipt");
  }

  async function examineEvent(item, signal) {
    const event = JSON.parse(item.event);
    if (!eventBound(event, item.coordinator, signal) ||
        eventDestination(readRoles(environment), event) !== item.coordinator) return count("defer.event-scope");
    const requests = [{
      ...projection(item.coordinator),
      validate(view) {
        if (!active(view?.thread) || view.thread.id !== item.coordinator || view.thread.projectId !== item.project)
          throw new Error("Event recipient changed.");
      },
    }];
    if (event.kind === "approval") requests.push({
      ...projection(event.source),
      validate(view) {
        if (!eventSources?.wasDecided || !currentApprovals(view, event, event.request).some(candidate => candidate.key === event.key)) {
          // Fail closed when the exact card is missing, no longer pending, or outside the projection window.
          throw new Error("Approval is no longer observable as undecided.");
        }
      },
    });
    requests.push({
      tag: "orchestration.dispatchCommand",
      payload: {
        type: "message.dispatch", commandId: item.command_id, messageId: item.command_id,
        threadId: item.coordinator, text: messageText(item),
        attachments: [], createdBy: "user", creationSource: "web", dispatchMode: { type: "queue_after_active" },
      },
      onSendAttempt() {
        if (!eventBound(event, item.coordinator, signal) ||
            !withRoles(environment, roles => eventDestination(roles, event) === item.coordinator &&
              (event.kind !== "approval" || !eventSources.wasDecided(environment, event.project, event.source, event.request)) &&
              store.claim(item, item))) throw new Error("Event scope or claim changed.");
      },
    });
    const receipt = (await exchange(environment, requests, signal)).at(-1);
    if (confirmationSequence(receipt) !== null && store.resolve(item, "accepted")) count("dispatch-recorded");
    else count("defer.dispatch-receipt");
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
          else if (item.event) await examineEvent(item, signal);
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
    async idle() { await Promise.all([sweepFlight, eventFlight]); await flight; },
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
    let safety, sweepTimer;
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
    const wait = backoff;
    backoff = Math.min(backoff * 2, 30_000);
    await delay(wait, undefined, { signal }).catch(() => {});
  }
  wake.stop();
  await wake.idle();
}

// Shared by the offline evidence report. Importing this module does not start a watcher.
export { destination as completionDestination, messageText as completionNoticeText };
