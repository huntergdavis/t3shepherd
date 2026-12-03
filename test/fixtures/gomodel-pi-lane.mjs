import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function piLaneFixture(t, cwd) {
  const dir = mkdtempSync(join(tmpdir(), "gomodel-pi-lane-"));
  const stateDbPath = join(dir, "statev2.sqlite");
  const registryDbPath = join(dir, "roles.sqlite");
  const state = new DatabaseSync(stateDbPath);
  const registry = new DatabaseSync(registryDbPath);
  t.after(() => {
    state.close();
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  });
  cwd ??= dir;
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT, project_id TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT,
      payload_json TEXT, archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, provider_instance_id TEXT,
      provider_thread_id TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT, thread_id TEXT, provider_instance_id TEXT, driver TEXT
    );
  `);
  state.prepare("INSERT INTO projection_projects VALUES ('Example', ?, NULL, NULL)").run(cwd);
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");

  function addLane(thread, role, instance = "pilot-pi") {
    const providerThread = "provider-" + thread;
    state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'Example', ?, ?, '{}', NULL, NULL)")
      .run(thread, instance, providerThread);
    state.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'running', ?, ?, NULL)")
      .run("run-" + thread, thread, instance, providerThread);
    state.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, 'pi')")
      .run(providerThread, thread, instance);
    registry.prepare("INSERT INTO bindings VALUES ('fixture-env', 'Example', ?, ?, NULL)").run(role, thread);
  }
  addLane("writer-thread", "Writer");
  addLane("other-pi-thread", "Reviewer", "other-pi");
  return { addLane, config: { cwd, stateDbPath, registryDbPath, environmentId: "fixture-env" } };
}
