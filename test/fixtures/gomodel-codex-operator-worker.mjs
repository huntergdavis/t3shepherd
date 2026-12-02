import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  codexQualificationSettings, createCodexOperatorUpdate, providerCredentialPath,
} from "../../lib/gomodel-codex-operator.mjs";
import { createQualificationPeer } from "../../scripts/gomodel-qualification-ipc.mjs";
import { requestLoopbackJson } from "../../scripts/gomodel-qualification-runtime.mjs";

const origin = "http://127.0.0.1:18080";
const synthetic = () => randomBytes(32).toString("hex");
let phase = "namespace";
const requireFixture = condition => {
  if (!condition) throw new Error("qualification failed");
};

async function qualify(state, binary) {
  requireFixture(process.pid === 1 && process.connected);
  const ip = (...args) => execFileSync("/usr/bin/ip", args, { encoding: "utf8", timeout: 2000 });
  const links = JSON.parse(ip("-j", "link", "show"));
  requireFixture(links.length === 1 && links[0].ifname === "lo");
  ip("link", "set", "lo", "up");

  phase = "configuration";
  process.umask(0o077);
  const config = JSON.parse(await readFile(join(state, "destination.json"), "utf8"));
  const target = codexQualificationSettings(config);
  const other = { ...target, name: "other-fixture", models: ["other-model"], billable: true };
  requireFixture(other.name !== target.name);
  const master = synthetic();
  const encryption = synthetic();
  const first = synthetic();
  const otherKey = synthetic();
  const secrets = new Set([master, encryption, first, otherKey]);
  await writeFile(join(state, "config.yaml"), JSON.stringify({
    server: {
      port: new URL(origin).port, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
      realtime_enabled: false, enable_passthrough_routes: false,
    },
    admin: { endpoints_enabled: true, ui_enabled: false },
    offline: true,
    storage: { type: "sqlite", sqlite: { path: join(state, "fixture.sqlite") } },
    logging: { enabled: false, log_bodies: false, log_headers: false },
  }), { flag: "wx", mode: 0o600 });

  const request = (method, path, body) => requestLoopbackJson(origin + path, {
    method, body, headers: { Authorization: "Bearer " + master, "Content-Type": "application/json" },
  });
  const stopped = once(process, "disconnect");
  const backend = spawn(binary, [], {
    cwd: state, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state,
      GOMODEL_MASTER_KEY: master, GOMODEL_ENCRYPTION_KEY: encryption, GOMODEL_OFFLINE: "true",
    },
  });
  const exited = once(backend, "close").catch(() => [null]);
  const logs = new Map();
  let logSize = 0;
  for (const output of [backend.stdout, backend.stderr]) {
    const chunks = [];
    logs.set(output, chunks);
    output.on("data", chunk => {
      logSize += chunk.length;
      if (logSize <= 256 * 1024) chunks.push(chunk);
    });
  }

  try {
    phase = "startup";
    const deadline = performance.now() + 12_000;
    while (true) {
      const ready = await request("GET", "/v1/auth/verify").catch(() => null);
      if (ready?.status === 200 && ready.body?.method === "master_key") break;
      requireFixture(backend.exitCode === null && !backend.signalCode && process.connected && performance.now() < deadline);
      await pause(80);
    }
    phase = "seed";
    for (const [settings, key] of [[target, first], [other, otherKey]]) {
      const seeded = await request("PUT", providerCredentialPath, { ...settings, api_keys: [key] });
      requireFixture(seeded.status === 200);
    }
    const readRows = async () => {
      const response = await request("GET", providerCredentialPath);
      requireFixture(response.status === 200 && Array.isArray(response.body) && response.body.length === 2);
      return response.body;
    };
    const baseline = await readRows();
    const originalOther = baseline.find(row => row.name === other.name);
    requireFixture(originalOther?.enabled === false && originalOther?.billable === true);
    let lastTarget = baseline.find(row => row.name === target.name);
    requireFixture(lastTarget?.enabled === false);

    phase = "ipc";
    const dispatch = createCodexOperatorUpdate({ config, request });
    createQualificationPeer(process, async (operation, input) => {
      if (typeof input?.token === "string" && input.token.length <= 16_384) secrets.add(input.token);
      const result = await dispatch(operation, input);
      const rows = await readRows();
      requireFixture(isDeepStrictEqual(rows.find(row => row.name === other.name), originalOther));
      const current = rows.find(row => row.name === target.name);
      if (result.result === "saved") {
        requireFixture(current.api_keys[0] !== lastTarget.api_keys[0] &&
          isDeepStrictEqual(target, Object.fromEntries(
            Object.keys(target).map(key => [key, current[key]]),
          )));
      } else {
        requireFixture(isDeepStrictEqual(current, lastTarget));
      }
      lastTarget = current;
      return result;
    });
    process.send({ type: "ready" });
    requireFixture(await Promise.race([stopped.then(() => true), exited.then(() => false)]));
  } finally {
    backend.kill("SIGTERM");
    const [code, signal] = await exited;
    requireFixture(code === 0 && !signal);
  }

  phase = "redaction";
  requireFixture(logSize <= 256 * 1024);
  const check = bytes => {
    for (const secret of secrets) {
      if (secret.length >= 24) requireFixture(!bytes.includes(secret));
    }
  };
  for (const chunks of logs.values()) check(Buffer.concat(chunks));
  for (const entry of await readdir(state, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) check(await readFile(join(entry.parentPath, entry.name)));
  }
}

if (process.pid === 1 && process.connected) {
  try {
    await qualify(process.argv[2], process.argv[3]);
  } catch {
    if (process.connected) process.send({ type: "failed", phase });
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
} else {
  process.exitCode = 1;
}
