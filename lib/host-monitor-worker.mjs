import { parentPort, threadId } from "node:worker_threads";
import { scanTopLevel } from "./host-monitor.mjs";

// /tmp scans on a worker thread (see scanInWorker). The worker is reused between scans and OWNS the scan's memory:
// `session` keeps the root directory handle open (a listing too slow for one scan is read in resumable windows) and
// the remembered entries, so neither a 200,000-entry Map nor the unmeasured carry is cloned across the thread
// boundary on every scan. Only plain, cloneable data crosses it; a restarted worker starts empty.
const session = {};
parentPort.on("message", async ({ root, options }) => {
  try {
    const { includeMemory, ...scanOptions } = options;
    if (session.memoryRoot !== root) { // the whole session belongs to one root: handle, position, carry and memory
      try { session.iter?.return?.(); } catch { /* already closed */ }
      for (const key of Object.keys(session)) delete session[key];
      session.memoryRoot = root;
    }
    const result = await scanTopLevel(root, { ...scanOptions, previous: scanOptions.previous ?? session.memory ?? new Map(), session });
    session.memory = result.memory;
    const { memory, ...plain } = result;
    parentPort.postMessage({ result: { ...plain, ...(includeMemory ? { memory } : {}), workerThreadId: threadId } });
  } catch (error) {
    parentPort.postMessage({ failure: error?.message ?? "failed", code: error?.cause?.code ?? error?.code });
  }
});
