import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { arrayBuffer } from "node:stream/consumers";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { startGoModelAttributionShim } from "../../lib/gomodel-attribution-shim.mjs";
import { claudeRelease, currentClaudeStageAttempt, readClaudeStageExecutable } from "../../lib/gomodel-claude-stage.mjs";
import { claudeMessagesPath } from "../../lib/gomodel-claude-route.mjs";
import { TAGGING_HEADER, USER_PATH_HEADER } from "../../lib/gomodel-contract.mjs";
import { createT3AttributionResolver } from "../../lib/t3-attribution-resolver.mjs";
import { openLoopback, readFixtureJson, requestLoopbackJson } from "../../scripts/gomodel-qualification-runtime.mjs";
import { attribution, gatewayPath, model, outsideModel, providerKey, readNativeJoins, startGateway }
  from "./gomodel-claude-replay-data.mjs";
import { startFixtureT3, until } from "./t3-pi-fixture-server.mjs";

const projectId = "fixture";
const stageThread = "stock-claude-stage";
const directThread = "stock-claude-restore";
const selection = { instanceId: "claudeAgent", model };
const scope = attribution[USER_PATH_HEADER];
const labels = attribution[TAGGING_HEADER].split(",").sort();
const stagePath = "/attr/p/fixture/r/writer/prov/claudeagent";
const beta = "?beta=true";
const shimToken = "synthetic-claude-shim";
const directToken = "synthetic-claude-direct";
const launcher = "/stock/claude";
const marker = "Synthetic qualification profile marker.";
const protocol = { "anthropic-version": "2023-06-01", "content-type": "application/json" };

async function listen(server, cleanup) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

async function activeClaude(cwd) {
  const paths = await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(async pid => {
    try {
      const proc = join("/proc", pid);
      if (await readlink(join(proc, "exe")) !== launcher || await readlink(join(proc, "cwd")) !== cwd) return;
      const args = (await readFile(join(proc, "cmdline"), "utf8")).split("\0");
      return args.includes("stream-json") ? proc : undefined;
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
    }
  }));
  return paths.filter(Boolean);
}

async function checkLaunch(cwd, profile, url, token, readDigest) {
  const processes = await activeClaude(cwd);
  assert.equal(processes.length, 1, "one stock Claude SDK child");
  if (readDigest) {
    const pid = Number(processes[0].slice("/proc/".length));
    assert.equal(await readClaudeStageExecutable(pid), claudeRelease.claude, "stock Claude process SHA-256");
  }
  const rows = (await readFile(join(processes[0], "environ"), "utf8")).split("\0");
  for (const [name, value] of Object.entries({
    CLAUDE_CONFIG_DIR: profile, ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: token,
  })) {
    assert.ok(rows.includes(name + "=" + value), "disposable Claude " + name);
  }
  assert.ok(!rows.some(row => row.startsWith("ANTHROPIC_API_KEY=")));
}

function prefixDigest(req, body) {
  const end = body.system.findLastIndex(block => block.cache_control?.type === "ephemeral");
  assert.ok(end >= 0, "stock Claude emitted a system cache breakpoint");
  const prefix = body.system.slice(0, end + 1);
  assert.ok(prefix.some(block => block.text?.includes(marker)), "saved Claude launch argument reached the provider");
  assert.equal(req.headers["anthropic-version"], protocol["anthropic-version"]);
  return createHash("sha256").update(JSON.stringify([
    body.model, req.headers["anthropic-version"], req.headers["anthropic-beta"], body.tools, prefix,
  ])).digest("hex");
}

function streamFrames(messageId, usage, text) {
  const frames = [
    { type: "message_start", message: { id: messageId, type: "message", model, role: "assistant",
      content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: usage.output_tokens } },
    { type: "message_stop" },
  ];
  return frames.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
}

test("stock Claude joins staged usage and restores the saved direct instance offline", { timeout: 150_000 }, async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"], "launch only in the replay namespace");
  assert.equal(process.env.HOME, "/scratch");
  assert.equal(process.env.TMPDIR, "/scratch");
  const root = "/scratch";
  const cwd = join(root, "project");
  const profile = join(root, "profile");
  const base = join(root, "t3");
  const state = join(base, "userdata/statev2.sqlite");
  const settings = join(base, "userdata/settings.json");
  const gatewayDb = join(root, "usage.sqlite");
  const registryDbPath = join(root, "registry.sqlite");
  const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: join(root, "home"), TMPDIR: root,
    XDG_RUNTIME_DIR: join(root, "run"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    T3CODE_DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
  await Promise.all([cwd, profile, env.HOME, env.XDG_RUNTIME_DIR, join(base, "userdata")].map(dir =>
    mkdir(dir, { recursive: true, mode: 0o700 })));

  const cleanup = [];
  const relaySockets = new Set();
  const tails = new Map();
  const calls = new Map();
  const requestOrdinals = { stage: 0, direct: 0 };
  const turns = [];
  const admittedAttempts = [];
  const ingress = [];
  const gatewayRequests = [];
  let stage, gateway, shim, routeConfig, stageUrl, pendingShim, admissionRunId, upstreamError;
  let relayConnections = 0, upstreamRequests = 0;
  let receipt;

  function observeShim({ request, response }) {
    if (!shim || request.socket.localPort !== Number(new URL(shim.url).port)) return;
    const entry = { method: request.method, path: request.url,
      scopedBearer: request.headers.authorization === "Bearer " + shimToken,
      apiKeyAbsent: request.headers["x-api-key"] === undefined };
    ingress.push(entry);
    response.once("finish", () => { entry.status = response.statusCode; });
  }

  function observeGateway({ request }) {
    if (!gateway || request.getHeader("host") !== new URL(gateway.origin).host) return;
    const entry = { method: request.method, path: request.path,
      scope: request.getHeader(USER_PATH_HEADER), labels: String(request.getHeader(TAGGING_HEADER)).split(",").sort(),
      scopedBearer: request.getHeader("authorization") === "Bearer " + gateway.token };
    gatewayRequests.push(entry);
    request.once("response", response => {
      entry.status = response.statusCode;
      entry.requestId = response.headers["request-id"] ?? null;
      response.once("end", () => { entry.complete = response.complete; });
    });
  }

  subscribe("http.server.request.start", observeShim);
  subscribe("http.client.request.start", observeGateway);
  t.after(async () => {
    for (const tail of tails.values()) tail.resolve();
    for (const socket of relaySockets) socket.destroy();
    const failures = [];
    for (const close of cleanup.reverse()) {
      try { await close(); }
      catch (error) { failures.push(error); }
    }
    unsubscribe("http.server.request.start", observeShim);
    unsubscribe("http.client.request.start", observeGateway);
    assert.deepEqual(failures, [], "all fixture listeners and children shut down");
    if (receipt) await writeFile(join(root, "qualification-receipt.json"),
      JSON.stringify({ ...receipt, teardown: "complete" }, null, 2) + "\n", { mode: 0o600 });
  });

  const upstream = createHttpServer((req, res) => {
    upstreamRequests++;
    void (async () => {
      const direct = req.url === "/direct" + claudeMessagesPath + beta;
      const phase = direct ? "direct" : "stage";
      assert.equal(req.method, "POST");
      assert.equal(req.url, (direct ? "/direct" : "") + claudeMessagesPath + beta);
      assert.ok(direct ? req.headers.authorization === "Bearer " + directToken : req.headers["x-api-key"] === providerKey);
      const body = await readFixtureJson(req, 2 * 1024 * 1024);
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      if (!direct) {
        const lane = { cwd, project: projectId, role: "writer", thread: stageThread, instance: selection.instanceId,
          model, environment: stage.environmentId };
        const current = currentClaudeStageAttempt({
          lane, snapshot: await projection(stage, stageThread), environmentId: stage.environmentId,
          resolve: createT3AttributionResolver({ ...routeConfig, ttlMs: 0 }),
        });
        assert.ok(current, "stock Claude exposes the exact active run and attempt before the upstream reply");
        admittedAttempts.push(current);
      }
      const ordinal = ++requestOrdinals[phase];
      assert.ok(ordinal <= 2, "one upstream request per turn");
      const messageId = "msg_fixture_" + phase + "_" + ordinal;
      const requestId = "req_fixture_" + phase + "_" + ordinal;
      const usage = ordinal === 1 ?
        { input_tokens: 7, output_tokens: 3, cache_creation_input_tokens: 48, cache_read_input_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 48, ephemeral_1h_input_tokens: 0 } } :
        { input_tokens: 8, output_tokens: 4, cache_read_input_tokens: 48 };
      const frames = streamFrames(messageId, usage, messageId + " synthetic reply");
      const tail = Promise.withResolvers();
      tails.set(messageId, tail);
      calls.set(messageId, { messageId, requestId, path: req.url, prefixSha256: prefixDigest(req, body), usage });
      res.once("close", tail.resolve);
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": requestId });
      res.write(frames.slice(0, 3).join(""));
      await tail.promise;
      tails.delete(messageId);
      if (!res.destroyed) res.end(frames.slice(3).join(""));
    })().catch(error => { upstreamError = error; res.destroy(); });
  });

  function projection(t3, threadId) {
    return t3.rpc("orchestration.getThreadProjection", { threadId }, 5000);
  }

  async function startShim() {
    const listener = await startGoModelAttributionShim({ gomodelUrl: gateway.origin, claude: routeConfig });
    cleanup.push(listener.close);
    return listener;
  }

  const relay = createTcpServer({ pauseOnConnect: true }, inbound => {
    relayConnections++;
    relaySockets.add(inbound);
    inbound.once("close", () => relaySockets.delete(inbound));
    // The stock launch connects before the scoped listener exists. Open it
    // only after the disposable T3 run and its exact lane are visible.
    pendingShim ??= until(async () => {
      const snapshot = await projection(stage, stageThread);
      const run = snapshot.runs.find(item => item.status === "running" && !item.completedAt);
      if (!run) return;
      const resolve = createT3AttributionResolver({ ...routeConfig, ttlMs: 0 });
      const lane = resolve({ cwd, runId: run.id, threadId: stageThread, projectId, provider: "claudeAgent",
        providerInstanceId: selection.instanceId, environmentId: stage.environmentId });
      if (lane.project !== projectId || lane.role !== "writer" || lane.ambiguous) return;
      admissionRunId = run.id;
      shim = await startShim();
      return shim.url;
    }, "current stock Claude run and exact Writer lane", 14_000);
    inbound.on("error", () => inbound.destroy());
    void pendingShim.then(url => {
      if (inbound.destroyed) return;
      const target = connect(Number(new URL(url).port), "127.0.0.1");
      target.on("error", () => inbound.destroy());
      target.once("close", () => inbound.destroy());
      inbound.once("close", () => target.destroy());
      inbound.pipe(target).pipe(inbound);
    }).catch(error => { upstreamError = error; inbound.destroy(); });
  });

  async function replayPair(t3, threadId, phase, url, token) {
    await t3.rpc("orchestration.launchThread", { commandId: randomUUID(), projectId, threadId,
      title: "Offline Claude fixture", generateTitle: false, modelSelection: selection,
      runtimeMode: "approval-required", interactionMode: "default", workspaceStrategy: { type: "root" } });
    for (const ordinal of [1, 2]) {
      const sent = t3.rpc("orchestration.dispatchCommand", { type: "message.dispatch", commandId: randomUUID(),
        threadId, messageId: randomUUID(), text: "Return the synthetic fixture reply for turn " + ordinal + ".",
        attachments: [], createdBy: "user", creationSource: "server",
        dispatchMode: { type: "start_immediately" } }).then(() => undefined, error => error);
      const messageId = "msg_fixture_" + phase + "_" + ordinal;
      const call = await until(() => {
        if (upstreamError) throw upstreamError;
        return calls.get(messageId);
      }, "stock Claude request " + messageId, 26_000);
      let delta;
      try {
        await checkLaunch(cwd, profile, url, token, ordinal === 1);
        delta = await until(async () => {
          const snapshot = await projection(t3, threadId);
          const run = snapshot.runs.find(item => item.ordinal === ordinal);
          const message = snapshot.turnItems.find(item => item.runId === run?.id && item.id.includes(messageId) &&
            JSON.stringify(item).includes(messageId + " synthetic reply"));
          return message && !run.completedAt && { runId: run.id, itemId: message.id };
        }, "stock Claude delta before terminal frames", 11_000);
      } finally {
        tails.get(messageId)?.resolve();
      }
      const dispatchError = await sent;
      if (dispatchError) throw dispatchError;
      const snapshot = await until(async () => {
        const projectionState = await projection(t3, threadId);
        return projectionState.runs.some(item => item.id === delta.runId && item.completedAt) && projectionState;
      }, "completed stock Claude turn", 25_000);
      const run = snapshot.runs.find(item => item.id === delta.runId);
      assert.equal(run.status, "completed");
      assert.deepEqual(run.modelSelection, selection);
      const attempts = snapshot.attempts.filter(row => row.runId === run.id);
      assert.equal(attempts.length, 1);
      const providerTurns = snapshot.providerTurns.filter(row => row.runAttemptId === attempts[0].id && row.tokenUsage);
      assert.equal(providerTurns.length, 1);
      const context = providerTurns[0].tokenUsage;
      assert.deepEqual([context.inputTokens, context.cachedInputTokens, context.outputTokens, context.promptCacheTtlMs],
        ordinal === 1 ? [55, 0, 3, 300_000] : [56, 48, 4, undefined]);
      assert.equal(typeof context.promptCacheExpiresAt, ordinal === 1 ? "string" : "undefined");
      turns.push({ phase, threadId, ...delta, attemptId: attempts[0].id, call, context });
    }
    await t3.stop();
    await until(async () => (await activeClaude(cwd)).length === 0, phase + " Claude child exit", 5000);
  }

  const provider = await listen(upstream, cleanup);
  gateway = await startGateway(root, gatewayDb, provider, cleanup);
  stageUrl = await listen(relay, cleanup) + stagePath;
  const directUrl = provider + "/direct";
  const providerInstance = (url, token) => ({
    driver: "claudeAgent", displayName: "Offline Claude fixture", enabled: true, usageAccess: "denied",
    config: { enabled: true, binaryPath: launcher, launchArgs: '--append-system-prompt "' + marker + '"' },
    environment: Object.entries({ CLAUDE_CONFIG_DIR: profile, ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: token })
      .map(([name, value]) => ({ name, value, sensitive: false })),
  });
  const saved = providerInstance(directUrl, directToken);
  const baseline = { providerInstances: { claudeAgent: saved, pi: {
    driver: "pi", displayName: "Other fixture instance", enabled: false, usageAccess: "denied",
  } } };
  const replace = (snapshot, claudeAgent) => ({
    ...snapshot, providerInstances: { ...snapshot.providerInstances, claudeAgent },
  });
  await writeFile(settings, JSON.stringify(replace(baseline, providerInstance(stageUrl, shimToken))), { mode: 0o600 });

  async function startT3() {
    const t3 = await startFixtureT3({ bin: "/stock/t3/t3", base, cwd, env });
    cleanup.push(t3.stop);
    return t3;
  }
  stage = await startT3();
  await stage.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId,
    title: "Offline Claude fixture", workspaceRoot: cwd, defaultModelSelection: selection });
  const registry = new DatabaseSync(registryDbPath);
  try {
    registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
    registry.prepare("INSERT INTO bindings VALUES (?, ?, 'Writer', ?, NULL)").run(stage.environmentId, projectId, stageThread);
  } finally {
    registry.close();
  }
  routeConfig = { cwd, stateDbPath: state, registryDbPath, environmentId: stage.environmentId,
    shimToken, gatewayToken: gateway.token };
  await assert.rejects(startShim, /requires one attributed lane/);
  await replayPair(stage, stageThread, "stage", stageUrl, shimToken);
  assert.equal(admissionRunId, turns[0].runId);
  assert.deepEqual(admittedAttempts, turns.map(({ runId, attemptId }) => ({ runId, attemptId })));
  assert.deepEqual(ingress, turns.map(() => ({ method: "POST", path: stagePath + claudeMessagesPath + beta,
    scopedBearer: true, apiKeyAbsent: true, status: 200 })));
  assert.deepEqual(gatewayRequests, turns.map(({ call }) => ({ method: "POST", path: gatewayPath + beta,
    scope, labels, scopedBearer: true, status: 200, requestId: call.requestId, complete: true })));

  const denials = [];
  const body = { model, stream: true, max_tokens: 16, messages: [{ role: "user", content: "Synthetic denial." }] };
  for (const suffix of ["", beta]) {
    const target = shim.url + stagePath + claudeMessagesPath + suffix;
    const before = gatewayRequests.length;
    const missing = await openLoopback(target, { method: "POST", body, headers: protocol, signal: AbortSignal.timeout(7000) });
    assert.equal(missing.statusCode, 401);
    await arrayBuffer(missing);
    assert.equal(gatewayRequests.length, before);
    const denied = await requestLoopbackJson(target, { method: "POST", body: { ...body, model: outsideModel },
      headers: { ...protocol, authorization: "Bearer " + shimToken } });
    assert.equal(denied.status, 400);
    assert.equal(denied.body?.error?.code, "model_access_denied");
    assert.equal(gatewayRequests.length, before + 1);
    assert.equal(upstreamRequests, 2, "scoped denials sent no upstream requests");
    denials.push({ target: stagePath + claudeMessagesPath + suffix, missingBearer: 401,
      outsideModel: denied.body.error.code, upstreamRequestsAdded: 0 });
  }

  const traffic = () => [relayConnections, ingress.length, gatewayRequests.length];
  const beforeRestore = traffic();
  const staged = JSON.parse(await readFile(settings, "utf8"));
  const restored = replace(staged, saved);
  await writeFile(settings, JSON.stringify(restored));
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(settings, "utf8")), restored), "saved direct settings read back");
  const direct = await startT3();
  assert.equal(direct.environmentId, stage.environmentId);
  await replayPair(direct, directThread, "direct", directUrl, directToken);
  assert.deepEqual(traffic(), beforeRestore, "restore added no relay, shim or gateway traffic");
  assert.equal(upstreamError, undefined);
  assert.equal(upstreamRequests, 4);
  assert.equal(new Set(turns.map(({ call }) => call.prefixSha256)).size, 1, "same emitted cacheable prefix in both phases");
  await gateway.stop();
  const joins = await readNativeJoins(state, profile, gatewayDb, turns);
  receipt = { environmentId: stage.environmentId, model, admissionRunId, ingress, gatewayRequests, denials, joins,
    restore: { sameEnvironment: true, savedSettingsReadBack: true, relayConnectionsAdded: 0, shimRequestsAdded: 0,
      gatewayRequestsAdded: 0 }, deltaBeforeCompletion: true };
});
