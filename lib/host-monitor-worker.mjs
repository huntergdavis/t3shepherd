import { parentPort, threadId } from "node:worker_threads";
import { scanTopLevel } from "./host-monitor.mjs";

// /tmp scans on a worker thread (see scanInWorker). The worker is reused between scans: `session` keeps the root
// directory handle open so a listing too slow for one scan is read in resumable windows. Only plain, cloneable
// data crosses the boundary.
const session = {};
parentPort.on("message", async ({ root, options }) => {
  try {
    const result = await scanTopLevel(root, { ...options, session });
    parentPort.postMessage({ result: { ...result, workerThreadId: threadId } });
  } catch (error) {
    parentPort.postMessage({ failure: error?.message ?? "failed", code: error?.cause?.code ?? error?.code });
  }
});
