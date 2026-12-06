import { rename, rm, writeFile } from "node:fs/promises";
import { createHmac, randomUUID } from "node:crypto";

export function pilotPiRequestBearer(childSecret, { environmentId, threadId, runId, requestId }) {
  return createHmac("sha256", childSecret)
    .update(JSON.stringify([environmentId, threadId, runId, requestId]))
    .digest("hex");
}

export function samePilotPiRequest(a, b) {
  return !!a && !!b && ["environmentId", "threadId", "runId", "requestId", "pid", "cli"]
    .every(key => a[key] === b[key]);
}

export async function publishPilotPiJson(file, data) {
  const pending = file + "." + randomUUID();
  await writeFile(pending, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  try { await rename(pending, file); }
  finally { await rm(pending, { force: true }); }
}
