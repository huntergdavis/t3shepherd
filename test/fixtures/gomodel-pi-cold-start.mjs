import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startGoModelAttributionShim } from "../../lib/gomodel-attribution-shim.mjs";
import { createT3AttributionResolver } from "../../lib/t3-attribution-resolver.mjs";
import { planPilotPiLaunch } from "../../scripts/gomodel-provider-config.mjs";
import { readFixtureJson } from "../../scripts/gomodel-qualification-runtime.mjs";
import { models, publish, readinessError, receiptUrl, routePath, runningPiRun,
  shimTokenEnv } from "./gomodel-pi-cold-start-extension.mjs";
import { startFixtureT3, until } from "./t3-pi-fixture-server.mjs";
import { chatPath, labels, mappedModel, providerKey, readUsage,
  scope, startNativeGateway, wireUsage } from "./gomodel-pi-replay-gateway.mjs";

const projectId = "example";
const threadId = "writer-thread";
const instanceId = "pilot-pi";
const lane = { project: projectId, role: "writer", ambiguous: false };
const routedSelection = { instanceId, model: "gomodel/" + models[0] };
const directSelection = { instanceId, model: "fixture-direct/saved-direct" };
const shimToken = "fixture-pi-ingress";
const directToken = "fixture-direct-bearer";
const routedMarker = "fixture routed Pi answer";
const directMarker = "fixture direct Pi answer";
const admissionError = /requires one Pilot Pi lane/;
const launchArgs = '--offline --no-tools --no-context-files --no-skills --thinking "off"';
const expectedPiFlags = ["--offline", "--no-tools", "--no-context-files", "--no-skills", "--thinking", "off"];
export function piFixtureBaseline(piBinary) {
  return {
    projectSettingsOverrides: { [projectId]: { defaultModelSelection: directSelection } },
    providerInstances: { [instanceId]: {
      driver: "pi", displayName: "Pilot Pi", enabled: true, usageAccess: "denied",
      config: { binaryPath: piBinary, launchArgs },
    } },
  };
}

const readJson = async file => JSON.parse(await readFile(file, "utf8"));

if (process.env.NODE_TEST_CONTEXT) test("readiness requires the same request, thread, run, environment and scoped URL", () => {
  const request = { requestId: "nonce", threadId, runId: "current-run", environmentId: "current-environment" };
  const baseUrl = "http://127.0.0.1:12345" + routePath;
  const receipt = { ...request, baseUrl };
  assert.equal(receiptUrl(receipt, request), baseUrl);
  for (const field of Object.keys(request)) {
    assert.equal(receiptUrl({ ...receipt, [field]: "old-value" }, request), undefined, field);
  }
  for (const url of ["http://127.0.0.1:12345/v1", "http://127.0.0.2:12345" + routePath, baseUrl + "?extra=1"]) {
    assert.throws(() => receiptUrl({ ...receipt, baseUrl: url }, request), /scoped loopback/);
  }
});

async function startUpstream(cleanup, { completionId, readDelta }) {
  const calls = [];
  const stream = {};
  const errors = [];
  const server = createServer((req, res) => {
    const call = { method: req.method, path: req.url };
    calls.push(call);
    void (async () => {
      const body = await readFixtureJson(req);
      const direct = req.url === "/direct" + chatPath;
      Object.assign(call, {
        model: body.model, stream: body.stream,
        bearer: req.headers.authorization === "Bearer " + (direct ? directToken : providerKey),
        userPath: req.headers["x-gomodel-user-path"], labels: req.headers["x-gomodel-labels"],
      });
      if (req.method !== "POST" || !call.bearer || !call.stream || call.userPath || call.labels ||
          (direct ? call.model !== "saved-direct" : req.url !== chatPath || call.model !== mappedModel)) {
        res.writeHead(400).end();
        return;
      }
      const id = direct ? "chatcmpl-direct-" + randomUUID() : completionId;
      const chunk = (delta, finish, usage) => "data: " + JSON.stringify({
        id,
        created: 1, object: "chat.completion.chunk", model: body.model,
        choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage && { usage }),
      }) + "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!direct) stream.firstFrame = Date.now();
      res.write(chunk({ role: "assistant", content: direct ? directMarker : routedMarker }, null));
      if (!direct) {
        const delta = await until(readDelta, "Pi text delta before fixture sends final SSE", 12_000);
        assert.equal(delta.completionId, completionId);
        stream.piDelta = delta.observedAt;
        stream.finalFrames = Date.now();
      }
      res.end(chunk({}, "stop") + chunk({}, null, wireUsage) + "data: [DONE]\n\n");
    })().catch(error => { errors.push(error); res.destroy(); });
  }).listen(0, "127.0.0.1");
  let stopping;
  const stop = () => stopping ??= new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
  cleanup.push(stop);
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port, calls, stop, stream, errors };
}

function checkLaunch(launch, piBinary, profile, { routed, bypass }) {
  assert.equal(launch.threadId, threadId);
  assert.equal(launch.cli, piBinary);
  assert.deepEqual(launch.argv, ["--mode", "rpc", ...expectedPiFlags]);
  assert.equal(launch.profile, profile);
  assert.equal(launch.launchOnlyIngressPresent, routed);
  assert.equal(launch.gatewayKeysAbsent, true);
  assert.equal(launch.bypass, bypass);
}

function requirePiExit(pid) {
  assert.ok(Number.isInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "Pi exited with its disposable T3");
}

async function requireClosed(origin) {
  const port = Number(new URL(origin).port);
  const socket = connect({ host: "127.0.0.1", port, timeout: 1000 });
  try {
    const result = await Promise.race([
      once(socket, "connect").then(() => "connected", error => error.code),
      once(socket, "timeout").then(() => "timeout", error => error.code),
    ]);
    assert.equal(result, "ECONNREFUSED", "the owned listener closed");
  } finally {
    socket.destroy();
  }
}

async function launchThread(t3, cwd, selection) {
  await t3.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId,
    title: "Offline Pi fixture", workspaceRoot: cwd, defaultModelSelection: directSelection });
  await t3.rpc("orchestration.launchThread", { commandId: randomUUID(), projectId, threadId,
    title: "Offline Pi fixture", generateTitle: false, modelSelection: selection,
    runtimeMode: "approval-required", interactionMode: "default", workspaceStrategy: { type: "root" } });
  await dispatch(t3, "thread.model-selection.set", { modelSelection: selection });
}

function dispatch(t3, type, values) {
  return t3.rpc("orchestration.dispatchCommand", { type, commandId: randomUUID(), threadId, ...values });
}

function sendTurn(t3) {
  return dispatch(t3, "message.dispatch", {
    messageId: randomUUID(), text: "Return the synthetic fixture response.", attachments: [],
    createdBy: "user", creationSource: "server", freshContext: true, dispatchMode: { type: "start_immediately" },
  }).then(() => undefined, error => error);
}

async function finish(t3, sent, ordinal, status, marker, selection) {
  const error = await sent;
  if (error) throw error;
  return until(async () => {
    const snapshot = await t3.rpc("orchestration.getThreadProjection", { threadId });
    const run = snapshot.runs.find(row => row.ordinal === ordinal && row.completedAt);
    if (!run) return;
    assert.equal(run.status, status, "native turn status");
    assert.ok(snapshot.turnItems.some(item => item.runId === run.id && JSON.stringify(item).includes(marker)),
      "native projection contains the expected response or refusal");
    if (selection) assert.ok(snapshot.providerSessions.some(session => session.model === selection.model));
    return run.id;
  }, "native terminal turn");
}

export async function runPiReplay(t, stage) {
  const { PI_FIXTURE_PACKAGE: piPackage, PI_FIXTURE_T3: bin, PI_FIXTURE_GATEWAY: gatewayBin, TMPDIR } = process.env;
  assert.ok([piPackage, bin, gatewayBin, TMPDIR].every(value => value && isAbsolute(value)), "Use the offline replay procedure");
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"], "Run in the private loopback namespace");
  const gatewayPort = Number(process.env.PI_FIXTURE_GATEWAY_PORT);
  assert.ok(Number.isInteger(gatewayPort) && gatewayPort >= 1024 && gatewayPort <= 65535, "Expected the measured gateway port");
  const pkg = await readJson(join(piPackage, "package.json"));
  const ai = await readJson(join(piPackage, "../pi-ai/package.json"));
  assert.deepEqual([pkg.name, pkg.version, ai.version], ["@earendil-works/pi-coding-agent", "1.4.0", "1.4.0"]);
  const home = stage ? dirname(stage.plan.lane.cwd) : await mkdtemp(join(TMPDIR, "pi-cold-"));
  const cleanup = [() => rm(home, { recursive: true, force: true })];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Cold-start fixture cleanup failed");
  });

  const cwd = join(home, "project");
  const stagedDir = join(home, "staged-pi");
  const directDir = join(home, "direct-pi");
  const deltaFile = join(stagedDir, "first-delta.json");
  const completionFile = join(stagedDir, "completion.json");
  const directTurnFile = join(directDir, "direct-turn.json");
  const observePi = fileURLToPath(new URL("./gomodel-pi-replay-observer.mjs", import.meta.url));
  const piBinary = join(piPackage, pkg.bin.pi);
  const env = {
    PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: join(home, "run"),
    LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    T3CODE_DISABLE_TELEMETRY: "1", PI_FIXTURE_PACKAGE: piPackage, PI_CODING_AGENT_DIR: directDir,
  };
  for (const dir of [cwd, stagedDir, directDir, env.XDG_RUNTIME_DIR]) await mkdir(dir, { recursive: true });
  const completionId = "chatcmpl-" + randomUUID();
  const upstream = await startUpstream(cleanup, {
    completionId,
    readDelta: () => readJson(deltaFile).catch(error => { if (error.code !== "ENOENT") throw error; }),
  });
  const { origin, calls } = upstream;
  await stage?.mark("private gateway");
  const gateway = await startNativeGateway(cleanup, { binary: gatewayBin, home, port: gatewayPort, egress: origin, ingressKey: shimToken });
  assert.deepEqual(calls, [], "gateway scope controls did not reach the provider");
  const gatewayColdStart = Date.now();
  env.PI_FIXTURE_PENDING_BASE = origin + "/pending/v1";
  const defaults = { defaultProvider: "fixture-direct", defaultModel: "profile-default", extensions: [observePi] };
  await publish(join(directDir, "settings.json"), defaults);
  await publish(join(directDir, "models.json"), { providers: { "fixture-direct": {
    baseUrl: origin + "/direct/v1", apiKey: directToken, api: "openai-completions",
    models: [{ id: "profile-default" }, { id: "saved-direct" }],
  } } });
  await publish(join(stagedDir, "settings.json"), {
    extensions: [
      fileURLToPath(new URL("./gomodel-pi-cold-start-extension.mjs", import.meta.url)),
      observePi,
    ],
  });
  const baseline = piFixtureBaseline(piBinary);
  if (stage) assert.deepEqual(await readJson(stage.plan.baseline), baseline);
  const plan = planPilotPiLaunch(baseline, { stagedAgentDir: stagedDir, shimToken, directEnv: env,
    directModelSelection: directSelection });
  const staged = plan.apply(baseline);
  const base = join(home, "routed-t3");
  const stateDbPath = join(base, "userdata/statev2.sqlite");
  const registryDbPath = join(home, "registry.sqlite");
  async function start(baseDir, settings, launchEnv) {
    const file = join(baseDir, "userdata/settings.json");
    await mkdir(dirname(file), { recursive: true });
    await publish(file, settings);
    const t3 = await startFixtureT3({ bin, base: baseDir, cwd, env: launchEnv });
    cleanup.push(t3.stop);
    return t3;
  }
  await stage?.mark("routed T3 startup");
  const t3 = await start(base, staged, env);
  const { environmentId } = t3;
  if (stage) assert.equal(environmentId, stage.plan.lane.environment);
  const registry = new DatabaseSync(registryDbPath);
  cleanup.push(() => registry.close());
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  registry.prepare("INSERT INTO bindings VALUES (?, ?, 'Writer', ?, NULL)").run(environmentId, projectId, threadId);
  await publish(join(stagedDir, "scope.json"), { environmentId, stateDbPath });
  await launchThread(t3, cwd, routedSelection);
  const pi = { cwd, stateDbPath, registryDbPath, environmentId, enabledModels: models,
    shimToken, gatewayToken: gateway.key };
  const bind = admission => startGoModelAttributionShim({ gomodelUrl: gateway.origin, pi: { ...pi, admit: admission } });
  const resolve = createT3AttributionResolver({ ...pi, ttlMs: 0 });
  const hints = { provider: "pi", providerInstanceId: instanceId, projectId };
  const exactLane = ({ runId, threadId, environmentId }) => resolve({ ...hints, runId, threadId, environmentId });
  const cwdLane = () => resolve({ ...hints, cwd, environmentId });
  const waitingFile = join(stagedDir, "waiting.json");
  const readyFile = join(stagedDir, "ready.json");
  const waiting = previous => until(async () => {
    const request = await readJson(waitingFile).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    return request?.requestId !== previous?.requestId && request;
  }, "Pi waiting for the current turn");

  await stage?.mark("explicit discovery");
  await assert.rejects(bind, admissionError);
  await until(async () => {
    const { providers } = await t3.rpc("server.getConfig", {});
    const pilot = providers.find(provider => provider.instanceId === instanceId);
    return pilot?.installed && models.every(model => pilot.models.some(item => (item.id ?? item.slug) === "gomodel/" + model));
  }, "stock Pilot Pi catalog");
  await assert.rejects(readJson(waitingFile), { code: "ENOENT" });
  assert.deepEqual(calls, []);
  t.diagnostic("Registered idle admission refused. Pi discovered both models before bind with zero provider calls.");

  await stage?.mark("routed readiness");
  const routed = sendTurn(t3);
  const request = await waiting();
  assert.ok(request.requestId);
  assert.equal(request.environmentId, environmentId);
  assert.equal(request.threadId, threadId);
  assert.equal(request.runId, runningPiRun(stateDbPath, threadId));
  assert.deepEqual(exactLane(request), lane);
  assert.deepEqual(cwdLane(), lane);
  assert.deepEqual(calls, []);
  let admittedAttempt;
  const shim = await bind(stage && (async (body, signal) => {
    const { model, stream, max_tokens: maxTokens, max_completion_tokens: maxCompletionTokens } = JSON.parse(body);
    const result = await stage.admit(body, async () => {
      const snapshot = await t3.rpc("orchestration.getThreadProjection", { threadId });
      const running = snapshot.runs.filter(row => row.status === "running" && !row.completedAt);
      assert.equal(running.length, 1);
      assert.equal(running[0].id, request.runId);
      assert.deepEqual(running[0].modelSelection, routedSelection);
      const attempts = snapshot.attempts.filter(row => row.runId === request.runId && !row.completedAt);
      assert.equal(attempts.length, 1);
      admittedAttempt = attempts[0].id;
      assert.equal(request.cli, piBinary);
      await publish(join(TMPDIR, "process-observed.json"), { piEntryPoint: request.cli, t3Pid: t3.pid,
        nodePid: request.pid, gatewayPid: gateway.pid, supervisorPid: process.pid });

      assert.deepEqual(exactLane(request), lane);
      assert.deepEqual(cwdLane(), lane);
      return { lane: {
        ...stage.plan.lane, cwd, project: projectId, role: lane.role, instance: instanceId,
        provider: "pi", model: models[0], thread: request.threadId, environment: environmentId,
      }, requestId: request.requestId, runId: request.runId, attemptId: admittedAttempt,
      ready: readyAtIngress(), baseUrl: receipt.baseUrl, processes: { t3: t3.pid, node: request.pid, pi: request.cli, gateway: gateway.pid } };
    }, signal);
    await publish(join(TMPDIR, "admission-observed.json"), { model, stream, maxTokens, maxCompletionTokens, result, admittedAttempt });
    return result;
  }));

  cleanup.push(shim.close);
  const stageDenials = [];
  if (stage) {
    const probe = body => JSON.stringify({ model: body, messages: [{ role: "user", content: "synthetic denial" }] });
    for (const [target, path, token, model] of [
      ["missing-bearer", shim.piBaseUrl + "/chat/completions", undefined, models[0]],
      ["wrong-model", shim.piBaseUrl + "/chat/completions", shimToken, "outside/model"],
      ["wrong-endpoint", shim.piBaseUrl + "/responses", shimToken, models[0]],
    ]) {
      const before = calls.length;
      const response = await fetch(path, { method: "POST", body: probe(model),
        headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) } });
      await response.arrayBuffer();
      stageDenials.push({ target, status: response.status, upstreamAdded: calls.length - before, rowsAdded: 0 });
    }
  }
  const inbound = [];
  const gatewayAttempts = [];
  const gatewayResponses = [];
  const shimResponses = [];
  let gatewayDoneFrames = 0;
  const shimPort = Number(new URL(shim.url).port);
  const gatewayHost = new URL(gateway.origin).host;
  const readyAtIngress = () => {
    try { return receiptUrl(JSON.parse(readFileSync(readyFile, "utf8")), request) === shim.piBaseUrl; }
    catch { return false; }
  };
  const onRequest = ({ request: incoming }) => {
    if (incoming.socket.localPort === shimPort) inbound.push({
      method: incoming.method, path: incoming.url,
      bearer: incoming.headers.authorization === "Bearer " + shimToken, role: exactLane(request).role,
      ready: readyAtIngress(),
    });
  };
  const onGatewayRequest = ({ request: outgoing }) => {
    if (outgoing.getHeader("host") !== gatewayHost) return;
    gatewayAttempts.push({
      method: outgoing.method, path: outgoing.path,
      bearer: outgoing.getHeader("authorization") === "Bearer " + gateway.key,
      alternateBearerAbsent: outgoing.getHeader("x-api-key") === undefined,
      userPath: outgoing.getHeader("x-gomodel-user-path"), labels: outgoing.getHeader("x-gomodel-labels"),
    });
  };
  const onGatewayResponse = ({ request: outgoing, response }) => {
    if (outgoing.getHeader("host") !== gatewayHost) return;
    // Observe the fixture's actual gateway SSE bytes without relying on read boundaries.
    const chunks = [];
    response.on("data", chunk => chunks.push(chunk));
    response.once("end", () => {
      gatewayDoneFrames += Buffer.concat(chunks).toString("utf8").split(/\r?\n/)
        .filter(line => /^data:\s*\[DONE\]\s*$/.test(line)).length;
      gatewayResponses.push({
        status: response.statusCode, type: response.headers["content-type"], complete: response.complete,
      });
    });
  };
  const onShimResponse = ({ request: incoming, response }) => {
    if (incoming.socket.localPort === shimPort) shimResponses.push({
      status: response.statusCode, finished: response.writableFinished,
    });
  };
  subscribe("http.server.request.start", onRequest);
  subscribe("http.client.request.start", onGatewayRequest);
  subscribe("http.client.response.finish", onGatewayResponse);
  subscribe("http.server.response.finish", onShimResponse);
  cleanup.push(() => {
    unsubscribe("http.server.request.start", onRequest);
    unsubscribe("http.client.request.start", onGatewayRequest);
    unsubscribe("http.client.response.finish", onGatewayResponse);
    unsubscribe("http.server.response.finish", onShimResponse);
  });
  assert.deepEqual(exactLane(request), lane);
  assert.deepEqual(cwdLane(), lane);
  const receipt = { ...request, baseUrl: shim.piBaseUrl };
  const gatewayReleased = Date.now();
  await publish(readyFile, receipt);
  await stage?.mark("routed completion");
  const routedRun = await finish(t3, routed, 1, "completed", routedMarker, routedSelection)
    .catch(error => { throw new AggregateError([...upstream.errors, error], "routed native turn"); });
  assert.equal(routedRun, request.runId);
  assert.deepEqual(inbound, [{ method: "POST", path: routePath + "/chat/completions", bearer: true,
    role: "writer", ready: true }]);
  assert.deepEqual(gatewayAttempts, [{ method: "POST", path: chatPath, bearer: true, alternateBearerAbsent: true,
    userPath: scope, labels: labels.join(",") }]);
  assert.deepEqual(shimResponses, [{ status: 200, finished: true }]);
  assert.deepEqual(gatewayResponses, [{ status: 200, type: "text/event-stream", complete: true }]);
  assert.deepEqual(calls, [{ method: "POST", path: chatPath, model: mappedModel, stream: true, bearer: true,
    userPath: undefined, labels: undefined }]);
  const delta = await readJson(deltaFile);
  const completion = await readJson(completionFile);
  assert.deepEqual(delta.request, request);
  assert.equal(delta.baseUrl, receipt.baseUrl);
  checkLaunch(delta.launch, piBinary, stagedDir, { routed: true, bypass: false });
  assert.deepEqual(completion.request, request);
  assert.equal(completion.completionId, delta.completionId);
  assert.equal(completion.completionId, completionId);
  assert.equal(completion.model, models[0]);
  assert.equal(completion.stopReason, "stop");
  assert.deepEqual(completion.tokens, Object.values(wireUsage));
  assert.ok(upstream.stream.firstFrame <= upstream.stream.piDelta && upstream.stream.piDelta <= upstream.stream.finalFrames &&
    upstream.stream.finalFrames <= completion.observedAt, "Pi observed a text delta before GoModel sent completion");
  stage?.closeAdmission();
  const gatewayRoutedDone = Date.now();
  await assert.rejects(bind, admissionError);
  t.diagnostic("The first eligible native run completed via one scoped POST. Pi observed text while the synthetic provider held the final SSE.");

  registry.prepare("UPDATE bindings SET environment_id = ?").run("wrong-fixture-environment");
  await stage?.mark("wrong-environment control");
  const refused = sendTurn(t3);
  const second = await waiting(request);
  assert.equal(second.threadId, threadId);
  assert.equal(second.environmentId, environmentId);
  assert.equal(second.runId, runningPiRun(stateDbPath, threadId));
  assert.notEqual(second.runId, request.runId);
  assert.notDeepEqual(exactLane(second), lane);
  assert.equal(cwdLane().role, "unassigned");
  await assert.rejects(bind, admissionError);
  assert.deepEqual(await readJson(readyFile), receipt);
  assert.equal(await finish(t3, refused, 2, "failed", readinessError), second.runId);
  assert.deepEqual(await readJson(readyFile), receipt);
  assert.equal(inbound.length, 1);
  assert.equal(gatewayAttempts.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(await readJson(completionFile), completion);
  stageDenials.push({ target: "wrong-lane", status: "readiness-refused", upstreamAdded: 0, rowsAdded: 0 });
  t.diagnostic("The wrong-environment run ignored the stale receipt and made zero requests, with the old shim still listening.");
  await t3.stop();
  requirePiExit(delta.launch.pid);

  const bypassEnv = { ...env, T3SHEPHERD_BYPASS_GOMODEL: "1" };
  const bypass = plan.prepareBypass(staged, { ...bypassEnv, PI_CODING_AGENT_DIR: stagedDir, [shimTokenEnv]: shimToken });
  assert.deepEqual(bypass, { settings: baseline, env: bypassEnv, modelSelection: directSelection });
  const restored = plan.restore(staged);
  assert.deepEqual(restored, baseline);
  assert.equal(plan.restore(restored), restored);
  const directPhases = [];
  for (const [phase, settings, launchEnv, selection] of [
    ["bypass", bypass.settings, bypass.env, bypass.modelSelection],
    ["restore", restored, env, directSelection],
  ]) {
    const startTime = Date.now();
    const before = { shim: inbound.length, gateway: gatewayAttempts.length, upstream: calls.length };
    const directBase = join(home, phase + "-t3");
    await stage?.mark(phase + " T3 startup");
    const direct = await start(directBase, settings, launchEnv);
    assert.notEqual(direct.environmentId, environmentId);
    await rm(directTurnFile, { force: true });
    await publish(join(directDir, "scope.json"), {
      environmentId: direct.environmentId, stateDbPath: join(directBase, "userdata/statev2.sqlite"),
    });
    await launchThread(direct, cwd, selection);
    await until(async () => {
      const { providers } = await direct.rpc("server.getConfig", {});
      const pilot = providers.find(provider => provider.instanceId === instanceId);
      const ids = pilot?.models.map(item => item.id ?? item.slug) ?? [];
      return pilot?.installed && ids.includes(directSelection.model) &&
        ids.includes("fixture-direct/profile-default") && !ids.some(id => id.startsWith("gomodel/"));
    }, "stock Pi direct inventory after " + phase);
    await stage?.mark(phase + " direct turn");
    const runId = await finish(direct, sendTurn(direct), 1, "completed", directMarker, directSelection)
      .catch(error => { throw new AggregateError([...upstream.errors, error], "direct native " + phase); });
    assert.equal(calls.length, before.upstream + 1);
    assert.deepEqual(calls[before.upstream], { method: "POST", path: "/direct" + chatPath, model: "saved-direct", stream: true,
      bearer: true, userPath: undefined, labels: undefined });
    const directTurn = await readJson(directTurnFile);
    assert.equal(directTurn.environmentId, direct.environmentId);
    assert.equal(directTurn.runId, runId);
    assert.equal(directTurn.model, "saved-direct");
    checkLaunch(directTurn.launch, piBinary, directDir, { routed: false, bypass: phase === "bypass" });
    await stage?.mark(phase + " stopped readback");
    await direct.stop();
    requirePiExit(directTurn.launch.pid);
    const stoppedSettings = stage && await readJson(join(directBase, "userdata/settings.json"));
    const shimDelta = inbound.length - before.shim;
    const gatewayDelta = gatewayAttempts.length - before.gateway;
    assert.deepEqual([shimDelta, gatewayDelta], [0, 0]);
    directPhases.push({ phase, environmentId: direct.environmentId, runId, selection,
      profile: "saved inherited direct profile", launchFlags: expectedPiFlags,
      launchOnlyIngressPresent: false, ...(stage && { stoppedSettings }),
      shimDelta, gatewayDelta, startTime, endTime: Date.now() });
  }
  assert.notEqual(directPhases[0].environmentId, directPhases[1].environmentId);
  assert.deepEqual(await readJson(waitingFile), second);
  assert.deepEqual(await readJson(join(directDir, "settings.json")), defaults);
  t.diagnostic("Fresh bypass and restore each completed with the saved direct model, inherited profile and flags, and zero shim and gateway requests.");

  const gatewayMeasuredEnd = Date.now();
  await shim.close();
  const gatewayExit = await gateway.stop();
  await stage?.mark("native accounting");
  const usage = readUsage(gateway.db, completion);
  await upstream.stop();
  for (const listener of [shim.url, gateway.origin, origin]) await requireClosed(listener);
  assert.deepEqual(upstream.errors, []);
  t.diagnostic("One native SQLite row matched Pi's observed completion ID, mapped provider/model, lane stamps and 7/3/10 tokens.");
  const replay = {
    readiness: receipt, routedRun, selectedAlias: models[0], completion, usage, wireUsage,
    stream: { ...upstream.stream, shimResponse: shimResponses[0],
      gatewayResponse: gatewayResponses[0], gatewayDoneFrames },
    shim: inbound[0], gateway: gatewayAttempts[0], upstream: calls[0],
    gatewayScopeDenials: gateway.denials, staleRefusal: { request: second, additionalShim: 0, additionalGateway: 0 },
    directPhases, gatewayExit, closedOwnedListeners: 3, observedPiChildrenExited: 3,
    gatewayPort, gatewayColdStart, gatewayReleased, gatewayRoutedDone, gatewayMeasuredEnd,
  };
  if (stage) {
    return { replay, stageDenials, admittedAttempt };
  }
  await publish(join(TMPDIR, "qualification-receipt.json"), replay);
}

if (process.env.NODE_TEST_CONTEXT) test(
  "stock T3, Pi and GoModel join cold-start readiness, SSE accounting and direct recovery",
  // One parameter: node:test treats a two-parameter function as callback style.
  { timeout: 210_000 }, t => runPiReplay(t),
);
