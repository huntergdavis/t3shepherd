import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { until } from "./gomodel-pi-native-t3.mjs";

const chat = "/v1/chat/completions";
const refuse = () => new Error("pi_native_gateway_refused");
const random = () => randomBytes(32).toString("hex");

export async function startNativePiGateway({ plan, bridge, work, gatewayPort }) {
  const dir = join(work, "gateway");
  await mkdir(dir, { mode: 0o700 });
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  if (port === gatewayPort) throw refuse();
  const dbFile = join(dir, "usage.sqlite");
  const master = random();
  const { lane } = plan;
  await writeFile(join(dir, "config.yaml"), JSON.stringify({
    server: { port: String(port), auth_verify_enabled: true, master_key: master,
      user_path_header: "X-GoModel-User-Path", realtime_enabled: false, enable_passthrough_routes: false },
    offline: true,
    resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
    storage: { type: "sqlite", sqlite: { path: dbFile } },
    usage: { enabled: true, flush_interval: 1 },
    logging: { enabled: false, log_headers: false, log_bodies: false },
    tagging: { headers: [{ header: "X-GoModel-Labels", delimiter: ",", do_not_pass: true }] },
    providers: { [lane.mappedProvider]: { type: "openai", base_url: bridge.origin + "/v1", api_key: bridge.key,
      models: [lane.mappedModel], models_mode: "allowlist" } },
    virtual_models: [{ source: lane.model, target: lane.mappedProvider + "/" + lane.mappedModel }],
  }), { mode: 0o600, flag: "wx" });
  const child = spawn(plan.artifacts.gateway, [], { cwd: dir, stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, GOMODEL_OFFLINE: "true" } });
  const exited = once(child, "close");
  void exited.catch(() => {});
  const sockets = new Set();
  let packets = 0;
  const proxy = createServer(socket => {
    packets++;
    const remote = createConnection(port, "127.0.0.1");
    for (const connection of [socket, remote]) {
      sockets.add(connection);
      connection.once("close", () => { sockets.delete(connection); socket.destroy(); remote.destroy(); });
      connection.on("error", () => { socket.destroy(); remote.destroy(); });
    }
    socket.on("data", () => { packets++; });
    socket.pipe(remote).pipe(socket);
  });

  let stopping, observation;
  const origin = "http://127.0.0.1:" + gatewayPort;
  function watch({ request, response }) {
    if (request.getHeader("host") !== new URL(origin).host || request.path !== chat) return;
    if (observation) { observation.duplicate = true; return; }
    const captured = observation = { status: response.statusCode, doneFrames: 0 };
    const parts = [];
    let size = 0;
    response.on("data", chunk => {
      size += chunk.length;
      if (size <= 8 * 1024 * 1024) parts.push(chunk);
    });
    response.on("end", () => {
      try {
        if (size > 8 * 1024 * 1024 || !response.complete ||
            response.headers["content-type"]?.split(";", 1)[0] !== "text/event-stream") throw refuse();
        const ids = new Set();
        for (const line of Buffer.concat(parts).toString("utf8").split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") { captured.doneFrames++; continue; }
          const frame = JSON.parse(data);
          if (typeof frame.id === "string") ids.add(frame.id);
          if (frame.choices?.some(choice => choice.delta?.content) && !captured.doneFrames) captured.text = true;
          if (frame.usage) captured.tokens = [frame.usage.prompt_tokens, frame.usage.completion_tokens, frame.usage.total_tokens];
        }
        if (ids.size !== 1 || captured.doneFrames !== 1 || !captured.text) throw refuse();
        [captured.completionId] = ids;
        captured.cleanEof = true;
      } catch { captured.cleanEof = false; }
    });
  }
  const channel = "http.client.response.finish";
  function stop() {
    return stopping ??= (async () => {
      unsubscribe(channel, watch);
      if (proxy.listening) {
        const closed = once(proxy, "close");
        proxy.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
      const forced = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        const signalled = child.exitCode === null && child.signalCode === null && child.kill("SIGTERM");
        const [code, signal] = await exited;
        if (!signalled || code !== 0 || signal) throw refuse();
      } finally { clearTimeout(forced); }
    })();
  }
  const request = (path, body) => fetch("http://127.0.0.1:" + port + path, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer " + master, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(4000),
  });
  try {
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw refuse();
      const response = await request("/v1/auth/verify").catch(() => undefined);
      return response?.ok && (await response.json()).method === "master_key";
    }, "GoModel startup");
    const response = await request("/admin/auth-keys", {
      name: "pi-stage", allowed_models: [lane.model], passthrough_access: false, dashboard_access: false,
    });
    const receipt = await response.json();
    if (response.status !== 201 || receipt.allowed_models?.length !== 1 ||
        receipt.allowed_models[0] !== lane.model || receipt.passthrough_access || receipt.dashboard_access ||
        receipt.user_path || typeof receipt.value !== "string") throw refuse();
    proxy.listen(gatewayPort, "127.0.0.1");
    await once(proxy, "listening");
    subscribe(channel, watch);
    return {
      origin, key: receipt.value, pid: child.pid, stop,
      traffic: () => packets,
      wire() {
        if (!observation?.cleanEof || observation.duplicate) throw refuse();
        return { ...observation, alias: lane.model, textBeforeCompletion: true, catalogCalls: 0, upstreamAttempts: 1 };
      },
      rows() {
        const db = new DatabaseSync(dbFile, { readOnly: true });
        try {
          return db.prepare("SELECT * FROM usage").all().map(row => {
            const labels = JSON.parse(row.labels).sort();
            if (JSON.stringify(labels) !== JSON.stringify(["project:" + lane.project, "provider:pi", "role:" + lane.role])) throw refuse();
            return { scope: row.user_path, provider: row.provider_name, model: row.model, endpoint: row.endpoint,
              gatewayRequestId: row.request_id, completionId: row.provider_id,
              tokens: [row.input_tokens, row.output_tokens, row.total_tokens] };
          });
        } finally { db.close(); }
      },
    };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
