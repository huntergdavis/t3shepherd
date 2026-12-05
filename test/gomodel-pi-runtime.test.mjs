import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { test } from "node:test";
import { createPiRuntime } from "../scripts/gomodel-pi-runtime.mjs";

const namespaceTest = { timeout: 35_000, skip: process.env.T3SHEPHERD_PI_WORKER_TEST !== "1" };

test("isolated Pi worker cannot open provider IPC before native admission", namespaceTest, async () => {
  const bytes = Buffer.from(`
    import assert from "node:assert/strict";
    export default async function ({ plan, signal, admit, closeAdmission, forward, reportSubstage, reportDirectMarker }) {
      assert.ok(Object.keys(process.env).every(key => ["LANG", "PATH", "PWD"].includes(key)));
      return {
        async exercise() {
          await assert.rejects(forward('{"model":"mapped","stream":true}', signal));
          assert.equal(await admit(Buffer.from('{}'), () => ({ ready: false }), signal), false);
          assert.equal(await closeAdmission(), true);
          assert.equal(await admit(Buffer.from('{}'), () => ({ ready: true }), signal), false);
          await assert.rejects(forward('{"model":"mapped","stream":true}', signal));
          void reportSubstage("bypass:marker-wait");
          void reportDirectMarker("bypass", { marker: "read-failed" });
          return {};
        },
        async close() { return signal.aborted; },
      };
    }
  `);
  const plan = {
    adapterSha256: createHash("sha256").update(bytes).digest("hex"),
    lane: { cwd: "/usr", model: "approved", mappedModel: "mapped" },
    artifacts: { node: await realpath(process.execPath) },
    budget: { uploadBytes: 1024, totalTokens: 2048, outputTokens: 16 },
  };
  let checks = 0, attempts = 0, sealed = false;
  const substages = [], directMarkers = [];
  const bind = createPiRuntime(bytes, {
    mounts: async () => [],
    openUpstream: async () => async () => { attempts++; throw new Error("unexpected egress"); },
  });
  const runtime = await bind({
    plan, signal: AbortSignal.timeout(25_000),
    admit: async () => { checks++; return false; },
    closeAdmission: () => { sealed = true; },
    reportSubstage: phase => substages.push(phase),
    reportDirectMarker: (phase, observed) => directMarkers.push({ phase, observed }),
  });
  try {
    await assert.rejects(runtime.exercise(), /pi_stage_runtime_refused/);
    assert.equal(checks, 1);
    assert.equal(attempts, 0);
    assert.equal(sealed, true);
    assert.deepEqual(substages, ["worker-bind", "bypass:marker-wait"]);
    assert.deepEqual(directMarkers, [{ phase: "bypass", observed: { marker: "read-failed" } }]);
    assert.equal(runtime.upstream().attempted, false);
    assert.deepEqual(await runtime.progress(), {
      site: null,
      relay: { granted: false, forwardReceived: true, attempted: false, egressEntered: false, transportStarted: false, tlsConnected: false, streamOpened: false, bodyObserved: false, completed: false },
    });
  } finally {
    assert.equal(await runtime.close(), true);
    assert.equal(await runtime.close(), true);
  }
});

test("isolated Pi worker pulls one granted stream and seals before rollback", namespaceTest, async () => {
  const original = JSON.stringify({ model: "approved", stream: true, max_tokens: 8, messages: [] });
  const mapped = JSON.stringify({ ...JSON.parse(original), model: "mapped" });
  const bindingUrl = new URL("../scripts/gomodel-pi-site-binding.mjs", import.meta.url);
  const bytes = Buffer.from(`
    import assert from "node:assert/strict";
    import { openPiGatewayBridge } from ${JSON.stringify(bindingUrl.href)};
    export default async function ({ plan, signal, admit, forward, closeAdmission }) {
      const bridge = await openPiGatewayBridge({ plan, signal, forward });
      return {
        async exercise() {
          assert.equal(await admit(Buffer.from(${JSON.stringify(original)}), () => ({}), signal), true);
          const request = () => fetch(bridge.origin + "/v1/chat/completions", {
            method: "POST", body: ${JSON.stringify(mapped)}, signal,
            headers: { "content-type": "application/json", authorization: "Bearer " + bridge.key },
          });
          const stream = await request();
          assert.equal(stream.status, 200);
          assert.equal(await stream.text(), "synthetic-frame");
          const repeat = await request();
          assert.equal(repeat.status, 403);
          await repeat.arrayBuffer();
          assert.equal(await closeAdmission(), true);
          await assert.rejects(forward(${JSON.stringify(mapped)}, signal));
          return { wire: { upstreamAttempts: 1 } };
        },
        progress: () => ({ bridgeRequests: bridge.requests() }),
        async close() { await bridge.close(); return signal.aborted; },
      };
    }
  `);
  const plan = {
    adapterSha256: createHash("sha256").update(bytes).digest("hex"),
    lane: { cwd: "/usr", model: "approved", mappedModel: "mapped" },
    artifacts: { node: await realpath(process.execPath) },
    budget: { uploadBytes: 1024, totalTokens: 2048, outputTokens: 16 },
  };
  const sessionId = "019524cc-6c31-7000-8000-0123456789ab";
  let attempts = 0;
  const bind = createPiRuntime(bytes, {
    mounts: async () => [],
    openUpstream: async () => async (method, path, body, _signal, observe, ownedSessionId) => {
      assert.equal(ownedSessionId, sessionId);
      assert.deepEqual([method, path, body], ["POST", "/v1/chat/completions", JSON.parse(mapped)]);
      attempts++;
      for (const event of ["before_connection", "transport", "tls_connected"]) observe(event);
      return { type: "text/event-stream", body: ["synthetic-frame"] };
    },
  });
  const runtime = await bind({
    plan, signal: AbortSignal.timeout(25_000),
    admit: async (body, _observe, _signal, { grant }) => {
      // Inject the trusted admission decision. Native process ownership is
      // a separate check in runPiStage.
      grant(body, { requestId: "request", runId: "run", attemptId: "attempt", sessionId });
      return true;
    },
    closeAdmission() {},
  });
  try {
    assert.deepEqual(await runtime.exercise(), { wire: { upstreamAttempts: 1 } });
    assert.equal(attempts, 1);
    assert.deepEqual(await runtime.progress(), {
      site: { bridgeRequests: 2 },
      relay: { granted: true, forwardReceived: true, attempted: true, egressEntered: true, transportStarted: true, tlsConnected: true, streamOpened: true, bodyObserved: true, completed: true,
        request: { thinking: "absent", effort: "absent", maxOutput: 16 } },
    });
  } finally {
    assert.equal(await runtime.close(), true);
  }
});
