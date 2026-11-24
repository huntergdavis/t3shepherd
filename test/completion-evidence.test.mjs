import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { candidateStore } from "../completion-candidates.mjs";
import { inspectCompletionEvidence } from "../completion-evidence.mjs";
import { completionNoticeText } from "../completion-shell-wake.mjs";

function fixture(t) {
  const native = new DatabaseSync(":memory:"), roles = new DatabaseSync(":memory:"), outbox = new DatabaseSync(":memory:");
  t.after(() => { native.close(); roles.close(); outbox.close(); });
  native.exec(`
    CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT);
    INSERT INTO projection_projects VALUES('project', NULL, NULL);
    CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, application_event_version INTEGER,
      aggregate_kind TEXT, stream_id TEXT, event_type TEXT, command_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT,
      completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_command_receipts(command_id TEXT PRIMARY KEY, command_type TEXT,
      aggregate_kind TEXT, aggregate_id TEXT, status TEXT, result_sequence INTEGER);
  `);
  roles.exec(`
    CREATE TABLE bindings(project TEXT, role TEXT, thread TEXT, environment_id TEXT, until TEXT);
    INSERT INTO bindings VALUES ('project', 'Worker', 'source', 'fixture', NULL),
      ('project', 'Coordinator', 'coordinator', 'fixture', NULL);
  `);
  const store = candidateStore(outbox);
  outbox.exec("CREATE TABLE completion_shell_observations(command_id TEXT PRIMARY KEY, result_message TEXT)");
  for (const id of ["source", "coordinator"]) native.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'project', NULL, NULL, ?)").run(id,
    JSON.stringify({ id, projectId: "project", lineage: { relationshipToParent: null } }));
  function event(sequence, thread, type, payload, commandId = null) {
    native.prepare("INSERT INTO orchestration_events VALUES (?, 2, 'thread', ?, ?, ?, ?)").run(sequence, thread, type, commandId, JSON.stringify(payload));
  }
  function run(sequence, id, fields = {}) {
    const payload = { id, status: "completed", threadId: "source", ...fields };
    event(sequence, "source", "run.updated", { id, status: "completed" });
    native.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, 'source', ?, '2026-11-24T08:00:00Z', ?)")
      .run(id, payload.status, JSON.stringify(payload));
  }
  const scope = { native, roles, outbox, environment: "fixture", project: "project", source: "source", after: 10, through: 30 };
  event(10, "source", "thread.created", {});
  event(30, "source", "thread.updated", {});
  function observe(id, recipient = "coordinator") {
    const values = { ...scope, run: id, status: "completed" };
    const item = store.observe(values, { ...values, coordinator: recipient });
    outbox.prepare("INSERT INTO completion_shell_observations VALUES (?, 'exact-result')").run(item.command_id);
    return store.claim(values, { ...values, coordinator: recipient });
  }
  function notice(item, changes = {}) {
    return { id: item.command_id, threadId: item.coordinator, role: "user",
      text: completionNoticeText(item, "exact-result"), ...changes };
  }
  const report = changes => inspectCompletionEvidence({ ...scope, ...changes });
  return { native, roles, outbox, event, run, observe, notice, report };
}

test("retained completed events show results omitted by a shell, with existing claims and no coverage claim", t => {
  const f = fixture(t);
  f.run(12, "missed-one");
  f.run(18, "known");
  f.run(19, "changed-route");
  f.run(20, "rolled-back", { status: "rolled_back" });
  f.run(22, "delegated", { delegatedTaskId: "external" });
  f.event(24, "foreign", "run.updated", { id: "foreign-run", status: "completed" });
  f.event(26, "source", "run.updated", { id: "absent-projection", status: "completed" });
  f.observe("known");
  f.observe("changed-route", "previous");
  const report = f.report();
  assert.equal(report.coverage, "unproven");
  assert.deepEqual(report.completions, [
    { run: "missed-one", sequence: 12, outboxStatus: "no-row" },
    { run: "known", sequence: 18, outboxStatus: "uncertain" },
    { run: "changed-route", sequence: 19, outboxStatus: "different-recipient" },
  ]);
  assert.deepEqual(report.uncertain.map(row => row.outcome), ["uncertain"]);
  assert.deepEqual(f.outbox.prepare("SELECT status FROM completion_candidates ORDER BY rowid").all().map(row => row.status),
    ["uncertain", "uncertain"]);
  assert.equal(f.native.prepare("SELECT count(*) AS n FROM orchestration_command_receipts").get().n, 0);
});

test("wrong environment, wrong native project, ambiguous roles, and missing boundaries provide no evidence", t => {
  const f = fixture(t);
  f.run(12, "eligible");
  assert.equal(f.report({ environment: "other" }).status, "routing-unverified");
  assert.equal(f.report({ through: 28 }).status, "interval-boundary-unavailable");
  f.native.exec("UPDATE projection_projects SET archived_at='archived'");
  assert.equal(f.report().status, "routing-unverified");
  f.native.exec("UPDATE projection_projects SET archived_at=NULL");
  f.native.exec("UPDATE orchestration_v2_projection_threads SET project_id='foreign' WHERE thread_id='coordinator'");
  assert.equal(f.report().status, "routing-unverified");
  f.native.exec("UPDATE orchestration_v2_projection_threads SET project_id='project'");
  f.roles.exec("INSERT INTO bindings VALUES ('project','Coordinator','rival','fixture',NULL)");
  assert.deepEqual(f.report().completions, []);
});

for (const [condition, outcome] of [
  ["exact", "receipt-and-exact-message-event"],
  ["wrong command type", "uncertain"], ["wrong receipt scope", "uncertain"],
  ["different body", "uncertain"], ["denied", "uncertain"],
  ["wrong event command", "uncertain"], ["competing event", "uncertain"],
]) {
  test(`an uncertain wake retains its claim with ${condition} captured receipt evidence`, t => {
    const f = fixture(t);
    const item = f.observe("known");
    const type = condition === "wrong command type" ? "thread.create" : "message.dispatch";
    const dest = condition === "wrong receipt scope" ? "foreign" : "coordinator";
    const status = condition === "denied" ? "rejected" : "accepted";
    f.native.prepare("INSERT INTO orchestration_command_receipts VALUES (?, ?, 'thread', ?, ?, 52)")
      .run(item.command_id, type, dest, status);
    f.event(50, "coordinator", "message.updated", f.notice(item,
      condition === "different body" ? { text: "private text" } : undefined),
      condition === "wrong event command" ? "another-command" : item.command_id);
    if (condition === "competing event") f.event(51, "coordinator", "message.updated", f.notice(item, { text: "different" }), item.command_id);
    f.event(52, "coordinator", "run.updated", {}, item.command_id);
    const report = f.report();
    assert.deepEqual(report.uncertain, [{ commandId: item.command_id, outcome, ...(outcome !== "uncertain" && { sequence: 52 }) }]);
    assert.doesNotMatch(JSON.stringify(report), /private text|A registered lane/);
    const withoutBoundary = f.report({ through: 29 });
    assert.equal(withoutBoundary.status, "interval-boundary-unavailable");
    assert.deepEqual(withoutBoundary.uncertain, report.uncertain);
    assert.equal(f.outbox.prepare("SELECT status FROM completion_candidates").get().status, "uncertain");
  });
}

test("an oversized interval returns explicit refusal without partial rows", t => {
  const f = fixture(t);
  for (let i = 0; i < 257; i++) f.run(100 + i, "run-" + i);
  const result = f.report({ through: 356 });
  assert.equal(result.status, "interval-over-budget");
  assert.equal(result.coverage, "unproven");
  assert.deepEqual(result.completions, []);
});

test("the offline CLI opens captured database files read-only and leaves their bytes unchanged", t => {
  const f = fixture(t);
  f.run(12, "missed");
  const directory = mkdtempSync(join(process.cwd(), ".completion-evidence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = [f.native, f.roles, f.outbox].map((db, index) => {
    const path = join(directory, index + ".db");
    db.prepare("VACUUM INTO ?").run(path);
    return path;
  });
  const before = files.map(path => readFileSync(path));
  const result = spawnSync(process.execPath, ["scripts/completion-evidence.mjs", ...files, "fixture", "project", "source", "10", "30"],
    { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).completions, [{ run: "missed", sequence: 12, outboxStatus: "no-row" }]);
  assert.deepEqual(files.map(path => readFileSync(path)), before);
});

test("captured receipt checks match swept failed-run notices without a result message", t => {
  const f = fixture(t);
  const item = f.observe("failed-sweep");
  const swept = { ...item, sweep_status: "failed" };
  f.outbox.exec("CREATE TABLE completion_shell_swept(command_id TEXT PRIMARY KEY, sweep_status TEXT)");
  f.outbox.prepare("INSERT INTO completion_shell_swept VALUES (?, 'failed')").run(item.command_id);
  f.outbox.exec("UPDATE completion_shell_observations SET result_message=NULL");
  f.native.prepare("INSERT INTO orchestration_command_receipts VALUES (?, 'message.dispatch', 'thread', 'coordinator', 'accepted', 52)")
    .run(item.command_id);
  f.event(52, "coordinator", "message.updated", { ...f.notice(item), text: completionNoticeText(swept) }, item.command_id);
  assert.deepEqual(f.report().uncertain, [{ commandId: item.command_id, outcome: "receipt-and-exact-message-event", sequence: 52 }]);
});
