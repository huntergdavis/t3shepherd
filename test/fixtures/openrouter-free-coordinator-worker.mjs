import { createOpenRouterFreeCoordinator } from "../../extensions/openrouter-free-coordinator.mjs";

const [statePath, sessionId, slotText] = process.argv.slice(2);
const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: Number(slotText), busyTimeoutMs: 500 });
const ctx = {
  model: { provider: "openrouter", id: "fixture/concurrent:free" },
  sessionManager: { getSessionId: () => sessionId },
  signal: AbortSignal.timeout(10_000),
  abort() {},
};
await coordinator.beforeProviderRequest({ payload: { ignored: true } }, ctx);
process.stdout.write(JSON.stringify({ completedAt: Date.now() }) + "\n");
