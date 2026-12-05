import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { publish, runningPiRun, shimTokenEnv } from "./gomodel-pi-cold-start-extension.mjs";

async function noteRegistration() {
  const { PI_CODING_AGENT_DIR: profile, T3CODE_THREAD_ID: thread, T3SHEPHERD_BYPASS_GOMODEL: bypass } = process.env;
  if (!profile || !thread) return;
  const { stateDbPath, threadId } = JSON.parse(await readFile(join(profile, "scope.json"), "utf8"));
  const userdata = dirname(stateDbPath);
  const phase = bypass === "1" ? "bypass" : "restore";
  if (threadId === thread && basename(dirname(userdata)) === phase &&
      basename(userdata) === "userdata" && basename(stateDbPath) === "statev2.sqlite") {
    await publish(join(userdata, "rollback-registered.json"), "registered");
  }
}

// Loaded only in the worker's disposable copy of the saved direct profile.
export default function observeRollback(pi) {
  pi.on("input", async ({ text }, { model }) => {
    const profile = process.env.PI_CODING_AGENT_DIR;
    const bypass = process.env.T3SHEPHERD_BYPASS_GOMODEL === "1";
    let decision = "scope-unavailable";
    try {
      const threadId = process.env.T3CODE_THREAD_ID;
      const { environmentId, stateDbPath, probe } = JSON.parse(await readFile(join(profile, "scope.json"), "utf8"));
      decision = "run-unavailable";
      const runId = threadId && runningPiRun(stateDbPath, threadId);
      if (text !== probe) decision = "probe-mismatch";
      else if (runId && !model) decision = "model-unavailable";
      else if (runId && model) {
        decision = "publish-failed";
        await publish(join(profile, "direct-launch.json"), {
          environmentId, runId, probe, threadId, profile, model: model.provider + "/" + model.id,
          pid: process.pid, cli: process.argv[1],
          bypass,
          directAuthPresent: Boolean(process.env.OPENCODE_API_KEY),
          ingressAbsent: !Object.hasOwn(process.env, shimTokenEnv),
        });
        decision = "published";
      }
    } catch {
      // Missing launch evidence must fail qualification without releasing input to Pi.
    }
    if (profile) {
      const file = bypass ? "bypass-observer.json" : "restore-observer.json";
      void publish(join(profile, file), decision).catch(() => {});
    }
    return { action: "handled" };
  });
  void noteRegistration().catch(() => {});
}
