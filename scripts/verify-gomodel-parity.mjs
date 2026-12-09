#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createGoModelBoundary, decisionsRoute, nativeUsagePath, usageWindowDays } from "../lib/gomodel-boundary.mjs";
import { buildAttributionHeaders, TAGGING_HEADER, USER_PATH_HEADER, VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";
import { codexBasePath, systemOneRoute } from "../lib/gomodel-egress-relay.mjs";
import { GOMODEL_BINARY_SHA256 } from "../lib/gomodel-release.mjs";
import {
  codexFixture, codexFixtureBearer, codexFixtureEvents, codexFixtureProvider, codexFixtureUsage, readCodexFixtureRequest,
} from "./gomodel-codex-qualification-fixture.mjs";
import {
  openLoopback, qualifyThenRemoveScratch, readFixtureJson, requestLoopbackJson, startQualification, stopQualification,
} from "./gomodel-qualification-runtime.mjs";

// Run with --synthetic, an external TMPDIR, and GOMODEL_QUALIFICATION_BINARY set to the GoModel executable pinned in lib/gomodel-release.mjs.
const script = fileURLToPath(import.meta.url);
const binarySha = GOMODEL_BINARY_SHA256;
const providerPath = "/v1/messages";
const gatewayPath = "/p/anthropic" + providerPath;
const model = "fixture-model";
const anthropicAttribution = buildAttributionHeaders({ project: "fixture-claude", role: "writer", provider: "claudeAgent" });
const providerKey = "synthetic-anthropic-placeholder";
const master = "synthetic-parity-master";
const headers = {
  "content-type": "application/json",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "prompt-caching-2024-07-31",
};
const answer = "Synthetic café.";
const bufferedUsage = {
  create: {
    input_tokens: 7, output_tokens: 3, cache_creation_input_tokens: 48, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 48, ephemeral_1h_input_tokens: 0 },
  },
  read: { input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 48 },
};
const checks = ["create", "read", "stream"];
const streamStartUsage = { input_tokens: 9, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 48 };
const streamFinalUsage = { output_tokens: 3 };
const codexRequest = {
  model: codexFixture.selectedModel, input: "incremental", instructions: "Synthetic instructions.", stream: true, store: false,
};
const decisionProvider = "opencode-decisions";
const decisionModel = "gpt-6-luna-decision";
const decisionProviderKey = "synthetic-jev-placeholder";
const decisionProject = "fixture-decisions";
const deskScope = `/projects/${decisionProject}`;
const decisionScope = deskScope + "/roles/decision-router";
const decisionLabels = [
  `project:${decisionProject}`, `provider:${decisionProvider}`, "role:decision-router", `vmodel:${VIRTUAL_MODELS.decision}`,
];
const decisionQuestion = { name: "urgent", type: "predicate", instructions: "Is this ticket urgent?" };
const decisionRequest = { model: VIRTUAL_MODELS.decision, input: "Synthetic urgent ticket.", questions: [decisionQuestion] };
const outOfRangeInput = "Synthetic out-of-range control.";
const outOfRangeProbability = 1.25;
const rejectionMarker = "synthetic-private-upstream-detail";
const decisionAnswer = { name: "urgent", type: "predicate", probability: 0.75 };
const decisionTokens = { input_tokens: 9, output_tokens: 3, total_tokens: 12 };
const usageBreakdown = "/admin/usage/breakdown";
const decisionBreakdown = usageBreakdown + "?" + new URLSearchParams({
  rows: "user_path", columns: "label", metric: "requests", cache_mode: "all",
  endpoint: decisionsRoute, provider: decisionProvider, model: decisionModel,
});
const usageFile = "fixture.sqlite";

function fixtureRequest(check) {
  return {
    model, max_tokens: 16, stream: check === "stream",
    system: [{ type: "text", text: "Keep this synthetic prefix fixed.", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: check }],
  };
}

function messageId(check) {
  return "msg_fixture_" + check;
}

function message(check, fields) {
  return { id: messageId(check), type: "message", role: "assistant", model, ...fields };
}

function bufferedReply(check) {
  return message(check, { content: [{ type: "text", text: answer }], stop_reason: "end_turn", stop_sequence: null,
    usage: bufferedUsage[check] });
}

function event(type, fields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

// The provider withholds the tail until the client sees this text delta.
const firstFrames = Buffer.from(
  event("message_start", { message: message("stream", { content: [], stop_reason: null, stop_sequence: null,
    usage: streamStartUsage }) }) +
  event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer } }),
);
const lastFrames = Buffer.from(
  event("content_block_stop", { index: 0 }) +
  event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: streamFinalUsage }) +
  event("message_stop"),
);
const codexEvents = codexFixtureEvents();
const codexFirstFrames = Buffer.from(codexEvents.created + codexEvents.delta);
// Match the completed envelope, its wire usage and exactly one terminal marker.
const codexFinalFrames = Buffer.from(codexEvents.complete + "data: [DONE]\n\n");

async function listenFixture(serve) {
  const server = createServer((req, res) => {
    void serve(req, res).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(502).end();
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return closed;
    },
  };
}

export async function createAnthropicParityFixture() {
  const calls = [];
  let requests = 0;
  let finishStream;

  async function serve(req, res) {
    requests++;
    assert.equal(req.method, "POST");
    assert.equal(req.url, providerPath);
    assert.equal(req.headers["x-api-key"], providerKey);
    assert.equal(req.headers.authorization, undefined);
    for (const [name, value] of Object.entries(headers)) assert.equal(req.headers[name], value);
    const body = await readFixtureJson(req);
    const check = body?.messages?.[0]?.content;
    assert.ok(checks.includes(check));
    assert.deepEqual(body, fixtureRequest(check));
    calls.push(check);

    if (check !== "stream") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(bufferedReply(check)));
      return;
    }
    const tail = Promise.withResolvers();
    finishStream = tail.resolve;
    res.once("close", tail.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(firstFrames);
    await tail.promise;
    finishStream = undefined;
    if (!res.destroyed) res.end(lastFrames);
  }

  const fixture = await listenFixture(serve);
  return {
    direct: { origin: fixture.origin, headers: { "x-api-key": providerKey } },
    calls,
    get requests() { return requests; },
    releaseTail() {
      assert.ok(finishStream, "the provider must still be waiting to finish the stream");
      finishStream();
    },
    close: fixture.close,
  };
}

function cacheTokens(usage) {
  const tokens = {};
  for (const field of ["cache_creation_input_tokens", "cache_read_input_tokens"]) {
    const count = usage[field] ?? null;
    assert.ok(count === null || (Number.isSafeInteger(count) && count >= 0));
    tokens[field] = count;
  }
  return tokens;
}

async function checkedTranscript(response, first, last, releaseTail) {
  const transcript = Buffer.concat([first, last]);
  let size = 0;
  let released = false;
  const chunks = [];
  for await (const chunk of response) {
    size += chunk.length;
    assert.ok(size <= transcript.length);
    chunks.push(chunk);
    if (!released && size >= first.length) {
      assert.equal(size, first.length, "completion must still be withheld");
      assert.ok(Buffer.concat(chunks, size).equals(first));
      releaseTail();
      released = true;
    }
  }
  const actual = Buffer.concat(chunks, size);
  assert.ok(response.complete && released && actual.equals(transcript), "the full SSE transcript must survive");
  return actual;
}

async function checkedStream(response, releaseTail) {
  const actual = await checkedTranscript(response, firstFrames, lastFrames, releaseTail);
  // The first frame is the verified message_start event, which carries the cache fields.
  const start = JSON.parse(actual.toString("utf8").split("\n", 2)[1].slice("data: ".length));
  return { ...cacheTokens(start.message.usage), delta_before_completion: true };
}

export async function compareAnthropicParity(fixture, gateway) {
  const evidence = { create: {}, read: {}, stream: {} };
  for (const [leg, client, path] of [["direct", fixture.direct, providerPath], ["gateway", gateway, gatewayPath]]) {
    for (const check of checks) {
      const stream = check === "stream";
      try {
        const response = await openLoopback(client.origin + path, {
          method: "POST", headers: { ...headers, ...client.headers }, body: fixtureRequest(check),
          signal: AbortSignal.timeout(4000),
        });
        try {
          assert.equal(response.statusCode, 200);
          assert.equal(response.headers["content-type"]?.split(";", 1)[0],
            stream ? "text/event-stream" : "application/json");
          if (stream) {
            evidence[check][leg] = await checkedStream(response, fixture.releaseTail);
          } else {
            const body = await readFixtureJson(response);
            assert.deepEqual(body, bufferedReply(check));
            evidence[check][leg] = cacheTokens(body.usage);
          }
        } finally {
          response.destroy();
        }
      } catch {
        return { status: "fail", leg, check };
      }
    }
  }
  if (fixture.calls.join(",") !== [...checks, ...checks].join(",")) return { status: "fail", check: "upstream-calls" };
  return { status: "pass", checks: evidence };
}

export async function checkAnthropicUsage(state) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(state, usageFile), { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT provider_id, user_path, provider_name, model, labels, cache_type, billable,
               input_tokens, output_tokens, total_tokens,
               json_extract(raw_data, '$.cache_creation_input_tokens') AS cache_creation_input_tokens,
               json_extract(raw_data, '$.cache_read_input_tokens') AS cache_read_input_tokens
        FROM usage WHERE endpoint = ? LIMIT ?
      `).all(gatewayPath, checks.length + 1);
      assert.equal(rows.length, checks.length);
      const byId = new Map(rows.map(({ provider_id, ...fields }) => [provider_id, fields]));
      const scope = anthropicAttribution[USER_PATH_HEADER];
      const labels = anthropicAttribution[TAGGING_HEADER].split(",").sort();
      const turns = {};
      const totals = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
      for (const check of checks) {
        const row = byId.get(messageId(check));
        assert.ok(row);
        const wire = bufferedUsage[check] ?? { ...streamStartUsage, ...streamFinalUsage };
        const { user_path, provider_name, model: recordedModel, labels: recordedLabels,
          cache_type, billable, ...counts } = row;
        assert.equal(user_path, scope);
        assert.equal(provider_name, "anthropic");
        assert.equal(recordedModel, model);
        assert.deepEqual(JSON.parse(recordedLabels).sort(), labels);
        assert.equal(cache_type, null);
        assert.equal(billable, 0);
        // The pinned GoModel stores base input and output totals here, with positive
        // provider cache counts in raw_data. Wire presence is checked separately.
        assert.deepEqual(counts, {
          input_tokens: wire.input_tokens,
          output_tokens: wire.output_tokens,
          total_tokens: wire.input_tokens + wire.output_tokens,
          cache_creation_input_tokens: wire.cache_creation_input_tokens || null,
          cache_read_input_tokens: wire.cache_read_input_tokens || null,
        });
        turns[check] = counts;
        for (const field of Object.keys(totals)) totals[field] += counts[field];
      }
      return { status: "pass", usage: { endpoint: gatewayPath, user_path: scope, provider_name: "anthropic", model,
        labels, requests: rows.length, ...totals, turns } };
    } finally {
      db.close();
    }
  } catch {
    return { status: "fail", leg: "gateway", check: "anthropic-usage" };
  }
}

async function createCodexParityFixture(placeholder) {
  let finishStream;
  let calls = 0;
  const fixture = await listenFixture(async (req, res) => {
    calls++;
    assert.equal(calls, 1);
    const request = await readCodexFixtureRequest(req, placeholder);
    assert.equal(request?.sessionId, undefined);
    assert.deepEqual(request?.body, {
      model: codexFixture.model, instructions: codexRequest.instructions, stream: true, store: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: codexRequest.input }] }],
    });
    const tail = Promise.withResolvers();
    finishStream = tail.resolve;
    res.once("close", tail.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(codexFirstFrames);
    await tail.promise;
    finishStream = undefined;
    // The pinned gateway supplies the final [DONE] after upstream EOF.
    if (!res.destroyed) res.end(codexEvents.complete);
  });
  return {
    ...fixture,
    get calls() { return calls; },
    releaseTail() {
      assert.ok(finishStream, "the provider must still be waiting to finish the stream");
      finishStream();
    },
  };
}

export async function compareCodexParity(fixture, gateway) {
  try {
    const response = await openLoopback(gateway.origin + codexFixture.route, {
      method: "POST", headers: gateway.headers, body: codexRequest, signal: AbortSignal.timeout(4000),
    });
    try {
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"]?.split(";", 1)[0], "text/event-stream");
      await checkedTranscript(response, codexFirstFrames, codexFinalFrames, fixture.releaseTail);
      assert.equal(fixture.calls, 1);
      return { status: "pass", stream: { delta_before_completion: true, done_events: 1, response_usage: codexFixtureUsage } };
    } finally {
      response.destroy();
    }
  } catch {
    return { status: "fail", leg: "gateway", check: "codex-stream" };
  }
}

export async function checkCodexUsage(state) {
  try {
    // A fresh store receives one Responses call. Read after graceful shutdown
    // flushes usage, and validate scope/model on the stored row itself.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(state, usageFile), { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT user_path, provider_name, model, input_tokens, output_tokens, total_tokens
        FROM usage WHERE endpoint = ? LIMIT 2
      `).all(codexFixture.route);
      assert.equal(rows.length, 1);
      const usage = { ...rows[0] };
      assert.deepEqual(usage, { user_path: codexFixture.userPath, provider_name: codexFixture.provider,
        model: codexFixture.model, ...codexFixtureUsage });
      return { status: "pass", usage: { requests: rows.length, ...usage } };
    } finally {
      db.close();
    }
  } catch {
    return { status: "fail", leg: "gateway", check: "codex-usage" };
  }
}

async function createDecisionParityFixture() {
  let calls = 0;
  const fixture = await listenFixture(async (req, res) => {
    const input = [decisionRequest.input, outOfRangeInput][calls++];
    assert.ok(input);
    assert.equal(req.method, "POST");
    assert.equal(req.url, systemOneRoute);
    assert.deepEqual(req.headersDistinct.authorization, ["Bearer " + decisionProviderKey]);
    assert.equal(req.headers["content-type"]?.split(";", 1)[0], "application/json");
    assert.equal(req.headers[USER_PATH_HEADER.toLowerCase()], undefined);
    assert.equal(req.headers[TAGGING_HEADER.toLowerCase()], undefined);
    assert.deepEqual(await readFixtureJson(req), {
      model: decisionModel, state: input,
      questions: { urgent: { type: "noul", instructions: decisionQuestion.instructions } },
    });

    const valid = input === decisionRequest.input;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      model: valid ? decisionModel : rejectionMarker,
      answers: { urgent: { type: "noul", noul: valid ? decisionAnswer.probability : outOfRangeProbability } },
      usage: { input_tokens: decisionTokens.input_tokens, output_tokens: decisionTokens.output_tokens },
    }));
  });
  return { ...fixture, get calls() { return calls; } };
}

export async function checkDecisionUsage(origin, admin, waitMs = 4500) {
  // Read after the successful call and before the rejection probe. Native
  // GoModel can account for a response even if the boundary later rejects it.
  try {
    const deadline = performance.now() + waitMs;
    let rows, columns, cells;
    while (true) {
      const { status, body } = await requestLoopbackJson(origin + decisionBreakdown, { headers: admin });
      assert.equal(status, 200);
      assert.equal(body.row_dimension, "user_path");
      assert.equal(body.column_dimension, "label");
      ({ rows, columns, cells } = body);
      if (rows.length || columns.length || cells.length) break;
      assert.ok(performance.now() < deadline, "usage flush deadline");
      await pause(80);
    }
    assert.deepEqual(rows, [{ key: decisionScope }]);
    assert.deepEqual(columns.map(({ key }) => key).sort(), decisionLabels);
    const counts = { requests: 1, ...decisionTokens };
    // Each label represents the same request. Do not add the cells together.
    const totals = cells.map(({ row, column, requests, input_tokens, output_tokens, total_tokens }) =>
      ({ row, column, requests, input_tokens, output_tokens, total_tokens })).sort((a, b) => a.column - b.column);
    assert.deepEqual(totals, columns.map((_label, column) => ({ row: 0, column, ...counts })));
    return { status: "pass", usage: { source: usageBreakdown, user_path: decisionScope, provider_name: decisionProvider,
      model: decisionModel, labels: decisionLabels, ...counts } };
  } catch {
    return { status: "fail", leg: "gateway", check: "decisions-usage" };
  }
}

async function issueFixtureKey(origin, admin, spec) {
  const desired = { dashboard_access: false, passthrough_access: false, ...spec };
  const { status, body } = await requestLoopbackJson(origin + "/admin/auth-keys", {
    headers: admin, method: "POST", body: desired,
  });
  assert.ok(status === 201 && typeof body?.value === "string" && body.value.length);
  assert.notEqual(body.dashboard_access, true);
  assert.equal(body.passthrough_access ?? false, desired.passthrough_access);
  if (desired.allowed_models) assert.deepEqual(body.allowed_models, desired.allowed_models);
  if (desired.user_path) assert.equal(body.user_path, desired.user_path);
  return { authorization: "Bearer " + body.value };
}

export async function checkManagedKeyBoundary(origin, keys) {
  let check = "managed-key-admin";
  try {
    const admin = {};
    for (const name of ["anthropic", "codex", "decisions"]) {
      const { status } = await requestLoopbackJson(origin + decisionBreakdown, { headers: keys[name] });
      assert.ok(status === 401 || status === 403);
      admin[name] = status;
    }

    check = "managed-key-passthrough";
    const passthrough = {};
    for (const name of ["codex", "decisions"]) {
      const { status } = await requestLoopbackJson(origin + gatewayPath, {
        method: "POST", headers: { ...headers, ...keys[name] }, body: fixtureRequest("create"),
      });
      assert.equal(status, 403);
      passthrough[name] = status;
    }

    check = "managed-decision-model";
    const path = "/v1/chat/completions";
    const chatModel = "anthropic/" + model;
    const { status, body } = await requestLoopbackJson(origin + path, {
      method: "POST", headers: { "content-type": "application/json", ...keys.decisions },
      body: { model: chatModel, messages: [{ role: "user", content: "Synthetic chat control." }] },
    });
    assert.equal(status, 400);
    const code = "model_access_denied";
    assert.equal(body?.error?.code, code);
    return { status: "pass", evidence: {
      admin_breakdown: { path: usageBreakdown, statuses: admin },
      anthropic_passthrough: { path: gatewayPath, statuses: passthrough },
      decision_chat: { path, model: chatModel, status, code },
    } };
  } catch {
    return { status: "fail", leg: "gateway", check };
  }
}

async function compareDecisionParity(fixture, origin, admin, decisionKey) {
  let check = "desk-key";
  let boundary;
  try {
    const deskKey = await issueFixtureKey(origin, admin, { name: "fixture-desk-usage", user_path: deskScope });
    const token = "synthetic-parity-decision-ingress";
    const deskToken = "synthetic-parity-desk-ingress";
    const scopeHeaders = {
      "content-type": "application/json",
      [USER_PATH_HEADER]: "/projects/fixture-spoof/roles/owner", [TAGGING_HEADER]: "project:fixture-spoof,role:owner",
    };
    const decisionHeaders = { ...scopeHeaders, authorization: "Bearer " + token };
    const deskHeaders = { ...scopeHeaders, authorization: "Bearer " + deskToken };
    let usageReads = 0, decisionInvoked = false;
    let native, outcome;
    boundary = await listenFixture(createGoModelBoundary({
      deskToken, deskProject: decisionProject, attribution: { project: decisionProject },
      readUsage(days) {
        usageReads++;
        return requestLoopbackJson(origin + nativeUsagePath(days), { headers: deskKey });
      },
      decision: {
        token,
        async invoke({ body, headers }) {
          decisionInvoked = true;
          native = await requestLoopbackJson(origin + decisionsRoute, {
            method: "POST", body, headers: {
              ...headers, "content-type": "application/json", ...decisionKey,
            },
          });
          return native;
        },
        observe(value) { outcome = value; },
      },
    }));
    const decide = input => requestLoopbackJson(boundary.origin + decisionsRoute, {
      method: "POST", body: { ...decisionRequest, input }, headers: decisionHeaders,
    });

    check = "public-key-boundary";
    const denied = { status: 403, body: { error: "denied" } };
    const decisionDenials = {};
    for (const path of ["/usage", ...usageWindowDays.map(days => `/usage?days=${days}`),
      nativeUsagePath(), usageBreakdown, "/admin/auth-keys"]) {
      const result = await requestLoopbackJson(boundary.origin + path, { headers: decisionHeaders });
      assert.deepEqual(result, denied);
      decisionDenials[path] = result.status;
    }
    const deskDecision = await requestLoopbackJson(boundary.origin + decisionsRoute, {
      method: "POST", body: decisionRequest, headers: deskHeaders,
    });
    assert.deepEqual(deskDecision, denied);
    assert.equal(usageReads, 0);
    assert.equal(decisionInvoked, false);

    check = "decisions-predicate";
    const accepted = await decide(decisionRequest.input);
    assert.equal(accepted.status, 200);
    assert.equal(outcome, "accepted");
    assert.equal(accepted.body.model, decisionModel);
    assert.deepEqual(accepted.body.answers, [decisionAnswer]);
    const { input_tokens, output_tokens, total_tokens } = accepted.body.usage;
    assert.deepEqual({ input_tokens, output_tokens, total_tokens }, decisionTokens);
    assert.equal(fixture.calls, 1);
    const accounted = await checkDecisionUsage(origin, admin);
    if (accounted.status !== "pass") return accounted;

    check = "desk-usage-scope";
    const desk = await requestLoopbackJson(boundary.origin + "/usage", { headers: deskHeaders });
    assert.deepEqual(desk, { status: 200, body: { scope: deskScope, requests: 1 } });
    assert.equal(usageReads, 1);

    check = "decisions-rejection";
    const rejected = await decide(outOfRangeInput);
    assert.equal(native.status, 200);
    assert.equal(native.body.model, rejectionMarker);
    assert.deepEqual(native.body.answers, [{ ...decisionAnswer, probability: outOfRangeProbability }]);
    assert.equal(outcome, "predicate_rejected");
    assert.deepEqual(rejected, { status: 502, body: { error: "decision unavailable" } });
    assert.equal(fixture.calls, 2);
    return {
      status: "pass",
      evidence: {
        system_one_path: systemOneRoute, model: decisionModel, predicate: decisionAnswer, response_usage: decisionTokens,
        native_usage: accounted.usage, out_of_range: { native_status: native.status, boundary_status: rejected.status },
      },
      access: {
        decision_token_denials: decisionDenials, desk_token_decisions_status: deskDecision.status,
        desk_usage: { status: desk.status, scope: desk.body.scope, requests: desk.body.requests },
      },
    };
  } catch {
    return { status: "fail", leg: "gateway", check };
  } finally {
    await boundary?.close();
  }
}

async function exerciseInNamespace(state, binary) {
  assert.ok(process.pid === 1 && process.connected);
  const ip = (...args) => execFileSync("/usr/bin/ip", args, { encoding: "utf8", timeout: 2000 });
  const links = JSON.parse(ip("-j", "link", "show"));
  assert.ok(links.length === 1 && links[0].ifname === "lo");
  ip("link", "set", "lo", "up");
  process.umask(0o077);

  const port = "18080";
  const origin = "http://127.0.0.1:" + port;
  const placeholder = codexFixtureBearer(codexFixture.placeholderAccount);
  const anthropic = await createAnthropicParityFixture();
  let codex, decisions, backend, exited, anthropicResult, codexResult, decisionResult, managedResult;
  try {
    codex = await createCodexParityFixture(placeholder);
    decisions = await createDecisionParityFixture();
    await writeFile(join(state, "config.yaml"), JSON.stringify({
      server: { port, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
        user_path_header: USER_PATH_HEADER,
        enable_passthrough_routes: true, enabled_passthrough_providers: ["anthropic"], realtime_enabled: false },
      admin: { endpoints_enabled: true, ui_enabled: false },
      offline: true, resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
      logging: { enabled: false, log_headers: false, log_bodies: false },
      session: { enabled: true, auto_detect: false, builtin_rules: true },
      tagging: { headers: [{ header: TAGGING_HEADER, delimiter: ",", do_not_pass: true }] },
      usage: { enabled: true, flush_interval: 1 },
      storage: { type: "sqlite", sqlite: { path: join(state, usageFile) } },
      providers: {
        anthropic: { type: "anthropic", base_url: anthropic.direct.origin + "/v1",
          api_key: "${ANTHROPIC_API_KEY}", models: [model], models_mode: "allowlist", billable: false },
        [codexFixture.provider]: codexFixtureProvider(codex.origin + codexBasePath),
        [decisionProvider]: { type: "jev", base_url: decisions.origin, api_key: "${DECISION_API_KEY}",
          models: [decisionModel], models_mode: "allowlist", billable: false },
      },
      virtual_models: [{ source: decisionRequest.model, target: decisionProvider + "/" + decisionModel }],
    }), { flag: "wx", mode: 0o600 });
    backend = spawn(binary, [], {
      cwd: state, stdio: "ignore",
      env: { PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state, GOMODEL_OFFLINE: "true",
        GOMODEL_MASTER_KEY: master, ANTHROPIC_API_KEY: providerKey, CHATGPT_API_KEY: placeholder,
        DECISION_API_KEY: decisionProviderKey },
    });
    exited = once(backend, "close").catch(() => [null]);
    const admin = { authorization: "Bearer " + master, "content-type": "application/json" };
    const deadline = performance.now() + 10_000;
    while (true) {
      const verified = await requestLoopbackJson(origin + "/v1/auth/verify", { headers: admin }).catch(() => null);
      if (verified?.status === 200 && verified.body?.method === "master_key") break;
      assert.ok(backend.exitCode === null && !backend.signalCode && performance.now() < deadline);
      await pause(80);
    }
    const keys = {
      anthropic: await issueFixtureKey(origin, admin, {
        name: "fixture-anthropic-parity", allowed_models: ["anthropic/" + model], passthrough_access: true,
      }),
      codex: await issueFixtureKey(origin, admin, {
        name: "fixture-codex-inference", allowed_models: [codexFixture.selectedModel], user_path: codexFixture.userPath,
      }),
      decisions: await issueFixtureKey(origin, admin, {
        name: "fixture-decisions-inference", allowed_models: [decisionRequest.model],
      }),
    };
    anthropicResult = await compareAnthropicParity(anthropic, { origin, headers: { ...keys.anthropic, ...anthropicAttribution } });
    if (anthropicResult.status !== "pass") return anthropicResult;

    codexResult = await compareCodexParity(codex, { origin, headers: {
      "content-type": "application/json", ...keys.codex,
    } });
    if (codexResult.status !== "pass") return codexResult;
    decisionResult = await compareDecisionParity(decisions, origin, admin, keys.decisions);
    if (decisionResult.status !== "pass") return decisionResult;

    managedResult = await checkManagedKeyBoundary(origin, keys);
    if (managedResult.status !== "pass") return managedResult;
    if (anthropic.requests !== 2 * checks.length || codex.calls !== 1 || decisions.calls !== 2) {
      return { status: "fail", leg: "gateway", check: "managed-key-upstream-calls" };
    }
  } finally {
    try {
      await Promise.all([anthropic.close(), codex?.close(), decisions?.close()]);
    } finally {
      if (backend) {
        backend.kill("SIGTERM");
        const [code, signal] = await exited;
        assert.ok(code === 0 && !signal, "clean GoModel teardown");
      }
    }
  }
  const anthropicNative = await checkAnthropicUsage(state);
  if (anthropicNative.status !== "pass") return anthropicNative;
  const codexNative = await checkCodexUsage(state);
  if (codexNative.status !== "pass") return codexNative;
  return { status: "pass", checks: {
    ...anthropicResult.checks, anthropic_native_usage: anthropicNative.usage,
    codex: { ...codexResult.stream, native_usage: codexNative.usage }, decisions: decisionResult.evidence,
    key_boundary: { managed: managedResult.evidence, public_fixture: decisionResult.access },
  } };
}

export async function collectParityResult(state, child, signal = AbortSignal.timeout(25_000)) {
  return qualifyThenRemoveScratch(state, async () => {
    const failure = { status: "fail", check: "fixture-runtime" };
    const [result] = await Promise.race([
      once(child, "message", { signal }), once(child, "exit").then(() => []),
    ]).catch(() => [failure]);
    // An unconfirmed stop rejects and retains state. A confirmed forced stop
    // still fails the check, but its disposable files can now be removed.
    if (child.pid) {
      const forced = await stopQualification(child);
      if (forced || (result && child.exitCode !== 0)) return failure;
    }
    return result ?? { status: "fail", check: "fixture-namespace" };
  });
}

async function runSynthetic(binary) {
  try {
    assert.ok(isAbsolute(binary));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    assert.equal(hash.digest("hex"), binarySha);
  } catch {
    return { status: "fail", check: "pinned-binary" };
  }
  const state = await mkdtemp(join(tmpdir(), "gomodel-parity-"));
  const child = startQualification(["--fork", process.execPath, script, "--fixture-worker", state, binary], {
    env: { PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state }, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return collectParityResult(state, child);
}

if (process.argv[1] === script) {
  const [mode, state, binary] = process.argv.slice(2);
  if (mode === "--fixture-worker" && process.pid === 1 && process.connected) {
    const result = await exerciseInNamespace(state, binary).catch(() => ({ status: "fail", check: "fixture-gateway" }));
    process.send(result, () => { if (process.connected) process.disconnect(); });
  } else {
    const result = mode === "--synthetic" && process.argv.length === 3
      ? await runSynthetic(process.env.GOMODEL_QUALIFICATION_BINARY ?? "").catch(() => ({ status: "fail", check: "fixture-runtime" }))
      : { status: "fail", check: "synthetic-mode-required" };
    console.log(JSON.stringify({ scope: "synthetic-gomodel-parity", ...result }));
    process.exitCode = result.status === "pass" ? 0 : 1;
  }
}
