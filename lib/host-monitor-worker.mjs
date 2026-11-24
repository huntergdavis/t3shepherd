import { parentPort, threadId, workerData } from "node:worker_threads";
import { scanTopLevel } from "./host-monitor.mjs";

// One /tmp scan on a worker thread (see scanInWorker). Only plain, cloneable data crosses the boundary.
try {
  const result = await scanTopLevel(workerData.root, workerData.options);
  parentPort.postMessage({ result: { ...result, workerThreadId: threadId } });
} catch (error) {
  parentPort.postMessage({ failure: error?.message ?? "failed", code: error?.cause?.code ?? error?.code });
}
