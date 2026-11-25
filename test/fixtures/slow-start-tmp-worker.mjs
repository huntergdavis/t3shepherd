import { workerData } from "node:worker_threads";

// A worker whose START is slow, as under heavy host load: it waits, then loads the real worker, which scans normally.
await new Promise((resolve) => setTimeout(resolve, workerData.startupDelayMs));
await import("../../lib/tmp-consumers-worker.mjs");
