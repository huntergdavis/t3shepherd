import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  models, publish, receiptUrl, runningPiRun, shimTokenEnv,
} from "./gomodel-pi-cold-start-extension.mjs";

const readJson = async file => JSON.parse(await readFile(file, "utf8"));

function observeLaunch() {
  return {
    pid: process.pid,
    cli: process.argv[1],
    argv: process.argv.slice(2, 10),
    threadId: process.env.T3CODE_THREAD_ID,
    profile: process.env.PI_CODING_AGENT_DIR,
    launchOnlyIngressPresent: Boolean(process.env[shimTokenEnv]),
    gatewayKeysAbsent: !process.env.GOMODEL_MASTER_KEY && !process.env.OPENAI_API_KEY && !process.env.PI_FIXTURE_GATEWAY,
    bypass: process.env.T3SHEPHERD_BYPASS_GOMODEL === "1",
  };
}

// Observe native Pi message events without changing its request or stream.
export default function observePi(pi) {
  const profile = process.env.PI_CODING_AGENT_DIR;
  let firstDelta;
  const noteDecision = decision => publish(join(profile, "terminal-observer.json"), decision).catch(() => {});
  pi.on("message_update", ({ assistantMessageEvent: event }) => {
    if (firstDelta || event.type !== "text_delta" || event.partial.provider !== "gomodel") return;
    firstDelta = (async () => {
      const request = await readJson(join(profile, "waiting.json"));
      const ready = await readJson(join(profile, "ready.json"));
      const scope = await readJson(join(profile, "scope.json"));
      assert.equal(request.threadId, process.env.T3CODE_THREAD_ID);
      assert.equal(request.environmentId, scope.environmentId);
      assert.equal(request.runId, runningPiRun(scope.stateDbPath, request.threadId));
      assert.equal(event.partial.model, models[0]);
      assert.ok(event.partial.responseId);
      const baseUrl = receiptUrl(ready, request);
      assert.ok(baseUrl, "Pi read the current receipt before the first text delta");
      const delta = {
        request, baseUrl, completionId: event.partial.responseId, observedAt: Date.now(), launch: observeLaunch(),
      };
      await publish(join(profile, "first-delta.json"), delta);
      return delta;
    })();
    return firstDelta.then(() => undefined);
  });
  pi.on("message_end", async ({ message }) => {
    if (message.role !== "assistant") return;
    if (message.stopReason !== "stop") {
      if (message.provider === "gomodel") await noteDecision("non-stop");
      return;
    }
    if (message.provider === "fixture-direct") {
      const launch = observeLaunch();
      const { environmentId, stateDbPath } = await readJson(join(profile, "scope.json"));
      const runId = runningPiRun(stateDbPath, launch.threadId);
      assert.ok(runId, "stock T3 was running the completed direct Pi turn");
      await publish(join(profile, "direct-turn.json"), { launch, environmentId, runId, model: message.model });
      return;
    }
    if (message.provider !== "gomodel") return;
    let decision = firstDelta ? "delta-refused" : "no-text-delta";
    try {
      const delta = await firstDelta;
      assert.ok(delta, "Pi recorded text before it observed completion");
      decision = "completion-refused";
      assert.equal(message.responseId, delta.completionId);
      const { input, output, totalTokens } = message.usage;
      await publish(join(profile, "completion.json"), {
        request: delta.request, completionId: message.responseId, model: message.model,
        tokens: [input, output, totalTokens], stopReason: message.stopReason, observedAt: Date.now(),
      });
      decision = "published";
    } finally {
      await noteDecision(decision);
    }
  });
}
