import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPiStreamObservation } from "../lib/gomodel-pi-stream-observation.mjs";
import { openLoopback, readFixtureJson } from "./gomodel-qualification-runtime.mjs";
import { until } from "./gomodel-pi-native-t3.mjs";

const chat = "/v1/chat/completions";
const refuse = reason => Object.assign(new Error("pi_native_gateway_refused"), { reason });
const random = () => randomBytes(32).toString("hex");

// Observe the wire without retaining completed frames or altering forwarding.
export function observePiGatewaySse() {
  const decode = new TextDecoder("utf-8", { fatal: true });
  let buffered = "", completionId, tokens;
  let text = false, doneFrames = 0;
  const stream = createPiStreamObservation();

  function observeFrame(frame) {
    const data = frame.split(/\r?\n/)
      .filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n").trimEnd();
    if (!data) return;
    if (doneFrames) throw refuse("data-after-done");
    if (data === "[DONE]") { doneFrames++; return; }
    const value = JSON.parse(data);
    stream.record(value);
    if (typeof value.id === "string") {
      if (!value.id.length || value.id.length > 512 || (completionId && value.id !== completionId)) throw refuse("completion-id");
      completionId = value.id;
    }
    if (value.choices?.some(choice => choice.delta?.content)) text = true;
    if (value.usage) {
      const values = [value.usage.prompt_tokens, value.usage.completion_tokens, value.usage.total_tokens];
      if (!values.every(count => Number.isSafeInteger(count) && count >= 0)) throw refuse("invalid-usage");
      tokens = values;
    }
  }

  return {
    progress: stream.snapshot,
    write(chunk) {
      const delimiter = /\r?\n\r?\n/g;
      delimiter.lastIndex = Math.max(0, buffered.length - 3);
      buffered += decode.decode(chunk, { stream: true });
      let consumed = 0;
      for (const match of buffered.matchAll(delimiter)) {
        observeFrame(buffered.slice(consumed, match.index));
        consumed = match.index + match[0].length;
      }
      buffered = buffered.slice(consumed);
    },
    finish() {
      if (buffered || decode.decode()) throw refuse("partial-frame");
      if (doneFrames !== 1) throw refuse("missing-done");
      if (!completionId) throw refuse("completion-id");
      if (!text) throw refuse("missing-text");
      if (!tokens) throw refuse("missing-usage");
      return { completionId, tokens, text, doneFrames };
    },
  };
}

// A completed native run and upstream stream do not establish gateway EOF.
export function watchPiGatewayResponse(response) {
  const captured = { status: response.statusCode, state: "reading" };
  let observer = observePiGatewaySse();
  let rejected;
  response.on("data", chunk => {
    if (!observer) return;
    try { observer.write(chunk); }
    catch (error) {
      rejected = error.reason ?? "invalid-frame";
    } finally {
      captured.stream = observer.progress();
      if (rejected) observer = undefined;
    }
  });
  response.once("end", () => {
    try {
      if (!response.complete) throw refuse("incomplete-http");
      if (response.headers["content-type"]?.split(";", 1)[0] !== "text/event-stream") throw refuse("unexpected-media");
      if (!observer) throw refuse(rejected);
      Object.assign(captured, observer.finish(), { cleanEof: true, state: "clean" });
    } catch (error) {
      Object.assign(captured, { cleanEof: false, state: error.reason ?? "invalid-frame" });
    } finally { observer = undefined; }
  });
  response.once("close", () => {
    if (captured.state === "reading") Object.assign(captured, { cleanEof: false, state: "closed-before-end" });
    observer = undefined;
  });
  return captured;
}

export async function startNativePiGateway({ plan, bridge, work, gatewayPort, signal, forceRequested, onForcedExit }) {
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
    server: { port: String(port), stream_stall_timeout: 0, auth_verify_enabled: true, master_key: master,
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
  const childExit = new AbortController();
  void exited.then(() => childExit.abort(), error => childExit.abort(error));
  const starting = signal ? AbortSignal.any([signal, childExit.signal]) : childExit.signal;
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
    observation = watchPiGatewayResponse(response);
  }
  const channel = "http.client.response.finish";
  function shutdown() {
    return stopping ??= (async () => {
      unsubscribe(channel, watch);
      if (proxy.listening) {
        const closed = once(proxy, "close");
        proxy.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
      const running = () => child.exitCode === null && child.signalCode === null;
      const signalled = running() && child.kill("SIGTERM");
      let forced = false;
      const force = forceRequested && signalled && until(forceRequested, "explicit gateway force rollback", null, childExit.signal)
        .then(() => { forced = running() && child.kill("SIGKILL"); })
        .catch(() => {});
      const [code, exitSignal] = await exited;
      await force;
      if (!(Number.isInteger(code) && exitSignal === null) &&
          !(code === null && typeof exitSignal === "string")) throw refuse("unverified-exit");
      if (forced && exitSignal === "SIGKILL") onForcedExit?.();
      return { clean: signalled && code === 0 && exitSignal === null };
    })();
  }
  async function stop() {
    if (!(await shutdown()).clean) throw refuse("unclean-exit");
  }
  const request = (path, body) => openLoopback("http://127.0.0.1:" + port + path, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer " + master, "content-type": "application/json" },
    body, signal: starting, idleMs: 0,
  });
  try {
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw refuse();
      const response = await request("/v1/auth/verify").catch(() => undefined);
      return response?.statusCode === 200 && (await readFixtureJson(response)).method === "master_key";
    }, "GoModel startup", null, starting);
    const response = await request("/admin/auth-keys", {
      name: "pi-stage", allowed_models: [lane.model], passthrough_access: false, dashboard_access: false,
    });
    const receipt = await readFixtureJson(response);
    if (response.statusCode !== 201 || receipt.allowed_models?.length !== 1 ||
        receipt.allowed_models[0] !== lane.model || receipt.passthrough_access || receipt.dashboard_access ||
        receipt.user_path || typeof receipt.value !== "string") throw refuse();
    proxy.listen(gatewayPort, "127.0.0.1");
    await once(proxy, "listening");
    subscribe(channel, watch);
    return {
      origin, key: receipt.value, pid: child.pid, stop, stopForRollback: shutdown,
      processState: () => child.exitCode === null && child.signalCode === null ? "exit-not-observed" : "exited",
      traffic: () => packets,
      progress: () => ({ gatewayStatus: observation?.status, gatewayCleanEof: observation?.cleanEof,
        gatewayObservation: observation?.duplicate ? "duplicate-response" : observation?.state, gatewayStream: observation?.stream }),
      wire() {
        if (!observation?.cleanEof || observation.duplicate) throw refuse();
        const { state, stream, ...wire } = observation;
        return { ...wire, alias: lane.model, textBeforeCompletion: true, catalogCalls: 0, upstreamAttempts: 1 };
      },
      rearm() {
        if (!observation?.cleanEof || observation.duplicate) throw refuse("unsettled-observation");
        observation = undefined;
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
