import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { pilotPiRequestBearer, publishPilotPiJson } from "../lib/gomodel-pi-lane-protocol.mjs";
import { createPilotPiLaneBinding } from "../scripts/gomodel-pi-lane-binding.mjs";
import { piLaneFixture } from "./fixtures/gomodel-pi-lane.mjs";

test("the Pilot Pi lane rechecks native attribution, fences old turn bearers, and restores direct launch", async t => {
  const { config: projection } = piLaneFixture(t);
  const state = new DatabaseSync(projection.stateDbPath);
  t.after(() => state.close());
  const calls = [];
  const server = createServer(async (req, res) => {
    calls.push({ model: JSON.parse(await text(req)).model, auth: req.headers.authorization,
      path: req.headers["x-gomodel-user-path"] });
    res.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const lane = {
    projectId: "Example", role: "Writer", threadId: "writer-thread",
    cwd: projection.cwd, environmentId: projection.environmentId,
  };
  const snapshot = { providerInstances: {
    "pilot-pi": { driver: "pi", config: { binaryPath: "/stock/pi" } },
    antigravity: { driver: "antigravity", enabled: true },
  } };
  const original = structuredClone(snapshot);
  const directModelSelection = { instanceId: "pilot-pi", model: "direct/saved" };
  const stagedAgentDir = join(projection.cwd, "stage");
  await mkdir(stagedAgentDir);
  let ownsChild = true;
  const binding = createPilotPiLaneBinding({
    lane, projection, snapshot, stagedAgentDir, directModelSelection,
    directEnv: { PI_CODING_AGENT_DIR: "/direct/pi" },
    gateway: { origin: "http://127.0.0.1:" + server.address().port, token: "fixture-gateway",
      allowedModels: ["shepherd/worker"] },
    verifyChild: request => ownsChild && request.pid === 1234,
  });
  t.after(binding.close);
  const launch = binding.prepareLaunch(snapshot);
  assert.equal(launch.childEnv.PI_CODING_AGENT_DIR, stagedAgentDir);
  assert.deepEqual(launch.modelSelection, { instanceId: "pilot-pi", model: "gomodel/shepherd/worker" });
  assert.deepEqual(snapshot, original);
  const secret = launch.childEnv.T3SHEPHERD_PI_SHIM_TOKEN;
  async function prepareReadiness(request) {
    await publishPilotPiJson(join(stagedAgentDir, "waiting.json"), request);
    return binding.publishReadiness();
  }
  const first = { threadId: lane.threadId, environmentId: lane.environmentId, requestId: "first",
    runId: "run-writer-thread", pid: 1234, cli: "/stock/pi" };
  await assert.rejects(prepareReadiness({ ...first, threadId: "other-pi-thread" }), /refused/);
  await assert.rejects(prepareReadiness({ ...first, environmentId: "stale" }), /refused/);
  await assert.rejects(prepareReadiness({ ...first, pid: 4321 }), /refused/);
  const reply = await prepareReadiness(first);
  assert.deepEqual(JSON.parse(await readFile(join(stagedAgentDir, "ready.json"), "utf8")), reply);
  const send = async (url, bearer, model = "shepherd/worker") => {
    const response = await fetch(url + "/chat/completions", { method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + bearer },
      body: JSON.stringify({ model, stream: true }) });
    await response.text();
    return response.status;
  };
  const firstBearer = pilotPiRequestBearer(secret, first);
  assert.equal(await send(reply.baseUrl, secret), 401);
  assert.equal(await send(reply.baseUrl, firstBearer, "shepherd/decision"), 403);
  ownsChild = false;
  assert.equal(await send(reply.baseUrl, firstBearer), 403);
  ownsChild = true;
  assert.equal(await send(reply.baseUrl, firstBearer), 200);
  assert.equal(await send(reply.baseUrl, firstBearer), 403);
  await binding.finishTurn();
  await assert.rejects(prepareReadiness(first), /refused/);

  state.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-writer-thread'");
  state.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('run-next', 'writer-thread', 2, 'running', 'pilot-pi', 'provider-writer-thread', NULL)");
  const next = { ...first, requestId: "next", runId: "run-next" };
  const nextReply = await prepareReadiness(next);
  assert.equal(await send(nextReply.baseUrl, firstBearer), 401);
  state.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-next'");
  assert.equal(await send(nextReply.baseUrl, pilotPiRequestBearer(secret, next)), 403);
  assert.deepEqual(calls, [{ model: "shepherd/worker", auth: "Bearer fixture-gateway", path: "/projects/example/roles/writer" }]);
  const restored = await binding.bypass(snapshot, { ...launch.childEnv, T3SHEPHERD_BYPASS_GOMODEL: "1" });
  assert.deepEqual(restored.settings, original);
  assert.deepEqual(restored.modelSelection, directModelSelection);
  assert.equal(restored.env.PI_CODING_AGENT_DIR, "/direct/pi");
  assert.equal("T3SHEPHERD_PI_SHIM_TOKEN" in restored.env, false);
  assert.throws(() => binding.prepareLaunch(snapshot), /refused/);
});

test("finishing the turn cancels pending readiness before it can publish", async t => {
  const { config: projection } = piLaneFixture(t);
  const profile = join(projection.cwd, "stage");
  await mkdir(profile, { mode: 0o700 });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const request = {
    threadId: "writer-thread", environmentId: "fixture-env", runId: "run-writer-thread",
    requestId: "cleanup-test", cli: "/stock/pi", pid: 1234,
  };
  const binding = createPilotPiLaneBinding({
    lane: { ...request, cwd: projection.cwd, projectId: "Example", role: "Writer" },
    projection,
    snapshot: { providerInstances: { "pilot-pi": { driver: "pi", config: { binaryPath: "/stock/pi" } } } },
    stagedAgentDir: profile, directModelSelection: { instanceId: "pilot-pi", model: "direct/saved" },
    directEnv: {}, gateway: { origin: "http://127.0.0.1:1", token: "synthetic", allowedModels: ["shepherd/worker"] },
    async verifyChild() { entered.resolve(); return release.promise; },
  });
  t.after(binding.close);
  await publishPilotPiJson(join(profile, "waiting.json"), request);
  const publishing = assert.rejects(binding.publishReadiness(), /refused/);
  await entered.promise;
  const finishing = binding.finishTurn();
  release.resolve(true);
  await finishing;
  await publishing;
  await assert.rejects(readFile(join(profile, "ready.json")), { code: "ENOENT" });
  const next = { ...request, requestId: "next" };
  await publishPilotPiJson(join(profile, "waiting.json"), next);
  assert.equal((await binding.publishReadiness()).requestId, next.requestId);
  await binding.finishTurn();
});
