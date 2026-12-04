import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { createSyntheticTypedDecisionWorkflow } from "../lib/decision-source.mjs";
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

async function fixture(t) {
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
    switch (payload.state) {
      case "missing": return res.end(body({ ...answer, probabilities: { queue_a: 0.75, queue_b: 0.25 } }));
      case "extra": return res.end(body({ ...answer, probabilities: { ...answer.probabilities, extra: 0 } }));
      case "null": return res.end(body({ ...answer, confidence: null }));
      case "normalized": return res.end(JSON.stringify({ answers: [{ name: "queue", ...answer }] }));
      case "duplicate": return res.end(body().replace('"queue_a":0.75', '"queue_a":0.5,"queue\\u005fa":0.75'));
      case "malformed": return res.end('{"answers":');
      case "utf8": return res.end(Buffer.from([0xff]));
      case "oversized":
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

test("unproven source bodies and auth failures select the fixed local fallback", async t => {
  const { workflow, calls, config, dir } = await fixture(t);
  for (const input of ["missing", "extra", "null", "normalized", "duplicate", "malformed", "utf8", "oversized", "echo", "refusal"]) {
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
