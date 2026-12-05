import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPrivateJson } from "../lib/gomodel-codex-operator.mjs";

const refuse = () => new Error("pi_direct_auth_refused");
const keyPattern = /^[!-~]{1,4096}(?![\s\S])/;
const preload = new URL("./gomodel-pi-direct-auth-preload.mjs", import.meta.url).href;

export function validPiDirectAuth(binding, routedHandle) {
  const { handle, selection } = binding ?? {};
  return typeof handle === "string" && /^[a-f0-9]{32}$/.test(handle) && handle !== routedHandle &&
    typeof selection?.model === "string" && /^opencode-go\/[a-zA-Z0-9._:@+-]+$/.test(selection.model) &&
    isDeepStrictEqual(binding, { handle, selection: { instanceId: "pilot-pi", model: selection.model } });
}

export async function readPiDirectAuth(runPath, plan, planSha256) {
  if (!validPiDirectAuth(plan.directAuth, plan.transport?.credential)) throw refuse();
  const config = await readPrivateJson(plan.configuration, 128 * 1024);
  const baseline = await readPrivateJson(plan.baseline, 1024 * 1024);
  const environment = baseline?.providerInstances?.["pilot-pi"]?.environment ?? [];
  if (!isDeepStrictEqual(config?.directSelection, plan.directAuth.selection) || !Array.isArray(environment) ||
      environment.some(row => row?.sensitive || ["OPENCODE_API_KEY", "NODE_OPTIONS",
        "T3SHEPHERD_PI_DIRECT_AUTH"].includes(row?.name))) throw refuse();
  const record = await readPrivateJson(join(runPath, "direct-credential-" + plan.directAuth.handle), 8192);
  if (typeof record?.credential !== "string" || !keyPattern.test(record.credential) ||
      !isDeepStrictEqual(record, { planSha256, credential: record.credential })) throw refuse();
  return record.credential;
}

// The existing custody model trusts the pinned worker and same-UID operator.
// The nonce is delivered only to the direct launch after the routed server stops.
export async function openPiDirectAuth(plan, credential, phase) {
  if (!["bypass", "restore"].includes(phase) || (typeof credential !== "string" || !keyPattern.test(credential))) throw refuse();
  const directory = dirname(plan.lane.cwd);
  const name = "pa-" + randomBytes(8).toString("hex");
  const nonce = randomBytes(32).toString("hex");
  const expected = Buffer.from(nonce);
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(1500, () => socket.destroy());
    let bytes = Buffer.alloc(0);
    socket.on("data", chunk => {
      if (bytes.length + chunk.length > expected.length) return socket.destroy();
      bytes = Buffer.concat([bytes, chunk]);
    });
    socket.once("end", () => {
      if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected)) return socket.destroy();
      socket.end(credential);
    });
  });
  server.maxConnections = 8;
  const dir = await open(directory, "r");
  try {
    // The proc alias keeps sockaddr_un short even for long custody paths.
    server.listen("/proc/self/fd/" + dir.fd + "/" + name);
    await once(server, "listening");
  } catch {
    await dir.close();
    throw refuse();
  }
  let closed;
  return {
    env: {
      NODE_OPTIONS: "--import=" + preload,
      T3SHEPHERD_PI_DIRECT_AUTH: JSON.stringify({ name, nonce, directory, pi: plan.artifacts.pi, phase }),
    },
    close() {
      return closed ??= (async () => {
        for (const socket of sockets) socket.destroy();
        try { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
        finally { await dir.close(); }
      })();
    },
  };
}
