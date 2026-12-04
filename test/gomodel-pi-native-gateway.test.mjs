import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { observePiGatewaySse, watchPiGatewayResponse } from "../scripts/gomodel-pi-native-gateway.mjs";

const data = (payload, nl = "\n") => "data: " + JSON.stringify(payload) + nl + nl;
const delta = data({ id: "completion", choices: [{ delta: { content: "Pi 🐑" } }] }, "\r\n");
const usage = data({ id: "completion", usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
const done = "data: [DONE]\r\n\r\n";
const receipt = { completionId: "completion", tokens: [7, 3, 10], text: true, doneFrames: 1 };

test("Pi gateway observer joins UTF-8, CRLF, JSON and terminal markers across chunks", () => {
  const bytes = Buffer.from(delta + usage + done);
  for (let split = 0; split <= bytes.length; split++) {
    const observer = observePiGatewaySse();
    observer.write(bytes.subarray(0, split));
    observer.write(bytes.subarray(split));
    assert.deepEqual(observer.finish(), receipt);
  }
});

test("Pi gateway observer handles a long stream with bounded incomplete-frame state", () => {
  const observer = observePiGatewaySse();
  const chunk = Buffer.from(data({ id: "completion", choices: [{ delta: { content: "x".repeat(4000) } }] }));
  for (let i = 0; i < 1500; i++) {
    observer.write(chunk.subarray(0, 19));
    observer.write(chunk.subarray(19));
  }
  observer.write(Buffer.from(usage + done));
  assert.deepEqual(observer.finish(), receipt);

  const oversized = observePiGatewaySse();
  assert.throws(() => oversized.write(Buffer.alloc(128 * 1024 + 1, 120)), /pi_native_gateway_refused/);
});

test("Pi gateway observer refuses truncated, mixed-ID or duplicate completion evidence", () => {
  const observed = prefix => {
    const observer = observePiGatewaySse();
    observer.write(Buffer.from(prefix));
    return observer;
  };
  assert.throws(() => observed(delta + usage + done.slice(0, -1)).finish(), /pi_native_gateway_refused/);
  assert.throws(() => observed(delta).write(Buffer.from(data({ id: "other" }))), /pi_native_gateway_refused/);
  assert.throws(() => observed(delta + usage + done).write(Buffer.from(done)), /pi_native_gateway_refused/);
});

test("gateway 200 distinguishes pending end, successful EOF, and fixed refusal reasons", () => {
  const examples = [
    { body: delta + usage + done, state: "clean", clean: true },
    { body: delta + done, state: "missing-usage" },
    { body: delta + usage, state: "missing-done" },
    { body: delta + usage + done.slice(0, -1), state: "partial-frame" },
    { body: delta + usage + done + done, state: "data-after-done" },
    { body: "data: private non-JSON\n\n", state: "invalid-frame" },
    { body: delta + usage + done, complete: false, state: "incomplete-http" },
    { body: delta + usage + done, mime: "text/plain", state: "unexpected-media" },
    { body: delta + usage + done, end: "close", state: "closed-before-end" },
  ];
  for (const example of examples) {
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200, complete: example.complete ?? true,
      headers: { "content-type": example.mime ?? "text/event-stream" },
    });
    const result = watchPiGatewayResponse(response);
    assert.deepEqual(result, { status: 200, state: "reading" });
    response.emit("data", Buffer.from(example.body));
    response.emit(example.end ?? "end");
    response.emit("close");
    const { stream, ...summary } = result;
    assert.deepEqual(summary, { status: 200, state: example.state, cleanEof: example.clean ?? false,
      ...(example.clean && receipt) });
  }
});

test("gateway diagnostics retain only bounded shape when a reasoning-only response is refused", () => {
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200, complete: true, headers: { "content-type": "text/event-stream" },
  });
  const summary = watchPiGatewayResponse(response);
  assert.equal(summary.stream, undefined);
  response.emit("data", Buffer.from(data({ id: "private identifier", choices: [{ delta: { reasoning_content: "private reasoning" } }] }) +
    data({ choices: [{ delta: {}, finish_reason: "length" }] }) + data({ id: "private identifier", usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) + done));
  response.emit("end");
  assert.deepEqual(summary, { status: 200, state: "missing-text", cleanEof: false,
    stream: { visible: false, reasoning: true, tool: false, emptyDelta: true, usage: true, finish: "length" } });
});
