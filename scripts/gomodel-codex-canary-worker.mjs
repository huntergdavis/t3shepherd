import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";
import { canaryRefused, codexCanary as canary } from "../lib/gomodel-codex-canary.mjs";
import { providerCredentialPath } from "../lib/gomodel-codex-operator.mjs";
import { codexBasePath } from "../lib/gomodel-egress-relay.mjs";
import {
  codexFixture, codexFixtureBearer, codexFixtureProvider, readCodexFixtureRequest,
} from "./gomodel-codex-qualification-fixture.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { openLoopback, requestLoopbackJson } from "./gomodel-qualification-runtime.mjs";

const origin = "http://127.0.0.1:18080";
const synthetic = () => randomBytes(32).toString("hex");
const httpOutcomes = { 200: "http_200", 403: "http_403", 502: "http_502" };

async function run(state) {
  if (process.pid !== 1 || !process.connected) throw canaryRefused();
  const ip = (...args) => execFileSync("/usr/bin/ip", args, { encoding: "utf8", timeout: 2000 });
  const links = JSON.parse(ip("-j", "link", "show"));
  if (links.length !== 1 || links[0].ifname !== "lo") throw canaryRefused();
  ip("link", "set", "lo", "up");
  const disconnected = once(process, "disconnect");
  const master = synthetic();
  const placeholder = codexFixtureBearer(codexFixture.placeholderAccount);
  const headers = key => ({ Authorization: "Bearer " + key, "Content-Type": "application/json" });
  const call = (path, key, method, body) => requestLoopbackJson(origin + path, { method, headers: headers(key), body });
  const observed = { status: null, adapterCalls: 0, adapterMatches: 0, adapterOutcome: "not_observed" };
  let key;
  async function placeholderOnly() {
    const { status, body } = await call(providerCredentialPath, master);
    const row = body?.[0];
    return status === 200 && body?.length === 1 && row?.name === canary.provider &&
      row.type === "chatgpt" && row.managed === true && row.enabled === true && !row.api_keys;
  }
  const peer = createQualificationPeer(process, async op => {
    if (op === "placeholder-only" && key) return await placeholderOnly();
    if (op === "observed" && key) return observed;
    return { status: 403 };
  }, async (op, body, signal) => {
    if (!key || op !== "responses") throw canaryRefused();
    const response = await openLoopback(origin + canary.route, {
      method: "POST", headers: headers(key), body, signal, idleMs: 20_000,
    });
    observed.status = response.statusCode;
    if (response.statusCode !== 200 || response.headers["content-type"]?.split(";")[0] !== "text/event-stream") {
      response.destroy();
      throw canaryRefused();
    }
    return { type: "text/event-stream", body: response };
  }, 22_000);
  const adapter = createServer({ headersTimeout: 5000, requestTimeout: 8000 }, (req, res) => {
    if (++observed.adapterCalls === 1) {
      // writeHead can buffer headers, so record how the response actually ends.
      res.once("finish", () => { observed.adapterOutcome = httpOutcomes[res.statusCode] ?? "not_observed"; });
      res.once("close", () => {
        if (observed.adapterOutcome === "not_observed") observed.adapterOutcome = "transport_close";
      });
    }
    void (async () => {
      const request = await readCodexFixtureRequest(req, placeholder, canary.model);
      if (!request) return res.writeHead(403).end();
      observed.adapterMatches++;
      const controller = new AbortController();
      res.once("close", () => { if (!res.writableFinished) controller.abort(); });
      const stream = await peer.stream("codex-upstream", request.body, controller.signal);
      res.writeHead(200, { "Content-Type": stream.type });
      await pipeline(stream.body, res, { signal: controller.signal });
    })().catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(502).end();
    });
  });
  let backend, exited;
  try {
    adapter.listen(0, "127.0.0.1");
    await once(adapter, "listening");
    const base = "http://127.0.0.1:" + adapter.address().port + codexBasePath;
    await writeFile(join(state, "config.yaml"), JSON.stringify({
      server: {
        port: new URL(origin).port, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
        realtime_enabled: false, enable_passthrough_routes: false,
      },
      admin: { endpoints_enabled: true, ui_enabled: false },
      offline: true, resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
      storage: { type: "sqlite", sqlite: { path: join(state, "canary.sqlite") } },
      logging: { enabled: false, log_headers: false, log_bodies: false },
      usage: { enabled: true, flush_interval: 1 },
      providers: { [canary.provider]: codexFixtureProvider(base, canary.model) },
    }), { flag: "wx", mode: 0o600 });
    // Give GoModel the executable the supervisor verified, inherited on fd 4.
    backend = spawn("/proc/self/fd/3", [], { cwd: state, stdio: ["ignore", "ignore", "ignore", 4], env: {
      PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state, GOMODEL_OFFLINE: "true",
      GOMODEL_MASTER_KEY: master, CHATGPT_API_KEY: placeholder, GOMODEL_ENCRYPTION_KEY: synthetic(),
    } });
    exited = once(backend, "close");
    void exited.catch(() => {});
    const deadline = performance.now() + 12_000;
    while (true) {
      const result = await call("/v1/auth/verify", master).catch(() => null);
      if (result?.status === 200 && result.body?.method === "master_key") break;
      if (!process.connected || backend.exitCode !== null || backend.signalCode || performance.now() >= deadline) {
        throw canaryRefused();
      }
      await pause(80);
    }
    if (!await placeholderOnly()) throw canaryRefused();
    const issued = await call("/admin/auth-keys", master, "POST", {
      name: "codex-canary-inference", allowed_models: [canary.selectedModel], user_path: canary.userPath,
      dashboard_access: false, passthrough_access: false,
    });
    key = issued.body?.value;
    if (issued.status !== 201 || typeof key !== "string" ||
        new Set([key, placeholder, master]).size !== 3 ||
        issued.body.allowed_models?.length !== 1 || issued.body.allowed_models[0] !== canary.selectedModel ||
        issued.body.user_path !== canary.userPath || (await call(providerCredentialPath, key)).status !== 403) {
      throw canaryRefused();
    }
    process.send({ type: "ready", namespace: await readlink("/proc/self/ns/net") });
    if (!await Promise.race([disconnected.then(() => true), exited.then(() => false)])) throw canaryRefused();
  } finally {
    adapter.close();
    adapter.closeAllConnections();
    if (backend) {
      backend.kill("SIGTERM");
      const [code, signal] = await exited;
      if (code !== 0 || signal) throw canaryRefused();
    }
  }
}

process.umask(0o077);
try {
  if (process.argv.length !== 2) throw canaryRefused();
  await run(process.cwd());
} catch {
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
