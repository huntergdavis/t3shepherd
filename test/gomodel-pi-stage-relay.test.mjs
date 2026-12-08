import { spawn } from "node:child_process";
import { once } from "node:events";
import { createQualificationPeer } from "../scripts/gomodel-qualification-ipc.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPiStageRelay } from "../lib/gomodel-pi-stage-relay.mjs";

const permit = { requestId: "request", runId: "run", attemptId: "attempt", sessionId: "019524cc-6c31-7000-8000-0123456789ab" };
const body = (model = "pilot", changes) => JSON.stringify({
  model, stream: true, messages: [{ role: "user", content: "synthetic" }], max_tokens: 8, ...changes,
});
const signal = new AbortController().signal;
const op = "pi-chat-completions";

function fixture(streamBody = ["data: hello\n\n", "data: [DONE]\n\n"],
  budget = { uploadBytes: 1024, outputTokens: 16, totalTokens: 2048 }) {
  const calls = [];
  const gate = createPiStageRelay({
    signal,
    plan: { lane: { model: "pilot", mappedModel: "mapped" }, budget },
    async open(method, path, request, lifetime) {
      calls.push({ method, path, request, lifetime });
      return { type: "text/event-stream", body: streamBody };
    },
  });
  return { calls, gate };
}

test("Pi relay preserves a large admitted request and its caller token field", async () => {
  const { calls, gate } = fixture();
  const fields = { max_tokens: 70_000, messages: [{ role: "user", content: "x".repeat(1024 * 1024 + 1) }] };
  gate.grant(body("pilot", fields), permit);
  const stream = await gate.forward(op, { body: body("mapped", fields) }, signal);
  await Array.fromAsync(stream.body);
  assert.deepEqual(calls[0].request, JSON.parse(body("mapped", fields)));
  await gate.close();
});

test("only the admitted body can stream through the fixed route once", async () => {
  const { calls, gate } = fixture();
  await assert.rejects(gate.forward(op, { body: body("mapped") }, signal));
  gate.grant(body("pilot", { prompt_cache_key: "synthetic-cache-hint" }), permit);
  for (const [operation, request] of [
    ["responses", body("mapped")],
    [op, body("other")],
    [op, body("mapped", { max_tokens: 9 })],
    [op, body("mapped", { messages: [] })],
    [op, body("mapped", { max_completion_tokens: 8 })],
  ]) await assert.rejects(gate.forward(operation, { body: request }, signal));
  assert.equal(calls.length, 0);
  const stream = await gate.forward(op, { body: body("mapped") }, signal);
  assert.equal(calls[0].method, "POST");
  assert.equal(Object.hasOwn(calls[0].request, "prompt_cache_key"), false);
  assert.equal(calls[0].path, "/v1/chat/completions");
  await assert.rejects(gate.forward(op, { body: body("mapped") }, signal));
  assert.throws(() => gate.grant(body(), permit));
  assert.deepEqual((await Array.fromAsync(stream.body)).map(String), ["data: hello\n\n", "data: [DONE]\n\n"]);
  assert.equal(gate.evidence().completed, true);
  await gate.close();
  assert.equal(calls[0].lifetime.aborted, true);
});

test("disconnect prevents completed evidence while large streams can finish", async () => {
  for (const disconnect of [true, false]) {
    const connection = new AbortController();
    const { calls, gate } = fixture([Buffer.alloc(8 * 1024 * 1024 + 1)]);
    gate.grant(body(), permit);
    const stream = await gate.forward(op, { body: body("mapped") }, connection.signal);
    if (disconnect) connection.abort();
    if (disconnect) await assert.rejects(Array.fromAsync(stream.body));
    else assert.equal((await Array.fromAsync(stream.body)).reduce((size, part) => size + part.length, 0), 8 * 1024 * 1024 + 1);
    assert.equal(gate.evidence().completed, !disconnect);
    await assert.rejects(gate.forward(op, { body: body("mapped") }, signal));
    assert.equal(calls.length, 1);
    await gate.close();
  }
});

test("explicit stop closes a hung Pi stream and leaves no completion evidence", async () => {
  const waiting = Promise.withResolvers();
  const gate = createPiStageRelay({
    signal,
    plan: { lane: { model: "pilot", mappedModel: "mapped" } },
    async open(_method, _path, _body, active) {
      const closed = once(active, "abort");
      return {
        type: "text/event-stream", closed,
        body: (async function* () {
          yield "data: synthetic\n\n";
          waiting.resolve();
          await closed;
        })(),
      };
    },
  });
  gate.grant(body(), permit);
  const stream = await gate.forward(op, { body: body("mapped") }, signal);
  const first = await stream.body.next();
  assert.equal(first.value.toString(), "data: synthetic\n\n");
  const blocked = assert.rejects(stream.body.next(), { name: "AbortError" });
  await waiting.promise;
  await gate.close();
  await blocked;
  assert.equal(gate.evidence().completed, false);
});

test("inherited IPC only pulls from the granted stream", async t => {
  const { calls, gate } = fixture();
  gate.grant(body(), permit);
  const ipc = new URL("../scripts/gomodel-qualification-ipc.mjs", import.meta.url);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createQualificationPeer } from ${JSON.stringify(ipc.href)};
    const peer = createQualificationPeer(process, () => { throw new Error(); }, false);
    const signal = AbortSignal.timeout(5000);
    const input = { body: process.argv[1] };
    try {
      await assert.rejects(peer.stream("wrong-operation", input, signal));
      await assert.rejects(peer.stream("pi-chat-completions", { ...input, endpoint: "/v1/responses" }, signal));
      const stream = await peer.stream("pi-chat-completions", input, signal);
      assert.deepEqual((await Array.fromAsync(stream.body)).map(String), ["data: hello\\n\\n", "data: [DONE]\\n\\n"]);
      await assert.rejects(peer.stream("pi-chat-completions", input, signal));
    } finally { process.disconnect(); }
  `, body("mapped")], { stdio: ["ignore", "ignore", "inherit", "ipc"], env: {} });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await gate.close();
  });
  createQualificationPeer(child, () => { throw new Error(); }, gate.forward);
  assert.deepEqual(await exited, [0, null]);
  assert.equal(calls.length, 1);
  assert.equal(gate.evidence().completed, true);
});
