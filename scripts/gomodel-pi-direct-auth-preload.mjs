// This preload runs before the stock Pi CLI creates its model registry.
import { open } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { assertPiDirectProfile } from "./gomodel-pi-direct-auth.mjs";

const { name, nonce, directory, pi, phase, modelId } = JSON.parse(process.env.T3SHEPHERD_PI_DIRECT_AUTH ?? "{}");
if (pi && process.argv[1] === pi) {
  try {
    const profile = join(directory, "direct-profile");
    if (process.env.PI_CODING_AGENT_DIR !== profile ||
        process.argv.slice(2).some(arg => arg === "--api-key" || arg.startsWith("--api-key=")) ||
        (process.env.T3SHEPHERD_BYPASS_GOMODEL === "1" ? "bypass" : "restore") !== phase ||
        Object.hasOwn(process.env, "T3SHEPHERD_PI_SHIM_TOKEN") ||
        Object.hasOwn(process.env, "OPENCODE_API_KEY") ||
        !/^pa-[a-f0-9]{16}$/.test(name) || !/^[a-f0-9]{64}$/.test(nonce)) throw new Error();
    await assertPiDirectProfile(profile, modelId);
    const dir = await open(directory, "r");
    try {
      const socket = connect("/proc/self/fd/" + dir.fd + "/" + name);
      socket.setTimeout(1500, () => socket.destroy(new Error()));
      socket.end(nonce);
      const chunks = [];
      let total = 0;
      for await (const chunk of socket) {
        total += chunk.length;
        if (total > 4096) throw new Error();
        chunks.push(chunk);
      }
      const key = Buffer.concat(chunks).toString("utf8");
      if (!/^[!-~]{1,4096}(?![\s\S])/.test(key)) throw new Error();
      process.env.OPENCODE_API_KEY = key;
    } finally { await dir.close(); }
    delete process.env.T3SHEPHERD_PI_DIRECT_AUTH;
    delete process.env.NODE_OPTIONS;
  } catch {
    throw new Error("pi_direct_auth_refused");
  }
}
