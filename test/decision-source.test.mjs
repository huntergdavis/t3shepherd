import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import test from "node:test";
import {
  createFixtureModelTierProofClient, createModelTierAdviceWorkflow, createModelTierProofRelay,
  createSyntheticTypedDecisionWorkflow, startFixtureModelTierProofTransport,
  createModelTierHostBinding, createProductionModelTierHostBinding,
} from "../lib/decision-source.mjs";
import { createGoModelBoundary, modelTierHostOperation, modelTierRoute } from "../lib/gomodel-boundary.mjs";
import { createQualificationPeer } from "../scripts/gomodel-qualification-ipc.mjs";
import { createCoordinatorTaskAdvisor } from "../scripts/route-task.mjs";
import { createTypedDecisionLedger } from "../lib/decision-ledger.mjs";

const answer = {
  type: "choice", choice: "queue_b", confidence: 0.75,
  probabilities: { queue_a: 0.75, queue_b: 0.25, defer: 0 },
};
const body = (value = answer) => JSON.stringify({ answers: { queue: value } });

function certificate(dir, name) {
  const key = join(dir, name + ".key");
  const cert = join(dir, name + ".pem");
  execFileSync("/usr/bin/openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=" + name,
    "-addext", "subjectAltName=DNS:" + name,
  ], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

async function fixture(t, reply) {
  const dir = mkdtempSync(join(tmpdir(), "typed-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tls = certificate(dir, "fixture-upstream.invalid");
  const token = randomBytes(24).toString("base64url");
  const sourceCredentialFile = join(dir, "source-token");
  writeFileSync(sourceCredentialFile, token + "\n", { mode: 0o600 });
  const calls = [];
  const sockets = new Set();
  const server = createServer(tls, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const authenticated = req.headers.authorization === "Bearer " + token;
    calls.push({ method: req.method, path: req.url, payload, authenticated });
    if (!authenticated) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (reply) return res.end(reply(payload));
    switch (payload.state) {
      case "missing": return res.end(body({ ...answer, probabilities: { queue_a: 0.75, queue_b: 0.25 } }));
      case "extra": return res.end(body({ ...answer, probabilities: { ...answer.probabilities, extra: 0 } }));
      case "null": return res.end(body({ ...answer, confidence: null }));
      case "normalized": return res.end(JSON.stringify({ answers: [{ name: "queue", ...answer }] }));
      case "duplicate": return res.end(body().replace('"queue_a":0.75', '"queue_a":0.5,"queue\\u005fa":0.75'));
      case "malformed": return res.end('{"answers":');
      case "utf8": return res.end(Buffer.from([0xff]));
      case "padded":
        res.write(" ".repeat(65_536));
        return res.end(body());
      case "refusal": return res.end(body({ type: "refusal", reason: "synthetic-refusal-detail" }));
      case "echo": return res.end(JSON.stringify({ answers: { queue: answer }, extra: token }));
      case "stall": return res.write('{"answers":');
      default: return res.end(body());
    }
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const config = { port: server.address().port, ca: tls.cert, sourceCredentialFile };
  return { dir, config, calls, sockets, workflow: createSyntheticTypedDecisionWorkflow(config) };
}

test("registered fixture scope pins the authenticated source request and retains the typed ledger contract", async t => {
  const { workflow, calls, dir } = await fixture(t);
  for (const key of Object.keys(workflow.scope)) {
    await assert.rejects(workflow.route({ ...workflow.scope, [key]: "other" }, "valid"), /source unavailable/);
  }
  await assert.rejects(workflow.route({ ...workflow.scope, model: "override" }, "valid"), /source unavailable/);
  assert.deepEqual(calls, []);
  const decision = await workflow.route(workflow.scope, "valid");
  assert.deepEqual(calls, [{
    method: "POST", path: "/zen/go/v1/systemone", authenticated: true,
    payload: {
      model: "synthetic-decision-model", state: "valid",
      questions: { queue: {
        type: "choice",
        instructions: "Choose the queue indicated by the synthetic ticket. Choose defer if ambiguous.",
        criteria: { queue_a: null, queue_b: null, defer: null },
      } },
    },
  }]);
  assert.deepEqual(decision, {
    source: "gomodel", action: "queue_b", confidence: 0.75, costUsd: null,
    typed: { schema_version: 1, spec_id: "synthetic_queue_v1", type: "choice", choice_id: "queue_b" },
  });
  const ledger = createTypedDecisionLedger(join(dir, "typed.sqlite"));
  const id = ledger.recordDecision({ project: workflow.scope.projectId, workflow: workflow.scope.workflow, decision });
  assert.equal(ledger.recordOutcome(id, { action: "queue_b", ok: true }), true);
  assert.equal(ledger.recordOutcome(id, { action: "defer", ok: false }), false);
  assert.deepEqual(JSON.parse(ledger.queryDecisions()[0].answers_json), [{ choice_id: "queue_b" }]);
});

test("typed source validates the same answer when transport JSON exceeds the former byte ceiling", async t => {
  const { workflow } = await fixture(t);
  const valid = await workflow.route(workflow.scope, "valid");
  assert.equal(valid.source, "gomodel");
  assert.deepEqual(await workflow.route(workflow.scope, "padded"), valid);
});

test("unproven source bodies and auth failures select the fixed local fallback", async t => {
  const { workflow, calls, config, dir } = await fixture(t);
  for (const input of ["missing", "extra", "null", "normalized", "duplicate", "malformed", "utf8", "echo", "refusal"]) {
    const decision = await workflow.route(workflow.scope, input);
    assert.equal(decision.source, "fallback", input);
    assert.equal(decision.action, "defer", input);
    assert.equal(decision.reason, input === "refusal" ? "refusal" : "invalid-response", input);
    assert.equal(decision.typed.choice_id, undefined, input);
  }
  const untrusted = createSyntheticTypedDecisionWorkflow({
    ...config, ca: certificate(dir, "fixture-upstream.invalid").cert,
  });
  const count = calls.length;
  assert.equal((await untrusted.route(untrusted.scope, "valid")).reason, "client-unavailable");
  chmodSync(config.sourceCredentialFile, 0o644);
  assert.equal((await workflow.route(workflow.scope, "valid")).reason, "client-unavailable");
  assert.equal(calls.length, count);
  chmodSync(config.sourceCredentialFile, 0o600);
  writeFileSync(config.sourceCredentialFile, randomBytes(24).toString("base64url"));
  assert.equal((await workflow.route(workflow.scope, "valid")).reason, "client-unavailable");
  assert.equal(calls.at(-1).authenticated, false);
});

test("router deadline aborts a partial authenticated source body", async t => {
  const { config, calls, sockets } = await fixture(t);
  const workflow = createSyntheticTypedDecisionWorkflow({ ...config, timeoutMs: 400 });
  const result = await workflow.route(workflow.scope, "stall");
  assert.equal(result.reason, "timeout");
  assert.equal(calls.length, 1);
  await Promise.all([...sockets].map(socket => once(socket, "close", { signal: AbortSignal.timeout(2_000) })));
});

const project = {
  environmentId: "fixture-environment", projectId: "fixture-project", projectSlug: "t3shepherd",
};
const task = {
  projectSlug: "t3shepherd", role: "writer", taskCategory: "fix", changedFileCount: 2,
  diffLines: 28, hasSecurityOrAuthTouch: false, priorHoldCount: 0,
};
const tierAnswer = {
  type: "choice", choice: "fast", confidence: 0.8,
  probabilities: { fast: 0.8, standard: 0.15, deep: 0.05 },
};
const tierBody = tier => JSON.stringify({ answers: { tier } });

test("model-tier registration authenticates the raw fixture reply and maps each local action", async t => {
  const choices = ["fast", "standard", "deep"];
  const { config, calls } = await fixture(t, ({ state }) => {
    const choice = choices[JSON.parse(state).priorHoldCount];
    return tierBody({
      ...tierAnswer, choice, probabilities: Object.fromEntries(choices.map(key => [key, Number(key === choice)])),
    });
  });
  const workflow = createModelTierAdviceWorkflow({ ...project, ...config });
  assert.deepEqual(workflow.scope, {
    environmentId: project.environmentId, projectId: project.projectId, workflow: "model-tier-advice/v1",
  });
  const defaultAdvice = Object.freeze({ action: "existing-default", effort: "medium" });
  for (const [priorHoldCount, effort] of ["low", "medium", "high"].entries()) {
    const input = { ...task, priorHoldCount };
    assert.deepEqual(await workflow.route(workflow.scope, input, defaultAdvice), {
      action: "tier." + choices[priorHoldCount], effort,
    });
    const { method, path, payload, authenticated } = calls.at(-1);
    assert.deepEqual({ method, path, authenticated }, { method: "POST", path: "/zen/go/v1/systemone", authenticated: true });
    assert.deepEqual(Object.keys(payload).sort(), ["model", "questions", "state"]);
    assert.equal(payload.model, "gpt-6-luna-decision");
    assert.deepEqual(JSON.parse(payload.state), input);
    assert.deepEqual(Object.keys(payload.questions), ["tier"]);
    assert.deepEqual(Object.keys(payload.questions.tier.criteria), choices);
  }
});

test("scope mismatches and fields outside the model-tier allowlist never reach the source", async t => {
  const { config, calls } = await fixture(t, () => tierBody(tierAnswer));
  const workflow = createModelTierAdviceWorkflow({ ...project, ...config });
  const defaultAdvice = Object.freeze({ action: "existing-default" });
  for (const key of Object.keys(workflow.scope)) {
    assert.equal(await workflow.route({ ...workflow.scope, [key]: "other" }, task, defaultAdvice), defaultAdvice);
  }
  let getterInvoked = false;
  for (const input of [
    { ...task, projectSlug: "other" },
    { ...task, role: "vp" },
    { ...task, taskCategory: "deploy" },
    { ...task, changedFileCount: -1 },
    { ...task, diffLines: 2.5 },
    { ...task, priorHoldCount: Number.MAX_SAFE_INTEGER + 1 },
    { ...task, hasSecurityOrAuthTouch: 0 },
    { ...task, paths: ["docs/file.md"] },
    { ...task, [Symbol("hidden")]: true },
    { ...task, get role() { getterInvoked = true; return "writer"; } },
    Object.create(task),
  ]) {
    assert.equal(await workflow.route(workflow.scope, input, defaultAdvice), defaultAdvice);
  }
  assert.equal(getterInvoked, false);
  assert.deepEqual(calls, []);
});

test("model-tier advice returns the caller default for unverified or unavailable proof", async t => {
  const { confidence, ...missingConfidence } = tierAnswer;
  const replies = [
    tierBody(missingConfidence),
    tierBody({ ...tierAnswer, confidence: 0 }),
    tierBody({ ...tierAnswer, confidence: 0.79 }),
    tierBody({ ...tierAnswer, probabilities: { fast: 0.8, standard: 0.2 } }),
    tierBody({ ...tierAnswer, probabilities: { ...tierAnswer.probabilities, unregistered: 0 } }),
    tierBody(tierAnswer).replace('"fast":0.8', '"fast":0.1,"f\\u0061st":0.8'),
    JSON.stringify({ answers: [{ name: "tier", ...tierAnswer }] }),
    tierBody({ ...tierAnswer, choice: "tier.unregistered" }),
    tierBody({ type: "refusal" }),
  ];
  const { config, calls, dir } = await fixture(t, ({ state }) => replies[JSON.parse(state).priorHoldCount]);
  const workflow = createModelTierAdviceWorkflow({ ...project, ...config });
  const defaultAdvice = Object.freeze({ action: "existing-default" });
  for (const priorHoldCount of replies.keys()) {
    assert.equal(await workflow.route(workflow.scope, { ...task, priorHoldCount }, defaultAdvice), defaultAdvice);
  }
  const untrusted = createModelTierAdviceWorkflow({
    ...project, ...config, ca: certificate(dir, "fixture-upstream.invalid").cert,
  });
  assert.equal(await untrusted.route(untrusted.scope, task, defaultAdvice), defaultAdvice);
  assert.equal(calls.length, replies.length);
});

test("the relay returns a proof only to the bound caller for the registered workflow and source", async t => {
  const { config, calls } = await fixture(t, () => tierBody(tierAnswer));
  const callerToken = randomBytes(24).toString("base64url");
  const relay = createModelTierProofRelay({ ...project, ...config, callerToken });
  const request = { callerToken, scope: relay.scope, source: "opencode-decisions/gpt-6-luna-decision", input: task };
  const defaultAdvice = Object.freeze({ action: "existing-default", effort: "medium" });
  const fallback = { advice: defaultAdvice, proof: null };

  for (const denied of [
    undefined,
    { ...request, callerToken: undefined },
    { ...request, callerToken: randomBytes(24).toString("base64url") },
    { ...request, callerToken: readFileSync(config.sourceCredentialFile, "utf8").trim() },
    { ...request, scope: undefined },
    { ...request, scope: { ...relay.scope, environmentId: "another-environment" } },
    { ...request, scope: { ...relay.scope, projectId: "another-project" } },
    { ...request, scope: { ...relay.scope, workflow: "model-tier-advice/v2" } },
    { ...request, source: undefined },
    { ...request, source: "opencode-decisions/jev-1.14" },
    { ...request, input: { ...task, prompt: "disallowed" } },
  ]) {
    const result = await relay.advise(denied, defaultAdvice);
    assert.deepEqual(result, fallback);
    assert.equal(result.advice, defaultAdvice);
  }
  assert.deepEqual(calls, []);

  assert.deepEqual(await relay.advise(request, defaultAdvice), {
    advice: { action: "tier.fast", effort: "low" },
    proof: { scope: relay.scope, source: request.source, action: "tier.fast",
      confidence: 0.8, distribution: "complete" },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authenticated, true);
  assert.equal(calls[0].path, "/zen/go/v1/systemone");
  assert.equal(calls[0].payload.model, "gpt-6-luna-decision");
  assert.deepEqual(JSON.parse(calls[0].payload.state), task);
});

test("missing original evidence or an unauthenticated source yields the exact caller default and no proof", async t => {
  const { confidence, ...absent } = tierAnswer;
  const replies = [
    tierBody(absent),
    tierBody({ ...tierAnswer, confidence: null }),
    tierBody({ ...tierAnswer, confidence: 0 }),
    tierBody({ ...tierAnswer, confidence: 0.79 }),
    tierBody({ ...tierAnswer, probabilities: { fast: 0.8, standard: 0.2 } }),
    tierBody({ ...tierAnswer, probabilities: { ...tierAnswer.probabilities, foreign: 0 } }),
    tierBody(tierAnswer).replace('"fast":0.8', '"fast":0.1,"f\\u0061st":0.8'),
    JSON.stringify({ answers: [{ name: "tier", ...tierAnswer }] }),
    tierBody({ type: "refusal" }),
    "{",
  ];
  const { config, calls, dir } = await fixture(t, ({ state }) => replies[JSON.parse(state).priorHoldCount]);
  const callerToken = randomBytes(24).toString("base64url");
  const relay = createModelTierProofRelay({ ...project, ...config, callerToken });
  const request = { callerToken, scope: relay.scope, source: relay.source, input: task };
  const defaultAdvice = Object.freeze({ action: "caller-custom" });
  async function assertDefault(target, input = task) {
    const result = await target.advise({ ...request, input }, defaultAdvice);
    assert.equal(result.advice, defaultAdvice);
    assert.equal(result.proof, null);
  }

  for (const priorHoldCount of replies.keys()) await assertDefault(relay, { ...task, priorHoldCount });
  assert.equal(calls.length, replies.length);
  const untrusted = createModelTierProofRelay({
    ...project, ...config, callerToken, ca: certificate(dir, "other-source.invalid").cert,
  });
  await assertDefault(untrusted);
  const missing = createModelTierProofRelay({
    ...project, ...config, callerToken, sourceCredentialFile: join(dir, "missing-token"),
  });
  await assertDefault(missing);
  writeFileSync(config.sourceCredentialFile, callerToken + "\n");
  await assertDefault(relay);
  assert.equal(calls.length, replies.length);

  writeFileSync(config.sourceCredentialFile, randomBytes(24).toString("base64url") + "\n");
  await assertDefault(relay);
  assert.equal(calls.length, replies.length + 1);
  assert.equal(calls.at(-1).authenticated, false);
});

test("loopback proof transport binds caller, project, and raw source before returning advice", async t => {
  const invalid = { ...tierAnswer, probabilities: { fast: 0.8, standard: 0.2 } };
  const { config, calls, dir } = await fixture(t, ({ state }) =>
    tierBody(JSON.parse(state).priorHoldCount ? invalid : tierAnswer));
  const callerToken = randomBytes(24).toString("base64url");
  const tls = certificate(dir, "fixture-tier-relay.invalid");
  const transport = await startFixtureModelTierProofTransport({ ...config, ...project, tls, callerToken });
  let stopped = false;
  t.after(() => stopped ? undefined : transport.close());
  const clientConfig = { ...project, port: transport.port, ca: tls.cert, callerToken };
  const client = createFixtureModelTierProofClient(clientConfig);
  const defaultAdvice = Object.freeze({ action: "caller-default" });
  async function assertDefault(target, scope = target.scope, input = task) {
    const result = await target.route(scope, input, defaultAdvice);
    assert.equal(result.advice, defaultAdvice);
    assert.equal(result.proof, null);
  }

  await assertDefault(client, { ...client.scope, workflow: "model-tier-advice/v2" });
  await assertDefault(client, client.scope, { ...task, prompt: "disallowed" });
  for (const opts of [
    { callerToken: readFileSync(config.sourceCredentialFile, "utf8").trim() },
    { projectId: "other-project" },
    { environmentId: "other-environment" },
    { ca: config.ca },
  ]) {
    await assertDefault(createFixtureModelTierProofClient({ ...clientConfig, ...opts }));
  }

  async function send(body, path = "/fixture/model-tier-proof") {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: transport.port, ca: tls.cert,
        servername: "fixture-tier-relay.invalid", agent: false, method: "POST", path,
        headers: { Authorization: "Bearer " + callerToken, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(3000),
      }, res => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(body);
    });
  }
  const envelope = { scope: client.scope, source: transport.source, input: task };
  assert.equal(await send(JSON.stringify(envelope), "/v1/decisions"), 404);
  assert.equal(await send(JSON.stringify({ ...envelope, source: "other-source" })), 204);
  assert.equal(await send(JSON.stringify(envelope).replace('"source":', '"source":"other-source","source":')), 400);
  assert.equal(calls.length, 0);

  assert.deepEqual(await client.route(client.scope, task, defaultAdvice), {
    advice: { action: "tier.fast", effort: "low" },
    proof: { scope: client.scope, source: transport.source, action: "tier.fast", confidence: 0.8,
      distribution: "complete" },
  });
  await assertDefault(client, client.scope, { ...task, priorHoldCount: 1 });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.authenticated, true);
    assert.equal(call.path, "/zen/go/v1/systemone");
    assert.equal(call.payload.model, "gpt-6-luna-decision");
    assert.ok(!JSON.stringify(call.payload).includes(callerToken));
  }

  await transport.close();
  stopped = true;
  await assertDefault(client);
});

test("proof client rejects mismatched and oversized replies even from its TLS peer", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tier-proof-peer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tls = certificate(dir, "fixture-tier-relay.invalid");
  const callerToken = randomBytes(24).toString("base64url");
  let wire;
  const server = createServer(tls, (req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" }).end(wire);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = createFixtureModelTierProofClient({
    ...project, port: server.address().port, ca: tls.cert, callerToken,
  });
  const defaultAdvice = Object.freeze({ action: "caller-default" });
  const proof = { scope: client.scope, source: "opencode-decisions/gpt-6-luna-decision",
    action: "tier.fast", confidence: 0.8, distribution: "complete" };
  for (const invalid of [
    JSON.stringify({ ...proof, scope: { ...proof.scope, workflow: "other" } }),
    JSON.stringify({ ...proof, source: "other-source" }),
    JSON.stringify({ ...proof, confidence: null }),
    JSON.stringify({ ...proof, action: "tier.unregistered" }),
    JSON.stringify({ ...proof, distribution: "partial" }),
    " ".repeat(4096) + JSON.stringify(proof),
  ]) {
    wire = invalid;
    const result = await client.route(client.scope, task, defaultAdvice);
    assert.equal(result.advice, defaultAdvice);
    assert.equal(result.proof, null);
  }
});

test("typed frontend admits only the registered caller and returns host evidence for one IPC invocation", async t => {
  const { config, calls, dir } = await fixture(t, ({ state }) => {
    const { priorHoldCount } = JSON.parse(state);
    if (priorHoldCount === 1) return tierBody({ ...tierAnswer, probabilities: { fast: 0.8, standard: 0.2 } });
    if (priorHoldCount === 2) {
      const { confidence, ...missing } = tierAnswer;
      return tierBody(missing);
    }
    return tierBody(tierAnswer);
  });
  const [callerToken, decisionToken, deskToken] = Array.from({ length: 3 }, () => randomBytes(24).toString("base64url"));
  const binding = createModelTierHostBinding({ ...project, ...config, callerToken });
  const host = new EventEmitter(), worker = new EventEmitter();
  for (const [source, target] of [[host, worker], [worker, host]]) {
    source.connected = true;
    source.send = message => queueMicrotask(() => target.emit("message", structuredClone(message)));
  }
  const hostPeer = createQualificationPeer(host, binding.dispatch);
  const invocations = [];
  const workerPeer = createQualificationPeer(worker, async (operation, invocationId) => {
    assert.equal(operation, modelTierHostOperation);
    assert.match(invocationId, /^[a-f0-9-]{36}$/);
    invocations.push(invocationId);
    const result = await workerPeer.call(operation, invocationId, null);
    assert.deepEqual(await workerPeer.call(operation, invocationId), { status: 403 });
    return result;
  });
  const options = {
    deskToken, deskProject: project.projectSlug, attribution: { project: project.projectSlug },
    readUsage: () => assert.fail("Unexpected Desk request"),
    decision: { token: decisionToken, invoke: () => assert.fail("Unexpected stock Decisions request") },
  };
  let handler = createGoModelBoundary(options);
  const server = createHttpServer((req, res) => void handler(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + modelTierRoute;
  const send = async (token, input = task) => {
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ input }),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await send(callerToken)).status, 403);
  const frontend = binding.frontend(hostPeer);
  const receivedScopes = [];
  handler = createGoModelBoundary({ ...options, modelTier: {
    ...frontend,
    invoke(id, input, deadline, assignmentId, scope) {
      receivedScopes.push({ assignmentId, scope });
      return frontend.invoke(id, input, deadline, assignmentId, scope);
    },
  } });
  assert.equal((await send(decisionToken)).status, 403);
  assert.equal((await send(deskToken)).status, 403);
  assert.equal(calls.length, 0);

  const { status, body: evidence } = await send(callerToken);
  assert.equal(status, 200);
  assert.deepEqual(evidence, {
    invocationId: invocations[0], scope: {
      environmentId: project.environmentId, projectId: project.projectId, workflow: "model-tier-advice/v1",
    },
    rubric: "model_tier_advice_v1", source: "opencode-decisions/gpt-6-luna-decision",
    choice: "fast", confidence: tierAnswer.confidence, probabilities: tierAnswer.probabilities,
  });
  for (const priorHoldCount of [1, 2]) {
    assert.deepEqual(await send(callerToken, { ...task, priorHoldCount }), {
      status: 502, body: { error: "decision unavailable" },
    });
  }
  assert.equal(new Set(invocations).size, 3);
  assert.equal(calls.length, 3);
  const advisorOptions = {
    deskData: dir, environmentId: project.environmentId, projectId: project.projectId,
    async requestEvidence(input) {
      const result = await send(callerToken, input);
      return result.status === 200 ? result.body : undefined;
    },
  };
  const advisor = createCoordinatorTaskAdvisor(advisorOptions);
  const scope = { ...evidence.scope, rubric: evidence.rubric };
  const assignment = { assignmentId: "assignment-203", scope, metadata: task };
  const { decisionId, ...advice } = await advisor.advise(assignment);
  assert.deepEqual(advice, { action: "tier.fast", effort: "low" });
  const { token, ...decisionRef } = decisionId;
  assert.match(token, /^[a-f0-9-]{36}$/);
  assert.deepEqual(decisionRef, { id: 1, assignmentId: assignment.assignmentId, scope });
  const fallback = await advisor.advise({ assignmentId: "assignment-204", scope });
  assert.equal(fallback.action, "tier.standard");
  assert.equal(fallback.decisionId.id, 2);
  assert.equal(calls.length, 4, "Missing metadata must not reach the source");

  const disposition = {
    assignmentId: assignment.assignmentId, scope, decisionId, verified: true, actualTier: "deep", outcome: "success",
    native: { taskId: "task-203", threadId: "writer-thread", runId: "writer-run", receiptId: "receipt-203" },
  };
  const ledgerPath = join(dir, "decisions", "model-tier-advice-v1.sqlite");
  const ledger = createTypedDecisionLedger(ledgerPath);
  const reopened = createCoordinatorTaskAdvisor(advisorOptions);
  assert.equal(reopened.recordDisposition({ ...disposition, verified: false }), false);
  assert.equal(reopened.recordDisposition({ ...disposition, native: { status: "completed" } }), false);
  assert.equal(reopened.recordDisposition({ ...disposition, scope: { ...scope, projectId: "other" } }), false);
  assert.equal(reopened.recordDisposition({
    ...disposition, assignmentId: "assignment-204", decisionId: { ...decisionId, assignmentId: "assignment-204" },
  }), false);
  assert.equal(ledger.recordOutcome(decisionId.id, { action: "fast", ok: false }), false);
  assert.ok(ledger.queryDecisions().every(row => row.outcome_at === null));
  assert.equal(reopened.recordDisposition(disposition), true);
  assert.equal(reopened.recordDisposition({ ...disposition, actualTier: "fast", outcome: "failure" }), false);
  const [pending, recorded] = ledger.queryDecisions();
  assert.equal(pending.outcome_at, null);
  assert.equal(recorded.chosen_action, "fast");
  assert.equal(recorded.outcome_action, "deep");
  assert.equal(recorded.outcome_ok, 1);
  assert.equal(recorded.outcome_notes, "");
  assert.equal(recorded.subject_ref, null);
  assert.equal(recorded.state_text, "");
  const refused = { ...disposition, assignmentId: fallback.decisionId.assignmentId, decisionId: fallback.decisionId,
    outcome: "refused", actualTier: undefined };
  assert.equal(reopened.recordDisposition(refused), true);
  assert.equal(ledger.queryDecisions()[0].outcome_action, "refused");
  assert.equal(ledger.queryDecisions()[0].outcome_ok, 0);
  const cliDesk = join(dir, "cli-desk");
  mkdirSync(cliDesk, { mode: 0o700 });
  const ingress = join(dir, "cli-ingress");
  writeFileSync(ingress, callerToken + "\n", { mode: 0o600 });
  const cli = new URL("../scripts/route-task.mjs", import.meta.url);
  async function runCli(mode, record, config = {}) {
    const child = spawn(process.execPath, [cli.pathname, mode], {
      env: {
        DESK_DATA: cliDesk, MODEL_TIER_ENVIRONMENT_ID: project.environmentId,
        MODEL_TIER_PROJECT_ID: project.projectId, MODEL_TIER_ORIGIN: new URL(url).origin,
        MODEL_TIER_INGRESS_FILE: ingress, MODEL_TIER_PACING: "off", ...config,
      },
      stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(10_000),
    });
    const exited = once(child, "close");
    child.stdin.end(JSON.stringify(record));
    const [stdout, stderr, [status]] = await Promise.all([child.stdout.toArray(), child.stderr.toArray(), exited]);
    assert.equal(status, 0, Buffer.concat(stderr).toString());
    return JSON.parse(Buffer.concat(stdout).toString());
  }
  const cliAdvice = await runCli("--advise", assignment);
  assert.equal(cliAdvice.action, "tier.fast");
  assert.equal(cliAdvice.decisionId.assignmentId, assignment.assignmentId);
  assert.deepEqual(cliAdvice.decisionId.scope, scope);
  assert.deepEqual(receivedScopes.at(-1), { assignmentId: assignment.assignmentId, scope });
  const callsAfterAdvice = calls.length;
  // A standalone typed client can use the conventional shim port.
  // Missing metadata guarantees this case never opens a socket there.
  const cliFallback = await runCli("--advise", { assignmentId: "missing-metadata", scope }, {
    MODEL_TIER_ORIGIN: "http://127.0.0.1:3775",
  });
  assert.equal(cliFallback.action, "tier.standard");
  assert.equal(calls.length, callsAfterAdvice);
  const cliDisposition = { ...disposition, decisionId: cliAdvice.decisionId };
  assert.deepEqual(await runCli("--disposition", { ...cliDisposition, assignmentId: "wrong-assignment" }),
    { recorded: false });
  assert.deepEqual(await runCli("--disposition", cliDisposition, { MODEL_TIER_INGRESS_FILE: "/absent" }),
    { recorded: true });
  assert.deepEqual(await runCli("--disposition", { ...cliDisposition, actualTier: "standard" }), { recorded: false });
  assert.equal(calls.length, callsAfterAdvice);
  const cliLedger = createTypedDecisionLedger(join(cliDesk, "decisions", "model-tier-advice-v1.sqlite"));
  const [cliPending, cliRecorded] = cliLedger.queryDecisions();
  assert.equal(cliPending.id, cliFallback.decisionId.id);
  assert.equal(cliPending.outcome_at, null);
  assert.equal(cliRecorded.id, cliAdvice.decisionId.id);
  assert.equal(cliRecorded.outcome_action, "deep");
  assert.equal(cliRecorded.outcome_ok, 1);
  assert.ok(calls.every(call => call.authenticated));
});

test("a stale decision receipt cannot update a replacement ledger with the same ID and assignment", async t => {
  const deskData = mkdtempSync(join(tmpdir(), "typed-ledger-replacement-"));
  t.after(() => rmSync(deskData, { recursive: true, force: true }));
  const scope = { environmentId: project.environmentId, projectId: project.projectId,
    workflow: "model-tier-advice/v1", rubric: "model_tier_advice_v1" };
  const advisor = createCoordinatorTaskAdvisor({
    deskData, ...project, requestEvidence: () => assert.fail("Local default must not call upstream"),
  });
  const assignment = { assignmentId: "same-assignment", scope };
  const old = (await advisor.advise(assignment)).decisionId;
  renameSync(join(deskData, "decisions"), join(deskData, "previous-decisions"));
  const replacement = (await advisor.advise(assignment)).decisionId;

  assert.equal(old.id, replacement.id);
  assert.equal(old.assignmentId, replacement.assignmentId);
  assert.deepEqual(old.scope, replacement.scope);
  const disposition = {
    ...assignment, verified: true, outcome: "success", actualTier: "standard",
    native: { taskId: "task-203", threadId: "writer-thread", runId: "writer-run" },
  };
  const ledger = createTypedDecisionLedger(join(deskData, "decisions", "model-tier-advice-v1.sqlite"));
  assert.equal(advisor.recordDisposition({ ...disposition, decisionId: old }), false);
  assert.notEqual(old.token, replacement.token);
  assert.equal(ledger.queryDecisions()[0].outcome_at, null);
  assert.equal(advisor.recordDisposition({ ...disposition, decisionId: replacement }), true);
  assert.equal(ledger.queryDecisions()[0].outcome_ok, 1);
  const prior = createTypedDecisionLedger(join(deskData, "previous-decisions", "model-tier-advice-v1.sqlite"));
  assert.equal(prior.queryDecisions()[0].outcome_at, null);
});

test("production typed arm expires, disarms and stays spent after an upstream failure", async t => {
  const clock = t.mock.method(performance, "now", () => 1000);
  const callerToken = randomBytes(24).toString("base64url");
  const assignmentId = "fixture-one-attempt";
  let calls = 0;
  const arm = () => createProductionModelTierHostBinding({
    callerToken, assignmentId, expiresAt: Date.now() + 1_000,
  }, async () => {
    calls++;
    throw new Error("synthetic unavailable");
  });
  const scope = {
    environmentId: "934455b2-2867-4221-8734-2365fb68eec4",
    projectId: "e450c6c4-11ea-48d8-a11e-1aacf1bae809", workflow: "model-tier-advice/v1", rubric: "model_tier_advice_v1",
  };
  const invoke = (binding, deadline) =>
    binding.frontend({ call: binding.dispatch }).invoke("fixture-invocation", task, deadline, assignmentId, scope);

  const expired = arm();
  clock.mock.mockImplementation(() => 3000);
  assert.equal(await invoke(expired, 4000), undefined);

  const disarmed = arm();
  disarmed.disarm();
  assert.equal(await invoke(disarmed, 4000), undefined);
  assert.equal(calls, 0);

  const spent = arm();
  assert.equal(await invoke(spent, 4000), undefined);
  assert.equal(await invoke(spent, 4000), undefined);
  assert.equal(calls, 1);
});

test("a claimed production typed request survives the pre-claim expiry and the former 8s wait", async t => {
  const clock = t.mock.method(performance, "now", () => 1000);
  const callerToken = randomBytes(24).toString("base64url");
  const assignmentId = "fixture-delayed-claim";
  const scope = {
    environmentId: "934455b2-2867-4221-8734-2365fb68eec4",
    projectId: "e450c6c4-11ea-48d8-a11e-1aacf1bae809",
    workflow: "model-tier-advice/v1", rubric: "model_tier_advice_v1",
  };
  for (const disconnect of [false, true]) {
    clock.mock.mockImplementation(() => 1000);
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const binding = createProductionModelTierHostBinding({ callerToken, assignmentId, expiresAt: Date.now() + 1000 },
      async (_method, _path, _input, signal) => {
        started.resolve(signal);
        await finish.promise;
        signal.throwIfAborted();
        return { body: [tierBody(tierAnswer)], cancel() {} };
      });
    const frontend = binding.frontend({ call(operation, invocationId, timeout, signal) {
      assert.equal(operation, modelTierHostOperation);
      assert.equal(timeout, null);
      assert.equal(signal, controller.signal);
      return binding.dispatch(operation, invocationId);
    } });
    const result = frontend.invoke("fixture-invocation", task, controller.signal, assignmentId, scope);
    const upstreamSignal = await Promise.race([started.promise, result.then(() => assert.fail("upstream was never claimed"))]);
    clock.mock.mockImplementation(() => 12000);
    assert.equal(upstreamSignal.aborted, false);
    if (disconnect) controller.abort();
    assert.equal(upstreamSignal.aborted, disconnect);
    finish.resolve();
    const evidence = await result;
    if (disconnect) assert.equal(evidence, undefined);
    else assert.equal(evidence?.choice, tierAnswer.choice);
    assert.equal(await frontend.invoke("later-invocation", task, controller.signal, assignmentId, scope), undefined);
  }
});
