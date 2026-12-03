import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  codexAcknowledgementFilename, codexQualificationSettings, createCodexOperatorUpdate, providerCredentialPath,
} from "../../lib/gomodel-codex-operator.mjs";
import { createQualificationPeer } from "../../scripts/gomodel-qualification-ipc.mjs";
import { requestLoopbackJson } from "../../scripts/gomodel-qualification-runtime.mjs";

const origin = "http://127.0.0.1:18080";
const synthetic = () => randomBytes(32).toString("hex");
let phase = "namespace";
const requireFixture = condition => {
  if (!condition) throw new Error("qualification failed");
};

export function attachRotationFixture(channel, { dispatch, readRows, target, originalOther, rememberToken }) {
  let active;
  const findTarget = rows => rows.find(row => row.name === target.name);

  async function verify(operation, input) {
    const before = findTarget(await readRows());
    requireFixture(before);
    const result = await dispatch(operation, input);
    const rows = await readRows();
    requireFixture(isDeepStrictEqual(rows.find(row => row.name === originalOther.name), originalOther));
    const current = findTarget(rows);
    requireFixture(current);
    if (result.result === "saved") {
      const { api_keys, managed, created_at, updated_at, ...settings } = current;
      const hint = input.token.slice(0, 5) + "*".repeat(11) + input.token.slice(-3) + "#1";
      requireFixture(managed === false && isDeepStrictEqual(settings, target) && isDeepStrictEqual(api_keys, [hint]));
    } else if (result.result !== "save_unconfirmed") {
      requireFixture(isDeepStrictEqual(current, before));
    }
    return result;
  }

  createQualificationPeer(channel, (operation, input) => {
    if (typeof input?.token === "string" && input.token.length <= 16_384) rememberToken(input.token);
    if (active) {
      // Unsupported operations can be refused without touching the backend.
      if (operation !== "rotate-codex") return dispatch(operation, input);
      return { status: 409, result: "update_in_progress" };
    }
    // Keep both snapshots and the operation in one request's exclusive turn.
    active = verify(operation, input).finally(() => { active = undefined; });
    return active;
  }, false);
  return () => active;
}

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
  const digests = new Set();
  const rememberToken = token => {
    secrets.add(token);
    digests.add(createHash("sha256").update(token).digest("hex"));
  };
  const database = join(state, "fixture.sqlite");
  const backup = join(state, "fixture-backup.sqlite");
  const acknowledgementDir = join(state, "operator");
  await mkdir(acknowledgementDir, { mode: 0o700 });
  // The namespace supervisor owns the transport, backend and state. These
  // fixture identities never come from IPC or GoModel's masked readback.
  const gateway = randomUUID();
  const stateId = randomUUID();
  await writeFile(join(state, "config.yaml"), JSON.stringify({
    server: {
      port: new URL(origin).port, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
      realtime_enabled: false, enable_passthrough_routes: false,
    },
    admin: { endpoints_enabled: true, ui_enabled: false },
    offline: true,
    storage: { type: "sqlite", sqlite: { path: database } },
    logging: { enabled: false, log_bodies: false, log_headers: false },
  }), { flag: "wx", mode: 0o600 });

  const request = (method, path, body) => requestLoopbackJson(origin + path, {
    method, body, headers: { Authorization: "Bearer " + master, "Content-Type": "application/json" },
  });
  const stopped = once(process, "disconnect");
  const logs = [];
  let dropSaveReply = false;
  let logSize = 0;
  let backend;
  let exited;
  let dispatch;

  async function start() {
    phase = "startup";
    requireFixture(!backend);
    backend = spawn(binary, [], {
      cwd: state, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state,
        GOMODEL_MASTER_KEY: master, GOMODEL_ENCRYPTION_KEY: encryption, GOMODEL_OFFLINE: "true",
      },
    });
    exited = once(backend, "close").catch(() => [null]);
    for (const output of [backend.stdout, backend.stderr]) {
      const chunks = [];
      logs.push(chunks);
      output.on("data", chunk => {
        logSize += chunk.length;
        if (logSize <= 256 * 1024) chunks.push(chunk);
      });
    }
    const deadline = performance.now() + 12_000;
    while (true) {
      const ready = await request("GET", "/v1/auth/verify").catch(() => null);
      if (ready?.status === 200 && ready.body?.method === "master_key") break;
      requireFixture(backend.exitCode === null && !backend.signalCode && process.connected && performance.now() < deadline);
      await pause(80);
    }
    dispatch = createCodexOperatorUpdate({
      config, acknowledgementDir, gateway, state: stateId, epoch: randomUUID(),
      async request(method, path, body) {
        const reply = await request(method, path, body);
        if (method === "PUT" && dropSaveReply) {
          dropSaveReply = false;
          requireFixture(reply.status === 200);
          throw new Error("simulated lost save reply");
        }
        return reply;
      },
    });
  }

  async function stop() {
    if (!backend) return;
    backend.kill("SIGTERM");
    const [code, signal] = await exited;
    backend = undefined;
    requireFixture(code === 0 && !signal);
    const files = await readdir(state);
    requireFixture(!["-wal", "-shm", "-journal"].some(suffix => files.includes("fixture.sqlite" + suffix)));
  }

  const readRows = async () => {
    const response = await request("GET", providerCredentialPath);
    requireFixture(response.status === 200 && Array.isArray(response.body) && response.body.length === 2);
    return response.body;
  };

  try {
    await start();
    phase = "seed";
    for (const [settings, key] of [[target, first], [other, otherKey]]) {
      const seeded = await request("PUT", providerCredentialPath, { ...settings, api_keys: [key] });
      requireFixture(seeded.status === 200);
    }
    await stop();
    await copyFile(database, backup);
    await start();
    const baseline = await readRows();
    const originalOther = baseline.find(row => row.name === other.name);
    requireFixture(originalOther?.enabled === false && originalOther?.billable === true);
    const baselineTarget = baseline.find(row => row.name === target.name);
    requireFixture(baselineTarget?.enabled === false);

    const makeToken = () => [
      Buffer.from('{"alg":"RS256"}').toString("base64url"),
      Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url"),
      randomBytes(24).toString("base64url"),
    ].join(".");
    const internalToken = makeToken();
    rememberToken(internalToken);
    const rotate = () => dispatch("rotate-codex", { token: internalToken });
    const verifyRotation = async () => {
      requireFixture((await rotate()).result === "saved");
      requireFixture((await rotate()).result === "unchanged");
    };
    phase = "first-save";
    await verifyRotation();
    await stop();
    await start();
    phase = "restart";
    await verifyRotation();
    phase = "interrupted-save";
    const interruptedToken = makeToken();
    rememberToken(interruptedToken);
    dropSaveReply = true;
    requireFixture((await dispatch("rotate-codex", { token: interruptedToken })).result === "save_unconfirmed");
    requireFixture(!dropSaveReply);
    requireFixture((await rotate()).result === "reconciliation_required");
    await stop();
    await copyFile(backup, database);
    await start();
    phase = "restored-state";
    requireFixture((await readRows()).find(row => row.name === target.name)?.api_keys[0] === baselineTarget.api_keys[0]);
    await verifyRotation();

    phase = "ipc";
    const waitForReadback = attachRotationFixture(process, { dispatch, readRows, target, originalOther, rememberToken });
    try {
      process.send({ type: "ready" });
      requireFixture(await Promise.race([stopped.then(() => true), exited.then(() => false)]));
    } finally {
      await waitForReadback();
    }
  } finally {
    await stop();
  }

  phase = "redaction";
  requireFixture(logSize <= 256 * 1024);
  const check = (bytes, acknowledgement = false) => {
    for (const secret of secrets) {
      if (secret.length >= 24) requireFixture(!bytes.includes(secret));
    }
    if (!acknowledgement) {
      for (const digest of digests) requireFixture(!bytes.includes(digest));
    }
  };
  for (const chunks of logs) check(Buffer.concat(chunks));
  for (const entry of await readdir(state, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    check(await readFile(path), path === join(acknowledgementDir, codexAcknowledgementFilename));
  }
}

const invoked = process.argv[1] === fileURLToPath(import.meta.url);
if (invoked && process.pid === 1 && process.connected) {
  try {
    await qualify(process.argv[2], process.argv[3]);
  } catch {
    if (process.connected) process.send({ type: "failed", phase });
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
} else if (invoked) {
  process.exitCode = 1;
}
