import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { publish, runningPiRun, shimTokenEnv } from "./gomodel-pi-cold-start-extension.mjs";

// Loaded only in the worker's disposable copy of the saved direct profile.
export default function observeRollback(pi) {
  pi.on("input", async ({ text }, { model }) => {
    try {
      const profile = process.env.PI_CODING_AGENT_DIR;
      const threadId = process.env.T3CODE_THREAD_ID;
      const { environmentId, stateDbPath, probe } = JSON.parse(await readFile(join(profile, "scope.json"), "utf8"));
      const runId = threadId && runningPiRun(stateDbPath, threadId);
      if (text === probe && runId && model) {
        await publish(join(profile, "direct-launch.json"), {
          environmentId, runId, probe, threadId, profile, model: model.provider + "/" + model.id,
          pid: process.pid, cli: process.argv[1],
          bypass: process.env.T3SHEPHERD_BYPASS_GOMODEL === "1",
          ingressAbsent: !Object.hasOwn(process.env, shimTokenEnv),
        });
      }
    } catch {
      // Missing launch evidence must fail qualification without releasing input to Pi.
    }
    return { action: "handled" };
  });
}
