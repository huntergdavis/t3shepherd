import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { bindPrivateClaude } from "../scripts/gomodel-claude-private-binding.mjs";

test("private Claude config uses only scoped OAuth ingress and restores the saved direct bytes", async t => {
  const lane = { base: "/private/claude", cwd: "/private/claude/project", project: "t3shepherd",
    role: "vp-claude", threadId: "claude-thread", environmentId: "private-claude" };
  const directSelection = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };
  const directSettings = Buffer.from(JSON.stringify({ providerInstances: {
    claudeAgent: { enabled: true, driver: "claudeAgent", config: { binaryPath: "/pinned/claude", launchArgs: "saved" },
      environment: [{ name: "ANTHROPIC_API_KEY", value: "synthetic-direct-only" },
        { name: "PRESERVED", value: "fixture-value" }] },
  } }, null, 2));
  const options = { lane, directSelection, directSettings,
    gateway: { origin: "http://127.0.0.1:1", token: "synthetic-gateway", model: "claude-sonnet-4-6", authMode: "oauth" },
    observeRun: () => { throw new Error("no native lane"); }, verifyChild: () => false };
  await assert.rejects(bindPrivateClaude({ ...options, lane: { ...lane, project: "LookingGlassNX" } }), /refused/);
  const binding = await bindPrivateClaude(options);
  t.after(binding.close);
  const entry = JSON.parse(binding.stagedSettings).providerInstances.claudeAgent;
  const env = Object.fromEntries(entry.environment.map(({ name, value }) => [name, value]));
  assert.equal(entry.config.launchArgs, "saved");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.PRESERVED, "fixture-value");
  assert.notEqual(env.CLAUDE_CODE_OAUTH_TOKEN, options.gateway.token);
  assert.match(env.ANTHROPIC_BASE_URL, /\/attr\/p\/t3shepherd\/r\/vp-claude\/prov\/claudeagent$/);
  for (const [key, status] of [["wrong-key", 401], [env.CLAUDE_CODE_OAUTH_TOKEN, 403]]) {
    const response = await fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true",
      { method: "POST", headers: { authorization: "Bearer " + key } });
    assert.equal(response.status, status);
  }
  const savedSelection = structuredClone(directSelection);
  directSelection.model = "caller-mutated-model";
  let stopped = false;
  const reverted = await binding.revert(() => { assert.ok(stopped); return binding.stagedSettings; },
    async () => { stopped = true; });
  assert.deepEqual(reverted.settings, directSettings);
  assert.deepEqual(reverted.modelSelection, savedSelection);
});

test("native Claude beta Messages admits the owned current run once with a separate gateway bearer", async t => {
  const base = mkdtempSync(join(tmpdir(), "private-claude-lane-"));
  mkdirSync(join(base, "userdata"));
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  t.after(() => {
    state.close();
    registry.close();
    rmSync(base, { recursive: true, force: true });
  });
  const lane = { base, cwd: join(base, "project"), project: "t3shepherd",
    role: "vp-claude", threadId: "claude-thread", environmentId: "private-claude" };
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT, project_id TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT,
      archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, provider_instance_id TEXT,
      provider_thread_id TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT, thread_id TEXT, provider_instance_id TEXT, driver TEXT
    );
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('claude-thread', 't3shepherd', 'claudeAgent', 'provider-thread', NULL, NULL);
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('owned-run', 'claude-thread', 1, 'running', 'claudeAgent', 'provider-thread', NULL);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('provider-thread', 'claude-thread', 'claudeAgent', 'claudeAgent');
  `);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, lane.cwd);
  registry.exec(`
    CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT);
    INSERT INTO bindings VALUES ('private-claude', 't3shepherd', 'vp-claude', 'claude-thread', NULL);
    INSERT INTO bindings VALUES ('another-env', 't3shepherd', 'another-role', 'claude-thread', NULL);
  `);

  const calls = [];
  const responseFrame = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const server = createServer(async (req, res) => {
    calls.push({
      path: req.url, method: req.method, bearer: req.headers.authorization,
      apiKey: req.headers["x-api-key"], userPath: req.headers["x-gomodel-user-path"],
      beta: req.headers["anthropic-beta"], body: JSON.parse(await text(req)),
    });
    res.writeHead(200, { "content-type": "text/event-stream" }).end(responseFrame);
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, "listening");

  const selection = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };
  const gatewayToken = "synthetic-native-claude-gateway";
  let owned = false;
  let observedRun = "unprojected-run";
  let ownershipReads = 0;
  let awaitingRun = true;
  const binding = await bindPrivateClaude({
    lane, directSelection: selection, directSettings: Buffer.from(JSON.stringify({ providerInstances: {
      claudeAgent: { enabled: true, driver: "claudeAgent", config: { binaryPath: "/pinned/claude" }, environment: [] },
    } })),
    gateway: { origin: "http://127.0.0.1:" + server.address().port, token: gatewayToken,
      model: selection.model, authMode: "oauth" },
    awaitingRun: () => awaitingRun,
    observeRun: () => {
      if (observedRun === "unprojected-run") awaitingRun = false;
      return { id: observedRun, threadId: lane.threadId, status: "running", modelSelection: selection };
    },
    verifyChild(run) {
      assert.equal(run.id, "owned-run");
      ownershipReads++;
      if (!owned) awaitingRun = false;
      return owned;
    },
  });
  t.after(binding.close);
  const env = Object.fromEntries(JSON.parse(binding.stagedSettings).providerInstances.claudeAgent.environment
    .map(({ name, value }) => [name, value]));
  const body = { model: selection.model, stream: true, messages: [] };
  const send = () => fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
    method: "POST", headers: { authorization: "Bearer " + env.CLAUDE_CODE_OAUTH_TOKEN,
      "content-type": "application/json", "anthropic-beta": "oauth-2025-04-20",
      "x-gomodel-user-path": "/projects/spoof/roles/other" },
    body: JSON.stringify(body),
  });

  assert.equal((await send()).status, 403);
  assert.equal(ownershipReads, 0);
  observedRun = "owned-run";
  awaitingRun = true;
  assert.equal((await send()).status, 403);
  assert.ok(ownershipReads > 0);
  assert.deepEqual(calls, []);

  owned = true;
  awaitingRun = true;
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), responseFrame);
  assert.notEqual(env.CLAUDE_CODE_OAUTH_TOKEN, gatewayToken);
  assert.deepEqual(calls, [{ path: "/p/anthropic/v1/messages?beta=true", method: "POST",
    bearer: "Bearer " + gatewayToken, apiKey: undefined, userPath: "/projects/t3shepherd/roles/vp-claude",
    beta: "oauth-2025-04-20", body }]);
  const verified = ownershipReads;
  assert.equal((await send()).status, 403);
  assert.equal(ownershipReads, verified);
  assert.equal(calls.length, 1);
});
