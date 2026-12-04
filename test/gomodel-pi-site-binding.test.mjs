import assert from "node:assert/strict";
import { test } from "node:test";
import { validatePiStageTarget } from "../lib/gomodel-egress-relay.mjs";
import { openPiGatewayBridge } from "../scripts/gomodel-pi-site-binding.mjs";

const plan = { lane: { mappedModel: "synthetic/model" }, budget: { uploadBytes: 128 } };
const requestBody = JSON.stringify({ model: plan.lane.mappedModel, stream: true });
const path = "/v1/chat/completions";

function send(bridge, { endpoint = path, key = bridge.key, body = requestBody, headers = {}, signal } = {}) {
  return fetch(bridge.origin + endpoint, { method: "POST", signal, body, headers: {
    "content-type": "application/json", authorization: "Bearer " + key, ...headers,
  } });
}

test("Pi stage validates the approved provider origin, endpoint and exact model", () => {
  const target = { origin: "https://opencode.ai", endpoint: "/inference/go/v1/chat/completions", model: "deepseek-v4.1-flash" };
  assert.doesNotThrow(() => validatePiStageTarget(target));
  for (const change of [
    { origin: "https://api.openai.com" }, { origin: "https://opencode.ai:444" },
    { endpoint: "/zen/go/v1/chat/completions" }, { endpoint: "/v1/chat/completions" }, { endpoint: target.endpoint + "?other=1" },
    { model: "other-model" }, { model: undefined },
  ]) assert.throws(() => validatePiStageTarget({ ...target, ...change }));
});

test("Pi gateway bridge admits one mapped route and aborts its owned stream", async t => {
  const lifetime = new AbortController();
  let forwarded = 0;
  let requestSignal;
  const bridge = await openPiGatewayBridge({
    plan, signal: lifetime.signal,
    async forward(body, signal) {
      assert.equal(body, requestBody);
      forwarded++;
      requestSignal = signal;
      return { type: "text/event-stream", body: (async function* () {
        yield 'data: {"id":"synthetic"}\n\n';
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        signal.throwIfAborted();
      })() };
    },
  });
  t.after(() => bridge.close());

  for (const [probe, expected] of [
    [{ endpoint: "/v1/responses" }, 404],
    [{ endpoint: path + "?other=1" }, 404],
    [{ key: "wrong" }, 401],
    [{ headers: { "x-api-key": "extra" } }, 401],
    [{ headers: { "content-type": "text/plain" } }, 415],
    [{ body: JSON.stringify({ model: "wrong", stream: true }) }, 403],
    [{ body: " ".repeat(129) }, 502],
  ]) {
    const response = await send(bridge, probe);
    await response.arrayBuffer();
    assert.equal(response.status, expected);
  }
  assert.equal(forwarded, 0);

  const response = await send(bridge);
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"id":"synthetic"}\n\n');
  const replay = await send(bridge);
  await replay.arrayBuffer();
  assert.equal(replay.status, 403);
  assert.equal(forwarded, 1);

  lifetime.abort();
  await bridge.close();
  assert.equal(requestSignal.aborted, true);
  await assert.rejects(send(bridge));
});
