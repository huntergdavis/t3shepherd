import { parentPort, workerData } from "node:worker_threads";
import { createT3AttributionResolver } from "./t3-attribution-resolver.mjs";

const { stateDbPath, registryDbPath, environmentId, hints } = workerData;
const resolveAttribution = createT3AttributionResolver({
  stateDbPath, registryDbPath, environmentId, ttlMs: 0,
});

parentPort.on("message", provider => {
  parentPort.postMessage(resolveAttribution({ ...hints, provider }));
});
parentPort.postMessage("ready");
