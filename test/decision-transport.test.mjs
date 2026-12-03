import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDecisionRouter } from "../lib/decision-router.mjs";
import { createGoModelDecisionClient } from "../lib/decision-transport.mjs";
import { createGoModelBoundary } from "../lib/gomodel-boundary.mjs";

const decisionToken = "synthetic-decision-ingress-fixture";
const deskToken = "synthetic-desk-ingress-fixture";
const question = { name: "urgent", type: "predicate", instructions: "Is the synthetic ticket urgent?" };
const spec = { question, minConfidence: 0.75, trueAction: "prioritize", falseAction: "normal", fallbackAction: "triage" };
const input = "Fixture ticket";
const model = "shepherd/decision";
const request = { method: "POST", path: "/v1/decisions", body: { model, input, questions: [question] } };
const predicate = { name: "urgent", type: "predicate", probability: 0.9 };
const jsonHeaders = { "Content-Type": "application/json" };
const fallback = reason => ({ source: "fallback", action: "triage", confidence: 0, costUsd: null, reason, model, question });

function ingressFile(t, value = decisionToken + "\n") {
  const directory = mkdtempSync(join(tmpdir(), "decision-transport-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "decision-ingress");
  writeFileSync(path, value, { mode: 0o600 });
  return path;
}

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  return "http://127.0.0.1:" + server.address().port;
}

test("injects a single exact POST into the shipped boundary with only its assigned Decisions bearer", async t => {
  const wire = [];
  const accepted = [];
  const boundary = createGoModelBoundary({
    deskToken, attribution: { project: "fixture" }, deskProject: "fixture",
    readUsage: () => assert.fail("Unexpected Desk usage"),
    decision: { token: decisionToken, invoke: observed => {
      accepted.push(observed);
      const answer = accepted.length === 1 ? { ...predicate, action: "not-a-local-action" }
        : { name: question.name, type: "refusal", reason: "private refusal fixture" };
      return { status: 200, body: { answers: [answer], usage: { input_tokens: 7, output_tokens: 3 }, extra: decisionToken } };
    } },
  });
  const origin = await listen(t, (req, res) => {
    wire.push({ method: req.method, path: req.url, type: req.headers["content-type"],
      authorization: req.headersDistinct.authorization,
      userPath: req.headers["x-gomodel-user-path"], labels: req.headers["x-gomodel-labels"] });
    void boundary(req, res);
  });
  const decisionIngressFile = ingressFile(t, deskToken);
  const client = createGoModelDecisionClient({ origin, decisionIngressFile });
  const route = createDecisionRouter({ ...spec, maxInputChars: 6, rules: [
    { id: "rule", action: "normal", matches: text => text === "rule" },
  ] }, client);
  assert.equal((await route("rule")).source, "rule");
  assert.equal(wire.length, 0);
  assert.deepEqual(await route("blue🎫tail"), fallback("client-unavailable"));
  assert.deepEqual(accepted, []);

  writeFileSync(decisionIngressFile, decisionToken + "\n");
  chmodSync(decisionIngressFile, 0o400);
  assert.deepEqual(await route("blue🎫tail"), {
    source: "gomodel", action: "prioritize", confidence: 0.9, costUsd: null, model, question,
    answer: predicate, inputTokens: 7, outputTokens: 3,
  });
  assert.deepEqual(await route("blue🎫tail"), fallback("client-unavailable"));
  assert.deepEqual(wire, [deskToken, decisionToken, decisionToken].map(token => ({
    method: "POST", path: "/v1/decisions", type: "application/json", authorization: ["Bearer " + token],
    userPath: undefined, labels: undefined,
  })));
  const expected = { body: { model, input: "blue🎫", questions: [question] }, headers: {
    "X-GoModel-User-Path": "/projects/fixture/roles/decision-router",
    "X-GoModel-Labels": "project:fixture,role:decision-router,provider:opencode-decisions,vmodel:shepherd/decision",
  } };
  assert.deepEqual(accepted, [expected, expected]);
});

test("fails closed before sending for absent configuration, unsafe credential files and off-contract requests", async t => {
  let calls = 0;
  const origin = await listen(t, (req, res) => { calls++; req.resume(); res.writeHead(500).end(); });
  const decisionIngressFile = ingressFile(t);
  for (const settings of [
    {}, { decisionIngressFile }, { origin }, { origin, decisionIngressFile: "decision-ingress" },
    ...["http://localhost:8080", "http://127.0.0.2:8080", "https://127.0.0.1:8080", "http://127.0.0.1:80",
      origin + "/v1", origin + "/?mode=diagnostic", origin + "/#fixture", origin.replace("//", "//fixture@")]
      .map(origin => ({ origin, decisionIngressFile })),
  ]) assert.throws(() => createGoModelDecisionClient(settings), TypeError);

  const symlink = decisionIngressFile + "-symlink";
  symlinkSync(decisionIngressFile, symlink);
  for (const path of [decisionIngressFile + "-missing", symlink]) {
    const route = createDecisionRouter(spec, createGoModelDecisionClient({ origin, decisionIngressFile: path }));
    assert.deepEqual(await route(input), fallback("client-unavailable"));
  }
  const client = createGoModelDecisionClient({ origin, decisionIngressFile });
  const route = createDecisionRouter(spec, client);
  const hardlink = decisionIngressFile + "-hardlink";
  linkSync(decisionIngressFile, hardlink);
  assert.deepEqual(await route(input), fallback("client-unavailable"));
  rmSync(hardlink);
  chmodSync(decisionIngressFile, 0o644);
  assert.deepEqual(await route(input), fallback("client-unavailable"));
  chmodSync(decisionIngressFile, 0o600);
  for (const invalid of [decisionToken + " \n", decisionToken + "\n\n", "x".repeat(130)]) {
    writeFileSync(decisionIngressFile, invalid);
    assert.deepEqual(await route(input), fallback("client-unavailable"));
  }
  writeFileSync(decisionIngressFile, decisionToken);

  const active = new AbortController().signal;
  const failure = { message: "Decisions transport unavailable" };
  for (const invalid of [
    { method: "GET" }, { path: "/v1/decisions/" }, { path: "/v1/decisions?x=1" }, { path: "/usage" },
    ...[
      { model: "shepherd/worker" }, { input: [{ type: "image" }] }, { input: "\u0000".repeat(11_000) },
      { questions: [question, question] }, { questions: [{ ...question, type: "choice" }] },
      { questions: [{ ...question, type: "score" }] }, { metadata: { project: "other" } },
    ].map(overrides => ({ body: { ...request.body, ...overrides } })),
  ]) await assert.rejects(client({ ...request, ...invalid }, active), failure);
  await assert.rejects(client(request), failure);
  await assert.rejects(client(request, AbortSignal.abort(new Error("private abort reason"))), failure);
  assert.equal(calls, 0);
});

test("drops non-200 response content and never follows a redirect or retries", async t => {
  let redirected = 0;
  const redirectOrigin = await listen(t, (req, res) => { redirected++; req.resume(); res.end(); });
  const requests = [];
  const origin = await listen(t, (req, res) => {
    req.resume();
    requests.push(req.url);
    res.writeHead(requests.length === 1 ? 307 : 503, { ...jsonHeaders, Location: redirectOrigin + request.path });
    res.end(JSON.stringify({ error: decisionToken }));
  });
  const decisionIngressFile = ingressFile(t);
  const client = createGoModelDecisionClient({ origin, decisionIngressFile });
  assert.deepEqual(await client(request, new AbortController().signal), { status: 307, body: null });
  assert.deepEqual(await createDecisionRouter(spec, client)(input), fallback("client-unavailable"));
  assert.deepEqual(requests, [request.path, request.path]);
  assert.equal(redirected, 0);
});

test("bounds JSON by declared and actual bytes and rejects unreadable responses", { timeout: 8_000 }, async t => {
  const valid = JSON.stringify({ answers: [predicate] });
  const limit = 65_536;
  let send, closed;
  const origin = await listen(t, (req, res) => {
    req.resume();
    closed = once(res, "close");
    send(res);
  });
  const client = createGoModelDecisionClient({ origin, decisionIngressFile: ingressFile(t) });
  const route = createDecisionRouter({ ...spec, timeoutMs: 2_000 }, client);
  send = res => res.writeHead(200, { "Content-Type": "Application/JSON; charset=utf-8" }).end(valid.padEnd(limit));
  assert.equal((await route(input)).source, "gomodel");
  await closed;

  for (const [label, respond] of [
    ["declared oversize", res => res.writeHead(200, { ...jsonHeaders, "Content-Length": limit + 1 }).flushHeaders()],
    ["chunked oversize", res => res.writeHead(200, jsonHeaders).write(valid.padEnd(limit + 1))],
    ["malformed JSON", res => res.writeHead(200, jsonHeaders).end(`{"private":"${decisionToken}`)],
    ["invalid UTF-8 in otherwise valid JSON", res => res.writeHead(200, jsonHeaders).end(Buffer.concat([
      Buffer.from(valid.slice(0, -1) + ',"private":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ]))],
    ["wrong content type", res => res.writeHead(200, { "Content-Type": "text/plain" }).end(valid)],
    ["unexpected encoding", res => res.writeHead(200, { ...jsonHeaders, "Content-Encoding": "gzip" }).end(valid)],
  ]) {
    send = respond;
    assert.deepEqual(await route(input), fallback("invalid-response"), label);
    await closed;
  }
});

test("the router deadline aborts the socket before headers and during a partial response", { timeout: 6_000 }, async t => {
  for (const sendHeaders of [false, true]) {
    await t.test(sendHeaders ? "partial response" : "no response headers", { timeout: 3_000 }, async t => {
      let calls = 0;
      const closed = Promise.withResolvers();
      const origin = await listen(t, (req, res) => {
        calls++;
        req.resume();
        res.once("close", () => closed.resolve(res.writableFinished));
        if (sendHeaders) res.writeHead(200, jsonHeaders).write('{"answers":[');
      });
      const client = createGoModelDecisionClient({ origin, decisionIngressFile: ingressFile(t) });
      const route = createDecisionRouter({ ...spec, timeoutMs: 500 }, client);
      assert.deepEqual(await route(input), fallback("timeout"));
      assert.equal(calls, 1);
      assert.equal(await closed.promise, false);
    });
  }
});

test("explicit caller cancellation closes a pending response and hides the abort reason", { timeout: 3_000 }, async t => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const origin = await listen(t, (req, res) => {
    req.resume();
    res.once("close", () => closed.resolve(res.writableFinished));
    res.writeHead(200, jsonHeaders).write('{"answers":[');
    started.resolve();
  });
  const client = createGoModelDecisionClient({ origin, decisionIngressFile: ingressFile(t) });
  const controller = new AbortController();
  const pending = client(request, controller.signal);
  await started.promise;
  controller.abort(new Error("private cancellation fixture"));
  await assert.rejects(pending, { message: "Decisions transport unavailable" });
  assert.equal(await closed.promise, false);
});

test("the transport has a full-read deadline even while the caller signal stays live", { timeout: 3_000 }, async t => {
  const nativeTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => {
    assert.equal(ms, 8_000);
    return nativeTimeout(500);
  });
  const closed = Promise.withResolvers();
  const origin = await listen(t, (req, res) => {
    req.resume();
    res.once("close", () => closed.resolve(res.writableFinished));
    res.writeHead(200, jsonHeaders).write('{"answers":[');
  });
  const client = createGoModelDecisionClient({ origin, decisionIngressFile: ingressFile(t) });
  const callerSignal = new AbortController().signal;
  await assert.rejects(client(request, callerSignal), { message: "Decisions transport unavailable" });
  assert.equal(await closed.promise, false);
  assert.equal(callerSignal.aborted, false);
});
