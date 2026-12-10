import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { bindPrivateCodex } from "../scripts/gomodel-codex-private-binding.mjs";

test("private Codex requires a fresh scoped apply and restores saved home, settings and model", async t => {
  const base = "/private/codex";
  const lane = { base, cwd: base + "/project", project: "t3shepherd", role: "vp-codex",
    threadId: "codex-thread", environmentId: "private-codex" };
  const directSelection = { instanceId: "codex", model: "gpt-6.2-sol" };
  const directSettings = Buffer.from(JSON.stringify({ providerInstances: {
    codex: { enabled: true, driver: "codex", config: { binaryPath: "/pinned/codex",
      setupMode: "existing", homePath: base + "/codex-direct", launchArgs: "-c thread_unload=true" } },
  } }, null, 2));
  const directProfile = Buffer.from('model_provider = "openai"\n');
  const now = Date.now();
  const relay = { origin: "http://127.0.0.1:1", token: "synthetic-codex-relay", epoch: "fresh-private-slot", maxRequests: 2,
    notBefore: new Date(now - 5000), deadline: new Date(now + 60000) };
  const applied = { epoch: relay.epoch, origin: relay.origin, scope: "/projects/t3shepherd/roles/vp-codex",
    model: "gpt-6.2-sol", ready: true, appliedAt: new Date(now - 1000) };
  const mcpArgs = ['mcp_servers.sheep-recall={command="/usr/bin/false",enabled=false}',
    'mcp_servers.t3shepard-team={command="/usr/bin/false",enabled=false}'];
  const options = { lane, directSettings, directProfile, directSelection, mcpArgs, relay,
    confirmApply: () => applied, observeRun: () => { throw new Error("no native lane"); }, verifyAppServer: () => false };
  await assert.rejects(bindPrivateCodex({ ...options, lane: { ...lane, project: "LookingGlassNX" } }), /refused/);
  await assert.rejects(bindPrivateCodex({ ...options, confirmApply: () => ({ ...applied, appliedAt: new Date(now - 10000) }) }), /refused/);
  await assert.rejects(bindPrivateCodex({ ...options, confirmApply: () => ({ ...applied, scope: "/projects/t3shepherd/roles/shared" }) }), /refused/);
  const { origin: _, ...relayWithoutOrigin } = relay;
  let implicitOriginReads = 0;
  await assert.rejects(async () => {
    const unexpected = await bindPrivateCodex({ ...options, relay: relayWithoutOrigin,
      confirmApply() {
        implicitOriginReads++;
        return { ...applied, origin: "http://127.0.0.1:8080" };
      } });
    await unexpected.close();
  }, /refused/);
  assert.equal(implicitOriginReads, 0);
  const binding = await bindPrivateCodex(options);
  t.after(binding.close);
  const settings = JSON.parse(binding.stagedSettings).providerInstances.codex.config;
  assert.equal(settings.homePath, base + "/codex-routed");
  assert.ok(settings.launchArgs.startsWith("-c thread_unload=true "));
  assert.ok(mcpArgs.every(arg => settings.launchArgs.includes(arg)));
  assert.match(binding.routedProfile, /\/shared\/prov\/codex\/v1/);
  assert.match(binding.routedProfile, /request_max_retries = 0\nstream_max_retries = 0/);
  const key = binding.appEnv.T3SHEPHERD_CODEX_PRIVATE_INGRESS;
  assert.notEqual(key, relay.token);
  assert.ok(!binding.routedProfile.includes(key) && !binding.stagedSettings.includes(key));
  const url = /base_url = "([^"]+)"/u.exec(binding.routedProfile)[1];
  for (const [bearer, status] of [["wrong-key", 401], [key, 503]]) {
    const response = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + bearer } });
    assert.equal(response.status, status);
  }
  const savedSelection = structuredClone(directSelection);
  directSelection.model = "caller-mutated-model";
  let stopped = false;
  const restored = await binding.revert(() => {
    assert.ok(stopped);
    return { settings: binding.stagedSettings, profile: binding.routedProfile };
  }, () => { stopped = true; });
  assert.deepEqual(restored.settings, directSettings);
  assert.deepEqual(restored.profile, directProfile);
  assert.deepEqual(restored.modelSelection, savedSelection);
});

test("private Codex admits two sequential Responses continuations on one verified native run", { timeout: 35_000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), "private-codex-lane-"));
  mkdirSync(join(base, "userdata"));
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  t.after(() => {
    state.close();
    registry.close();
    rmSync(base, { recursive: true, force: true });
  });
  const lane = { base, cwd: join(base, "project"), project: "t3shepherd",
    role: "vp-codex", threadId: "codex-thread", environmentId: "private-codex" };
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
      ('codex-thread', 't3shepherd', 'codex', 'provider-thread', NULL, NULL);
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('owned-run', 'codex-thread', 1, 'running', 'codex', 'provider-thread', NULL);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('provider-thread', 'codex-thread', 'codex', 'codex');
  `);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, lane.cwd);
  registry.exec(`
    CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT);
    INSERT INTO bindings VALUES ('private-codex', 't3shepherd', 'vp-codex', 'codex-thread', NULL);
  `);

  const calls = [];
  const firstComplete = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, bearer: req.headers.authorization, scope: req.headers["x-gomodel-user-path"],
      input: JSON.parse(Buffer.concat(chunks)).input });
    res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    if (calls.length === 1) await firstComplete.promise;
    res.end("data: completed\n\n");
  }).listen(0, "127.0.0.1");
  t.after(() => {
    firstComplete.resolve();
    return new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  await once(server, "listening");

  const selection = { instanceId: "codex", model: "gpt-6.2-sol" };
  const now = Date.now();
  const relay = { origin: "http://127.0.0.1:" + server.address().port, token: "synthetic-native-codex-relay",
    epoch: "fresh-slot", notBefore: new Date(now - 5000), deadline: new Date(now + 60000), maxRequests: 2 };
  const goodApply = { epoch: relay.epoch, origin: relay.origin, scope: "/projects/t3shepherd/roles/vp-codex",
    model: selection.model, ready: true, appliedAt: new Date(now - 1000) };
  const mcpArgs = ["mcp_servers.sheep-recall={enabled=false}", "mcp_servers.t3shepard-team={enabled=false}"];
  let applied = goodApply, runId = "owned-run";
  let child;
  let verifies = 0, statusReads = 0;
  const binding = await bindPrivateCodex({
    lane, directSelection: selection, directProfile: 'model_provider = "openai"\n',
    directSettings: JSON.stringify({ providerInstances: { codex: { enabled: true, driver: "codex",
      config: { setupMode: "existing", homePath: join(base, "codex-direct"), binaryPath: "/pinned/codex",
        launchArgs: "-c thread_unload=true" } } } }),
    mcpArgs,
    relay, confirmApply: () => { statusReads++; return applied; },
    observeRun: () => ({ id: runId, threadId: lane.threadId, status: "running", modelSelection: selection }),
    // Rejection cases are deterministic (stale/wrong/missing state) and must not
    // consume the full 3.5s default per attempt; keep the budget tight so the 35s
    // test timeout is not eaten by expected 503 polling on slow CI hosts (#377).
    admissionTimeoutMs: 200,
    verifyAppServer({ run, home, mcpArgs: approvedMcp }) {
      verifies++;
      assert.equal(run.id, "owned-run");
      assert.deepEqual(approvedMcp, mcpArgs);
      return child.home === home && child.argv[0] === "/pinned/codex" && child.argv[1] === "app-server" &&
        approvedMcp.every(arg => child.argv.some((value, i) => value === arg && child.argv[i - 1] === "-c"));
    },
  });
  t.after(binding.close);
  const config = JSON.parse(binding.stagedSettings).providerInstances.codex.config;
  // This fixture models T3's app-server prefix and the restricted argument
  // forms used here: bare flags/values and single-quoted MCP definitions.
  const configuredArgv = [...config.launchArgs.matchAll(/'([^']*)'|([^\s']+)/gu)]
    .map(([, quoted, bare]) => quoted ?? bare);
  const effective = { home: config.homePath,
    argv: [config.binaryPath, "app-server", "-c", "thread_unload_delay_secs=0", ...configuredArgv] };
  assert.equal(effective.home, join(base, "codex-routed"));
  assert.deepEqual(effective.argv, ["/pinned/codex", "app-server", "-c", "thread_unload_delay_secs=0",
    "-c", "thread_unload=true", "-c", mcpArgs[0], "-c", mcpArgs[1]]);
  child = effective;
  const url = /base_url = "([^"]+)"/u.exec(binding.routedProfile)[1];
  const send = input => fetch(url + "/responses", { method: "POST", headers: {
    authorization: "Bearer " + binding.appEnv.T3SHEPHERD_CODEX_PRIVATE_INGRESS,
    "content-type": "application/json", "x-gomodel-user-path": "/projects/spoof/roles/other",
  }, body: JSON.stringify({ model: selection.model, input, stream: true }) });

  const first = await send("first");
  assert.equal(first.status, 200);
  assert.equal((await send("concurrent")).status, 503);
  assert.equal(calls.length, 1);
  firstComplete.resolve();
  assert.equal(await first.text(), "data: completed\n\n");

  const rejectionStarted = Date.now();
  applied = { ...goodApply, appliedAt: new Date(now - 10000) };
  assert.equal((await send("stale apply")).status, 503);
  applied = goodApply;
  runId = "unprojected-run";
  assert.equal((await send("wrong run")).status, 503);
  runId = "owned-run";
  child = { ...effective, home: join(base, "codex-direct") };
  assert.equal((await send("wrong home")).status, 503);
  child = { ...effective, argv: effective.argv.slice(0, -2) };
  assert.equal((await send("missing MCP option")).status, 503);
  assert.equal(calls.length, 1);
  const rejectionMs = Date.now() - rejectionStarted;
  // #377: each deterministic rejection used to burn the full 3.5s default
  // (4 x 3.5s = 14s), leaving too little headroom in the 35s test budget on
  // slow CI hosts. The admission timeout is configurable for these known-bad
  // cases; the 503 + no-upstream-call assertions above are unchanged.
  assert.ok(rejectionMs < 5000,
    `expected 4 deterministic admission rejections to stay well within test budget, took ${rejectionMs}ms`);

  child = effective;
  const before = { verifies, statusReads };
  const second = await send("second");
  assert.equal(second.status, 200);
  assert.equal(await second.text(), "data: completed\n\n");
  assert.ok(verifies > before.verifies && statusReads > before.statusReads);
  assert.equal((await send("over budget")).status, 503);
  assert.deepEqual(calls, ["first", "second"].map(input => ({ path: "/v1/responses", bearer: "Bearer " + relay.token,
    scope: goodApply.scope, input })));
});
