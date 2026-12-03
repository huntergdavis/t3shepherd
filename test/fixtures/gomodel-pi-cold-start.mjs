import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startGoModelAttributionShim } from "../../lib/gomodel-attribution-shim.mjs";
import { createT3AttributionResolver } from "../../lib/t3-attribution-resolver.mjs";
import { planPilotPiLaunch } from "../../scripts/gomodel-provider-config.mjs";
import { models, publish, readinessError, receiptUrl, routePath, runningPiRun,
  shimTokenEnv } from "./gomodel-pi-cold-start-extension.mjs";
import { startFixtureT3, until } from "./t3-pi-fixture-server.mjs";

const projectId = "example";
const threadId = "writer-thread";
const instanceId = "pilot-pi";
const lane = { project: projectId, role: "writer", ambiguous: false };
const routedSelection = { instanceId, model: "gomodel/" + models[0] };
const directSelection = { instanceId, model: "fixture-direct/saved-direct" };
const chatPath = "/v1/chat/completions";
const shimToken = "fixture-pi-ingress";
const gatewayToken = "fixture-private-gateway";
const directToken = "fixture-direct-bearer";
const routedMarker = "fixture routed Pi answer";
const directMarker = "fixture direct Pi answer";
const admissionError = /requires one Pilot Pi lane/;
const readJson = async file => JSON.parse(await readFile(file, "utf8"));

test("readiness requires the same request, thread, run, environment and scoped URL", () => {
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

async function startUpstream(cleanup) {
  const calls = [];
  const server = createServer((req, res) => {
    const call = { method: req.method, path: req.url };
    calls.push(call);
    void (async () => {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      const direct = req.url === "/direct" + chatPath;
      Object.assign(call, {
        model: body.model, stream: body.stream,
        bearer: req.headers.authorization === "Bearer " + (direct ? directToken : gatewayToken),
        userPath: req.headers["x-gomodel-user-path"], labels: req.headers["x-gomodel-labels"],
      });
      if (req.method !== "POST" || (!direct && req.url !== chatPath) || !call.bearer) {
        res.writeHead(400).end();
        return;
      }
      const chunk = (delta, finish) => "data: " + JSON.stringify({
        id: "fixture", created: 1, object: "chat.completion.chunk", model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk({ role: "assistant", content: direct ? directMarker : routedMarker }, null));
      res.end(chunk({}, "stop") + "data: [DONE]\n\n");
    })().catch(() => res.destroy());
  }).listen(0, "127.0.0.1");
  cleanup.push(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port, calls };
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

test("stock T3 and Pi route the first eligible turn, refuse stale readiness, and bypass directly", {
  timeout: 210_000,
}, async t => {
  const { PI_FIXTURE_PACKAGE: piPackage, PI_FIXTURE_T3: bin, TMPDIR } = process.env;
  assert.ok([piPackage, bin, TMPDIR].every(value => value && isAbsolute(value)), "Use the offline replay procedure");
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"], "Run in the private loopback namespace");
  const pkg = await readJson(join(piPackage, "package.json"));
  const ai = await readJson(join(piPackage, "../pi-ai/package.json"));
  assert.deepEqual([pkg.name, pkg.version, ai.version], ["@earendil-works/pi-coding-agent", "1.4.0", "1.4.0"]);
  const home = await mkdtemp(join(TMPDIR, "pi-cold-"));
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
  const env = {
    PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: join(home, "run"),
    LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    T3CODE_DISABLE_TELEMETRY: "1", PI_FIXTURE_PACKAGE: piPackage, PI_CODING_AGENT_DIR: directDir,
  };
  for (const dir of [cwd, stagedDir, directDir, env.XDG_RUNTIME_DIR]) await mkdir(dir);
  const { origin, calls } = await startUpstream(cleanup);
  env.PI_FIXTURE_PENDING_BASE = origin + "/pending/v1";
  const defaults = { defaultProvider: "fixture-direct", defaultModel: "profile-default" };
  await publish(join(directDir, "settings.json"), defaults);
  await publish(join(directDir, "models.json"), { providers: { "fixture-direct": {
    baseUrl: origin + "/direct/v1", apiKey: directToken, api: "openai-completions",
    models: [{ id: "profile-default" }, { id: "saved-direct" }],
  } } });
  await publish(join(stagedDir, "settings.json"), {
    extensions: [fileURLToPath(new URL("./gomodel-pi-cold-start-extension.mjs", import.meta.url))],
  });
  const baseline = { providerInstances: { [instanceId]: {
    driver: "pi", displayName: "Pilot Pi", enabled: true, usageAccess: "denied",
    config: { enabled: true, binaryPath: join(piPackage, pkg.bin.pi),
      launchArgs: '--offline --no-tools --no-context-files --no-skills --thinking "off"' },
  } } };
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
  const t3 = await start(base, staged, env);
  const { environmentId } = t3;
  const registry = new DatabaseSync(registryDbPath);
  cleanup.push(() => registry.close());
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  registry.prepare("INSERT INTO bindings VALUES (?, ?, 'Writer', ?, NULL)").run(environmentId, projectId, threadId);
  await publish(join(stagedDir, "scope.json"), { environmentId, stateDbPath });
  await launchThread(t3, cwd, routedSelection);
  const pi = { cwd, stateDbPath, registryDbPath, environmentId, enabledModels: models, shimToken, gatewayToken };
  const bind = () => startGoModelAttributionShim({ gomodelUrl: origin, pi });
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

  await assert.rejects(bind, admissionError);
  await until(async () => {
    const { providers } = await t3.rpc("server.getConfig", {});
    const pilot = providers.find(provider => provider.instanceId === instanceId);
    return pilot?.installed && models.every(model => pilot.models.some(item => (item.id ?? item.slug) === "gomodel/" + model));
  }, "stock Pilot Pi catalog");
  await assert.rejects(readJson(waitingFile), { code: "ENOENT" });
  assert.deepEqual(calls, []);
  t.diagnostic("Registered idle admission refused. Pi discovered both models before bind with zero provider calls.");

  const routed = sendTurn(t3);
  const request = await waiting();
  assert.ok(request.requestId);
  assert.equal(request.environmentId, environmentId);
  assert.equal(request.threadId, threadId);
  assert.equal(request.runId, runningPiRun(stateDbPath, threadId));
  assert.deepEqual(exactLane(request), lane);
  assert.deepEqual(cwdLane(), lane);
  assert.deepEqual(calls, []);
  const shim = await bind();
  cleanup.push(shim.close);
  const inbound = [];
  const shimPort = Number(new URL(shim.url).port);
  const onRequest = ({ request: incoming }) => {
    if (incoming.socket.localPort === shimPort) inbound.push({
      method: incoming.method, path: incoming.url,
      bearer: incoming.headers.authorization === "Bearer " + shimToken, role: exactLane(request).role,
    });
  };
  subscribe("http.server.request.start", onRequest);
  cleanup.push(() => unsubscribe("http.server.request.start", onRequest));
  assert.deepEqual(exactLane(request), lane);
  assert.deepEqual(cwdLane(), lane);
  const receipt = { ...request, baseUrl: shim.piBaseUrl };
  await publish(readyFile, receipt);
  assert.equal(await finish(t3, routed, 1, "completed", routedMarker, routedSelection), request.runId);
  assert.deepEqual(inbound, [{ method: "POST", path: routePath + "/chat/completions", bearer: true, role: "writer" }]);
  assert.deepEqual(calls, [{ method: "POST", path: chatPath, model: models[0], stream: true, bearer: true,
    userPath: "/projects/example/roles/writer", labels: "project:example,role:writer,provider:pi" }]);
  await assert.rejects(bind, admissionError);
  t.diagnostic("The first run " + request.runId + " completed via the scoped shim with one stamped upstream POST.");

  registry.prepare("UPDATE bindings SET environment_id = ?").run("wrong-fixture-environment");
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
  assert.equal(calls.length, 1);
  t.diagnostic("The wrong-environment run ignored the stale receipt and made zero requests, with the old shim still listening.");
  await t3.stop();

  const bypassEnv = { ...env, T3SHEPHERD_BYPASS_GOMODEL: "1" };
  const bypass = plan.prepareBypass(staged, { ...bypassEnv, PI_CODING_AGENT_DIR: stagedDir, [shimTokenEnv]: shimToken });
  assert.deepEqual(bypass, { settings: baseline, env: bypassEnv, modelSelection: directSelection });
  const direct = await start(join(home, "direct-t3"), bypass.settings, bypass.env);
  await launchThread(direct, cwd, bypass.modelSelection);
  await finish(direct, sendTurn(direct), 1, "completed", directMarker, directSelection);
  assert.equal(inbound.length, 1);
  assert.deepEqual(calls.slice(1), [{ method: "POST", path: "/direct" + chatPath, model: "saved-direct", stream: true,
    bearer: true, userPath: undefined, labels: undefined }]);
  assert.deepEqual(await readJson(waitingFile), second);
  t.diagnostic("Fresh pre-spawn bypass used the saved inherited profile and model with zero added shim or gateway calls.");
});
