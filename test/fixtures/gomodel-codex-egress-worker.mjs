import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { open, readlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";
import { codexBasePath, codexResponsesPath } from "../../lib/gomodel-egress-relay.mjs";
import { createQualificationPeer } from "../../scripts/gomodel-qualification-ipc.mjs";
import { openLoopback, readFixtureJson, requestLoopbackJson } from "../../scripts/gomodel-qualification-runtime.mjs";

const provider = "fixture-codex";
const model = "fixture-model";
const selectedModel = provider + "/" + model;
const gateway = "http://127.0.0.1:18080";
const responsesRoute = "/v1/responses";
const placeholder = process.env.FIXTURE_PLACEHOLDER;
const master = process.env.FIXTURE_MASTER;
const failure = () => new Error("fixture request failed");
let phase = "namespace";

function requireFixture(condition) {
  if (!condition) throw failure();
}

function auth(token, headers) {
  return { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers };
}

function errorResponse(res, status) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end('{"error":{"message":"fixture egress unavailable"}}');
}

async function qualify(state, binary) {
  requireFixture(process.pid === 1 && process.connected && master && placeholder);
  const ip = (...args) => execFileSync("/usr/bin/ip", args, { encoding: "utf8", timeout: 2000 });
  const links = JSON.parse(ip("-j", "link", "show"));
  requireFixture(links.length === 1 && links[0].ifname === "lo");
  ip("link", "set", "lo", "up");
  process.umask(0o077);

  const disconnected = once(process, "disconnect");
  let ingressKey;
  const nativeRequest = (scenario, stream) => {
    requireFixture(typeof scenario === "string" && /^[a-z-]{1,24}$/.test(scenario));
    const withSession = scenario === "buffered";
    return {
      method: "POST", idleMs: 6500,
      headers: auth(ingressKey, {
        "ChatGPT-Account-Id": "caller-account",
        "Idempotency-Key": "fixture-" + scenario,
        ...(withSession && { "Session-Id": "fixture-session" }),
      }),
      body: {
        model: selectedModel, input: scenario, instructions: "Synthetic instructions.", stream, store: withSession,
        temperature: 0.4, metadata: { trace: "fixture-client" },
        ...(withSession && { prompt_cache_key: "fixture-cache" }),
      },
    };
  };
  const peer = createQualificationPeer(process, (op, scenario) => {
    if (op !== "responses") return { status: 403, body: null };
    return requestLoopbackJson(gateway + responsesRoute, nativeRequest(scenario, false));
  }, async (op, scenario, signal) => {
    requireFixture(op === "responses");
    const response = await openLoopback(gateway + responsesRoute, { ...nativeRequest(scenario, true), signal });
    if (response.statusCode !== 200 || response.headers["content-type"]?.split(";")[0] !== "text/event-stream") {
      response.destroy();
      throw failure();
    }
    return { type: "text/event-stream", body: response };
  });

  const adapter = createServer((req, res) => {
    void adapt(req, res).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else errorResponse(res, 502);
    });
  });
  async function adapt(req, res) {
    const { authorization, "content-type": type, "chatgpt-account-id": account, "session-id": session } = req.headersDistinct;
    if (req.method !== "POST" || req.url !== codexResponsesPath ||
        authorization?.length !== 1 || authorization[0] !== "Bearer " + placeholder ||
        type?.length !== 1 || type[0] !== "application/json" ||
        account?.length !== 1 || account[0] !== "fixture-placeholder-account" ||
        (session && session.length !== 1)) return errorResponse(res, 403);
    const body = await readFixtureJson(req);
    if (body?.model !== model || body.stream !== true || body.store !== false) return errorResponse(res, 403);
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    try {
      const stream = await peer.stream("codex-upstream", { body, sessionId: session?.[0] }, controller.signal);
      res.writeHead(200, { "Content-Type": stream.type });
      await pipeline(stream.body, res, { signal: controller.signal });
    } finally {
      controller.abort();
    }
  }

  let backend, exited;
  try {
    phase = "configuration";
    adapter.listen(0, "127.0.0.1");
    await once(adapter, "listening");
    const adapterBase = "http://127.0.0.1:" + adapter.address().port + codexBasePath;
    await writeFile(join(state, "config.yaml"), JSON.stringify({
      server: {
        port: new URL(gateway).port, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
        realtime_enabled: false, enable_passthrough_routes: false,
      },
      admin: { endpoints_enabled: true, ui_enabled: false },
      offline: true, resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
      storage: { type: "sqlite", sqlite: { path: join(state, "fixture.sqlite") } },
      logging: { enabled: false, log_bodies: false, log_headers: false },
      session: { enabled: true, auto_detect: false, builtin_rules: true },
      providers: {
        [provider]: {
          type: "chatgpt", api_key: "${CHATGPT_API_KEY}", base_url: adapterBase,
          models: [model], models_mode: "allowlist", billable: false, session_sticky_keys: false,
        },
      },
    }), { flag: "wx", mode: 0o600 });

    phase = "gateway-startup";
    const log = await open(join(state, "gateway.log"), "wx", 0o600);
    try {
      backend = spawn(binary, [], {
        cwd: state, stdio: ["ignore", log.fd, log.fd],
        env: {
          PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state, GOMODEL_OFFLINE: "true",
          GOMODEL_MASTER_KEY: master, CHATGPT_API_KEY: placeholder,
          GOMODEL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        },
      });
      exited = once(backend, "close").catch(() => [null]);
    } finally {
      await log.close();
    }
    const call = (path, token, method, body) => requestLoopbackJson(gateway + path, { headers: auth(token), method, body });
    const deadline = performance.now() + 12_000;
    while (true) {
      const verified = await call("/v1/auth/verify", master).catch(() => null);
      if (verified?.status === 200 && verified.body?.method === "master_key") break;
      requireFixture(backend.exitCode === null && !backend.signalCode && process.connected && performance.now() < deadline);
      await pause(80);
    }

    phase = "credential-separation";
    const list = await call("/admin/provider-credentials", master);
    const row = list.body?.[0];
    requireFixture(list.status === 200 && list.body.length === 1 && row?.name === provider &&
      row.type === "chatgpt" && row.managed === true && row.enabled === true && !row.api_keys);
    const key = await call("/admin/auth-keys", master, "POST", {
      name: "fixture-codex-inference", allowed_models: [selectedModel], user_path: "/projects/fixture-codex",
      dashboard_access: false, passthrough_access: false,
    });
    requireFixture(key.status === 201 && typeof key.body?.value === "string" &&
      key.body.allowed_models?.length === 1 && key.body.allowed_models[0] === selectedModel);
    ingressKey = key.body.value;
    requireFixture(new Set([master, placeholder, ingressKey]).size === 3);
    requireFixture((await call("/admin/provider-credentials", ingressKey)).status === 403);
    const adapterControl = await requestLoopbackJson(adapterBase + "/responses", {
      method: "POST", headers: auth(ingressKey), body: { model, stream: true, store: false },
    });
    requireFixture(adapterControl.status === 403);
    requireFixture((await call(responsesRoute, placeholder, "POST", { model: selectedModel, input: "denied" })).status === 401);
    const otherModel = await call(responsesRoute, ingressKey, "POST", {
      model: provider + "/other-model", input: "denied",
    });
    requireFixture(otherModel.status === 404 && otherModel.body?.error?.code === "model_not_found");

    phase = "serving";
    process.send({ type: "ready", namespace: await readlink("/proc/self/ns/net") });
    requireFixture(await Promise.race([disconnected.then(() => true), exited.then(() => false)]));
  } finally {
    adapter.closeAllConnections();
    adapter.close();
    if (backend) {
      backend.kill("SIGTERM");
      const [code, signal] = await exited;
      requireFixture(code === 0 && !signal);
    }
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
