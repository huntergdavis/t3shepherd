import assert from "node:assert/strict";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";

const env = "env-local";
const project = "project-alpha";
const cwd = "/projects/alpha";
const worktree = "/worktrees/alpha/t3-writer";
const attribution = (role, projectId = project) => ({ project: projectId, role, ambiguous: role === "shared" });
const miss = attribution("unassigned", "unattributed");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-attribution-"));
  const stateDbPath = join(dir, "statev2.sqlite");
  const registryDbPath = join(dir, "roles.db");
  const state = new DatabaseSync(stateDbPath);
  const registry = new DatabaseSync(registryDbPath);
  t.after(() => {
    state.close();
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  });
  state.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, default_provider TEXT, active_provider_thread_id TEXT,
      provider_instance_id TEXT, payload_json TEXT, archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, provider TEXT,
      provider_instance_id TEXT, provider_thread_id TEXT, requested_at TEXT, completed_at TEXT,
      UNIQUE(thread_id, ordinal)
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider_instance_id TEXT, provider_session_id TEXT,
      driver TEXT
    );
  `);
  // Purposefully omit approval_authority. The attribution query requires no such column.
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");

  function addProject(id = project, root = cwd) {
    state.prepare("INSERT INTO projection_projects VALUES (?, 'Editable title', ?, NULL, NULL)").run(id, root);
  }
  function addRun(thread, {
    id = "run-" + thread, ordinal = 1, instance = "codex", providerThread = "pt-" + thread,
    status = "running", completed = null,
  } = {}) {
    state.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES
      (?, ?, ?, ?, ?, ?, ?, '2026-12-01T00:00:00Z', ?)`).run(
      id, thread, ordinal, status, instance, instance, providerThread, completed,
    );
  }
  function bind(thread, role, { environment = env, projectId = project, until = null } = {}) {
    registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, ?)").run(environment, projectId, role, thread, until);
  }
  function addThread(thread, {
    projectId = project, role, path, driver = "codex", instance = driver, providerThread = "pt-" + thread,
    session = "session-" + thread, status = "running",
  } = {}) {
    state.prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`).run(
      thread, projectId, instance, providerThread, instance, JSON.stringify({ worktreePath: path }),
    );
    if (providerThread) {
      state.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)").run(
        providerThread, thread, instance, session, driver,
      );
    }
    if (status) addRun(thread, { instance, providerThread, status });
    if (role) bind(thread, role, { projectId });
  }
  const resolver = options => createT3AttributionResolver({
    stateDbPath, registryDbPath, environmentId: env, ttlMs: 0, ...options,
  });
  addProject();
  return { stateDbPath, registryDbPath, state, registry, addProject, addThread, addRun, bind, resolver };
}

test("exact thread uses a current binding in the exact environment and projected project", t => {
  const f = fixture(t);
  f.addThread("writer", { role: "Writer", status: null });
  f.bind("writer", "Reviewer", { environment: "env-other" });
  f.bind("writer", "Coordinator", { projectId: "project-other" });
  f.bind("writer", "Old", { until: "2026-12-01" });
  const resolve = f.resolver();
  assert.deepEqual(resolve({ threadId: "writer", projectId: project, environmentId: env }), attribution("writer"));
  assert.deepEqual(resolve({ threadId: "writer", cwd: "/elsewhere" }), attribution("writer"));

  for (const input of [
    { threadId: "Writer" }, { threadId: "writ" }, { threadId: "writer", environmentId: "env-other" },
    { threadId: "writer", projectId: "project-other" }, { threadId: "writer", provider: "claudeAgent" },
    { threadId: "unknown", cwd, provider: "codex" },
  ]) assert.deepEqual(resolve(input), miss, JSON.stringify(input));

  f.registry.prepare("UPDATE bindings SET until = '2026-12-02' WHERE role = 'Writer'").run();
  assert.deepEqual(resolve({ threadId: "writer" }), miss);
});

test("provider thread, session and run correlate by exact IDs and agree on the same live lane", t => {
  const f = fixture(t);
  f.addThread("writer", { role: "Writer", instance: "codex-writer" });
  f.addThread("reviewer", { role: "Reviewer", instance: "codex-reviewer" });
  const resolve = f.resolver();
  for (const input of [
    { providerThreadId: "pt-writer" }, { sessionId: "session-writer" }, { sessionId: "pt-writer" },
    { runId: "run-writer" }, {
      environmentId: env, projectId: project, threadId: "writer", provider: "codex", providerInstanceId: "codex-writer",
      providerThreadId: "pt-writer", sessionId: "session-writer", runId: "run-writer",
    },
  ]) assert.deepEqual(resolve(input), attribution("writer"), JSON.stringify(input));

  for (const input of [
    { providerThreadId: "pt-writ" }, { providerThreadId: "PT-writer" }, { sessionId: "session-writ" },
    { providerThreadId: "pt-writer", sessionId: "session-reviewer" },
    { runId: "run-writer", providerThreadId: "pt-reviewer" },
    { runId: "run-writer", threadId: "reviewer" },
    { runId: "run-writer", provider: "claudeAgent" },
    { runId: "run-writer", providerInstanceId: "codex-reviewer" },
    { runId: "run-writer", projectId: "project-other" },
  ]) assert.deepEqual(resolve({ cwd, ...input }), miss, JSON.stringify(input));
});

test("native instance aliases match driver hints for exact and ambiguous cwd attribution", t => {
  const f = fixture(t);
  f.addThread("writer", { role: "Writer", instance: "codex_work" });
  const resolve = f.resolver();
  for (const input of [
    { threadId: "writer" }, { providerThreadId: "pt-writer" }, { sessionId: "session-writer" },
    { runId: "run-writer" }, { cwd },
  ]) {
    for (const hints of [
      { provider: "codex" }, { providerInstanceId: "codex_work" },
      { provider: "codex", providerInstanceId: "codex_work" },
    ]) assert.deepEqual(resolve({ ...input, ...hints }), attribution("writer"));
  }
  f.addThread("reviewer", { role: "Reviewer" });
  assert.deepEqual(resolve({ cwd, provider: "codex" }), attribution("shared"));
  assert.deepEqual(resolve({ cwd, provider: "codex", providerInstanceId: "codex_work" }), attribution("writer"));
  assert.deepEqual(resolve({ threadId: "writer", provider: "codex_work" }), miss);
  assert.deepEqual(resolve({ threadId: "writer", provider: "codex", providerInstanceId: "codex" }), miss);
});

test("missing driver evidence cannot prove a match or break a tie", t => {
  const f = fixture(t);
  f.addThread("writer", { role: "Writer", instance: "codex_work", driver: null, session: "common" });
  const resolve = f.resolver();
  assert.deepEqual(resolve({ cwd, provider: "codex" }), attribution("unassigned"));
  assert.deepEqual(resolve({ threadId: "writer", provider: "codex" }), miss);
  assert.deepEqual(resolve({ threadId: "writer", providerInstanceId: "codex_work" }), attribution("writer"));

  f.addThread("reviewer", { role: "Reviewer", session: "common" });
  assert.deepEqual(resolve({ cwd, provider: "codex" }), attribution("shared"));
  assert.deepEqual(resolve({ sessionId: "common", provider: "codex" }), attribution("shared"));
  f.state.exec("UPDATE orchestration_v2_projection_provider_threads SET driver = 'claudeAgent' WHERE thread_id = 'writer'");
  assert.deepEqual(resolve({ cwd, provider: "codex" }), attribution("reviewer"));
  assert.deepEqual(resolve({ providerThreadId: "pt-writer", provider: "codex" }), miss);
  f.state.exec("UPDATE orchestration_v2_projection_provider_threads SET provider_instance_id = 'codex', driver = 'codex' WHERE thread_id = 'writer'");
  assert.deepEqual(resolve({ providerThreadId: "pt-writer", provider: "codex" }), miss);
  assert.deepEqual(resolve({ cwd, provider: "codex" }), attribution("shared"));
});

test("stale, inactive, archived and provider-switched records cannot resolve a live run", t => {
  const f = fixture(t);
  f.addThread("writer", { role: "Writer" });
  f.addRun("writer", { id: "queued", ordinal: 2, status: "queued" });
  const resolve = f.resolver();
  assert.deepEqual(resolve({ runId: "run-writer" }), attribution("writer"));
  assert.deepEqual(resolve({ runId: "queued" }), miss);

  f.addRun("writer", { id: "newer", ordinal: 3, status: "completed", completed: "2026-12-01T00:05:00Z" });
  assert.deepEqual(resolve({ runId: "run-writer" }), miss);
  assert.deepEqual(resolve({ providerThreadId: "pt-writer" }), miss);

  f.state.exec("DELETE FROM orchestration_v2_projection_runs WHERE ordinal > 1");
  f.state.exec("UPDATE orchestration_v2_projection_runs SET completed_at = '2026-12-01T00:05:00Z'");
  assert.deepEqual(resolve({ sessionId: "session-writer" }), miss);
  f.state.exec("UPDATE orchestration_v2_projection_runs SET completed_at = NULL, status = 'waiting'");
  assert.deepEqual(resolve({ sessionId: "session-writer" }), miss);
  f.state.exec("UPDATE orchestration_v2_projection_runs SET status = 'running'");
  f.state.exec("UPDATE orchestration_v2_projection_threads SET active_provider_thread_id = 'different'");
  assert.deepEqual(resolve({ providerThreadId: "pt-writer" }), miss);
  f.state.exec("UPDATE orchestration_v2_projection_threads SET active_provider_thread_id = 'pt-writer', provider_instance_id = 'other'");
  assert.deepEqual(resolve({ providerThreadId: "pt-writer" }), miss);
  f.state.exec("UPDATE orchestration_v2_projection_threads SET provider_instance_id = 'codex', archived_at = '2026-12-01'");
  assert.deepEqual(resolve({ threadId: "writer" }), miss);
  f.state.exec("UPDATE orchestration_v2_projection_threads SET archived_at = NULL");
  f.state.exec("UPDATE projection_projects SET deleted_at = '2026-12-01'");
  assert.deepEqual(resolve({ threadId: "writer" }), miss);
});

test("cwd identifies the longest component ancestor and a running lane at that location", t => {
  const f = fixture(t);
  f.addThread("root", { role: "Coordinator" });
  f.addThread("writer", { role: "Writer", path: worktree });
  f.addThread("reviewer", { role: "Reviewer", path: worktree, driver: "claudeAgent" });
  f.addProject("nested", cwd + "/nested");
  f.addThread("nested-writer", { projectId: "nested", role: "Writer" });
  const resolve = f.resolver();

  assert.deepEqual(resolve({ cwd, provider: "codex" }), attribution("coordinator"));
  assert.deepEqual(resolve({ cwd: worktree + "/src/", provider: "codex" }), attribution("writer"));
  assert.deepEqual(resolve({ cwd: worktree, provider: "claudeAgent" }), attribution("reviewer"));
  assert.deepEqual(resolve({ cwd: worktree, provider: "opencode-go" }), attribution("unassigned"));
  assert.deepEqual(resolve({ cwd: worktree }), attribution("unassigned"));
  assert.deepEqual(resolve({ cwd: cwd + "/nested/lib", providerInstanceId: "codex" }), attribution("writer", "nested"));
  assert.deepEqual(resolve({ cwd: cwd + "/nested", projectId: project, provider: "codex" }), miss);
  for (const path of [worktree + "-other", cwd + "backup", "projects/alpha", worktree + "/../t3-writer"]) {
    assert.deepEqual(resolve({ cwd: path, provider: "codex" }), miss, path);
  }
});

test("ambiguous lanes share a known project, and equal roots across projects stay unattributed", t => {
  const f = fixture(t);
  f.addThread("writer", { path: worktree, role: "Writer", session: "common" });
  f.addThread("reviewer", { path: worktree, role: "Reviewer", session: "common", instance: "codex-second" });
  const resolve = f.resolver();
  assert.deepEqual(resolve({ cwd: worktree, provider: "codex" }), attribution("shared"));
  assert.deepEqual(resolve({ sessionId: "common", provider: "codex" }), attribution("shared"));
  assert.deepEqual(resolve({ sessionId: "common", providerInstanceId: "codex-second" }), attribution("reviewer"));
  f.addProject("project-beta", worktree);
  f.addThread("other", { projectId: "project-beta", role: "Writer", session: "common" });
  assert.deepEqual(resolve({ cwd: worktree, provider: "codex" }), miss);
  assert.deepEqual(resolve({ sessionId: "common", provider: "codex" }), miss);
});

test("a matching cwd does not assign a role from inactive lanes or unrelated worktrees", t => {
  const f = fixture(t);
  f.addThread("writer", { path: worktree, role: "Writer", status: "completed" });
  f.addThread("queued", { path: worktree, role: "Reviewer", status: "queued" });
  f.addThread("other", { path: worktree + "-other", role: "Coordinator" });
  const resolve = f.resolver();
  assert.deepEqual(resolve({ cwd: worktree + "/src", provider: "codex" }), attribution("unassigned"));
  f.addThread("unregistered", { path: worktree });
  assert.deepEqual(resolve({ cwd: worktree, provider: "codex" }), attribution("unassigned"));
  f.addThread("runner", { path: worktree, role: "Runner" });
  assert.deepEqual(resolve({ cwd: worktree, provider: "codex" }), attribution("shared"));
});

test("missing and exclusively locked databases degrade without creating files or caching errors", t => {
  const f = fixture(t);
  f.addThread("writer", { role: "Writer" });
  const input = { threadId: "writer" };
  for (const option of ["stateDbPath", "registryDbPath"]) {
    const missing = f[option] + ".missing";
    const resolve = f.resolver({ [option]: missing, ttlMs: 3000 });
    assert.deepEqual(resolve(input), miss);
    assert.equal(existsSync(missing), false);
  }

  for (const db of [f.state, f.registry]) {
    const resolve = f.resolver({ ttlMs: 3000, now: () => 0 });
    db.exec("BEGIN EXCLUSIVE");
    try {
      assert.deepEqual(resolve(input), miss);
    } finally {
      db.exec("ROLLBACK");
    }
    assert.deepEqual(resolve(input), attribution("writer"));
  }
});

test("WAL writes can commit with the resolver idle and read committed attribution on a fresh lookup", t => {
  const f = fixture(t);
  f.state.exec("PRAGMA journal_mode = WAL");
  f.registry.exec("PRAGMA journal_mode = WAL");
  f.addThread("writer", { role: "Writer" });
  const resolve = f.resolver();
  assert.deepEqual(resolve({ threadId: "writer" }), attribution("writer"));
  f.registry.exec("BEGIN IMMEDIATE; UPDATE bindings SET role = 'Reviewer'");
  assert.deepEqual(resolve({ threadId: "writer" }), attribution("writer"));
  f.registry.exec("COMMIT");
  assert.deepEqual(resolve({ threadId: "writer" }), attribution("reviewer"));
});

test("default cache expires at 3000 ms, isolates exact constraints and protects cached results", t => {
  const f = fixture(t);
  f.addThread("writer", { path: worktree, role: "Writer", instance: "codex-writer" });
  const input = { threadId: "writer", runId: "run-writer", provider: "codex", providerInstanceId: "codex-writer" };
  let time = 0;
  const resolve = f.resolver({ ttlMs: undefined, now: () => time });
  const result = resolve(input);
  assert.deepEqual(result, attribution("writer"));
  result.role = "poison";
  f.registry.exec("UPDATE bindings SET role = 'Reviewer'");

  time = 2999;
  assert.deepEqual(resolve(input), attribution("writer"));
  for (const mismatch of [
    { environmentId: "other" }, { projectId: "other" }, { runId: "other" }, { provider: "other" },
    { providerInstanceId: "other" }, { threadId: "other" }, { sessionId: "other" }, { providerThreadId: "other" },
  ]) assert.deepEqual(resolve({ ...input, ...mismatch }), miss);

  time = 3000;
  assert.deepEqual(resolve(input), attribution("reviewer"));

  const configured = f.resolver({ ttlMs: 5, now: () => time });
  const byCwd = { cwd: worktree, provider: "codex" };
  assert.deepEqual(configured(byCwd), attribution("reviewer"));
  renameSync(f.stateDbPath, f.stateDbPath + ".offline");
  try {
    time += 4;
    assert.deepEqual(configured(byCwd), attribution("reviewer"));
    assert.deepEqual(configured({ ...byCwd, cwd: cwd }), miss);
    time += 1;
    assert.deepEqual(configured(byCwd), miss);
  } finally {
    renameSync(f.stateDbPath + ".offline", f.stateDbPath);
  }
  assert.deepEqual(configured(byCwd), attribution("reviewer"));
});
