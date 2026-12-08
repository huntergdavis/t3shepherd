// Copied as approved bytes into worker custody. Keep imports self-contained.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, open, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createServer, request } from "node:http";
import { connect as connectTcp, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";

const exec = promisify(execFile);
const messages = "/v1/messages";
export const messagePath = path => path === messages || path === messages + "?beta=true";
const secret = () => randomBytes(32).toString("hex");
const sha = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reject = () => new Error("claude_site_refused");
const bounded = (value, size) => typeof value === "string" && value.length > 0 && value.length <= size;
export const tokenEquals = (value, expected) => typeof value === "string" &&
  Buffer.byteLength(value) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
export const loopback = server => "http://127.0.0.1:" + server.address().port;
const terminalRun = run => run.completedAt && ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(run.status);
const active = run => run.status === "running" && !run.completedAt;
const shaFile = bytes => createHash("sha256").update(bytes).digest("hex");
const environmentMap = rows => Object.fromEntries(rows.map(row => [row.name, row.value]));
const stoppedEnvironment = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"];

function requireSite(value) {
  if (!value) throw reject();
}

async function until(probe, { signal } = {}) {
  for (;;) {
    signal?.throwIfAborted();
    const result = await probe();
    if (result) return result;
    await delay(40, undefined, { signal });
  }
}

export async function reconcileRunInterruption(project, interrupt, runId, isActive) {
  requireSite(typeof runId === "string" && runId);
  async function settled() {
    const { runs } = await project();
    const exact = runs.find(run => run.id === runId);
    requireSite(exact && !runs.some(run => run.id !== runId && isActive(run)));
    return terminalRun(exact);
  }
  if (await settled()) return;
  try { await interrupt(); }
  catch (error) {
    // The native command can refuse a run that finished between reads.
    if (await settled()) return;
    throw error;
  }
  await until(settled);
}

export async function interruptRun(server, threadId, runId) {
  requireSite(bounded(runId, 128));
  const project = () => server.rpc("orchestration.getThreadProjection", { threadId });
  return reconcileRunInterruption(project, () => server.rpc("orchestration.dispatchCommand", {
    type: "run.interrupt", commandId: randomUUID(), threadId, runId,
  }), runId, active);
}

export async function listener(handler) {
  const server = createServer({ headersTimeout: 0, requestTimeout: 0 }, (req, res) => {
    void handler(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

export async function closeListener(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

export function managedChild(executable, args, cwd, env, { t3Shutdown = false } = {}) {
  const child = spawn(executable, args, { cwd, env, stdio: "ignore" });
  const closed = new Promise(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }));
    child.on("error", () => {});
  });
  let stopping;
  return { child, stop: () => stopping ??= (async () => {
    const signalled = child.exitCode === null && child.signalCode === null && child.kill("SIGTERM");
    const result = await closed;
    // Stock T3 reports 130 for the requested shutdown of its native command.
    const expectedExit = result.signal === "SIGTERM" || result.code === 0 || (t3Shutdown && result.code === 130);
    if (!signalled || !expectedExit) {
      throw Object.assign(reject(), { exitCode: result.code, exitSignal: result.signal });
    }
  })() };
}

async function closedPort(origin) {
  const url = new URL(origin);
  const socket = connectTcp({ host: url.hostname, port: Number(url.port) });
  try {
    await once(socket, "connect");
  } catch (error) {
    if (error.code === "ECONNREFUSED") return;
  } finally { socket.destroy(); }
  throw reject();
}

export function nativeRpc(ws) {
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    try {
      for (const frame of [JSON.parse(data)].flat()) {
        if (frame._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (frame._tag === "Exit") pending.get(String(frame.requestId))?.(frame.exit);
      }
    } catch { ws.close(); }
  });
  ws.addEventListener("close", () => {
    for (const finish of pending.values()) finish(null);
  });
  return async (tag, payload) => {
    requireSite(ws.readyState === WebSocket.OPEN);
    const id = String(++sequence);
    try {
      const reply = await new Promise(resolve => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
      requireSite(reply?._tag === "Success");
      return reply.value;
    } finally {
      pending.delete(id);
    }
  };
}

async function requestJson(url, { method = "GET", token, body, signal } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const response = await new Promise((resolve, rejectPromise) => {
    const req = request(url, { method, signal, agent: false, headers: {
      ...(token && { authorization: "Bearer " + token }),
      ...(payload && { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
      "x-t3-orchestration-protocol": "2",
    } }, resolve);
    req.once("error", rejectPromise);
    req.end(payload);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) };
}

async function startT3(plan, config, env, token, signal) {
  const { t3 } = plan.artifacts;
  const { cwd, environment } = plan.lane;
  if (!token) {
    const { stdout } = await exec(t3, ["auth", "session", "issue", "--base-dir", config.base,
      "--scope", "orchestration:operate", "--scope", "orchestration:read", "--token-only"],
    { cwd, env, signal });
    token = stdout.trim();
  }
  requireSite(bounded(token, 8192));
  const portProbe = createTcpServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const { port } = portProbe.address();
  await new Promise((resolve, rejectPromise) => portProbe.close(error => error ? rejectPromise(error) : resolve()));
  const origin = "http://127.0.0.1:" + port;
  const server = managedChild(t3, ["serve", "--base-dir", config.base, "--host", "127.0.0.1",
    "--port", String(port), "--no-browser"], cwd, env, { t3Shutdown: true });
  const exited = new AbortController();
  server.child.once("close", () => exited.abort(reject()));
  const starting = signal ? AbortSignal.any([signal, exited.signal]) : exited.signal;
  let ws, stopping;
  const stop = () => stopping ??= (async () => {
    ws?.close();
    try { await server.stop(); }
    finally { await closedPort(origin); }
  })();
  try {
    const reported = await until(async () => {
      requireSite(server.child.exitCode === null && server.child.signalCode === null);
      const result = await requestJson(origin + "/.well-known/t3/environment", { signal: starting }).catch(() => null);
      return result?.status === 200 && result.body.environmentId;
    }, { signal: starting });
    requireSite(reported === environment);
    const result = await requestJson(origin + "/api/auth/websocket-ticket/rpc",
      { token, method: "POST", body: {}, signal: starting });
    requireSite(result.status === 200 && bounded(result.body?.ticket, 8192));
    ws = new WebSocket("ws://127.0.0.1:" + port + "/ws?wsTicket=" +
      encodeURIComponent(result.body.ticket) + "&orchestrationProtocol=2");
    await once(ws, "open", { signal: starting });
    return { token, pid: server.child.pid, rpc: nativeRpc(ws), stop,
      processState: () => server.child.exitCode === null && server.child.signalCode === null ? "running" : "exited" };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function claudeProcess(t3, plan, signal) {
  const { cwd } = plan.lane;
  const binary = plan.artifacts.claude;
  return until(async () => {
    requireSite(t3.processState?.() !== "exited");
    const matches = [];
    for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name))) {
      const proc = "/proc/" + pid;
      try {
        if (await readlink(proc + "/exe") !== binary || await readlink(proc + "/cwd") !== cwd) continue;
        const argv = (await readFile(proc + "/cmdline", "utf8")).split("\0");
        if (!argv.includes("stream-json")) continue;
        let ancestor = Number(pid);
        const visited = new Set();
        while (ancestor > 1 && !visited.has(ancestor)) {
          visited.add(ancestor);
          const stat = await readFile("/proc/" + ancestor + "/stat", "utf8");
          ancestor = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
          if (ancestor === t3.pid) {
            matches.push({ pid: Number(pid), argv });
            break;
          }
        }
      } catch (error) {
        if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
      }
    }
    requireSite(matches.length <= 1);
    return matches[0];
  }, { signal });
}

export async function readBody(req) {
  requireSite(req.headersDistinct["content-type"]?.length === 1 &&
    req.headers["content-type"].split(";")[0] === "application/json" && !req.headers["content-encoding"]);
  const chunks = [];
  for await (const part of req) chunks.push(part);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export function messageHeaders(req) {
  const version = req.headersDistinct["anthropic-version"];
  const beta = req.headersDistinct["anthropic-beta"];
  requireSite(version?.length === 1 && (!beta || beta.length === 1));
  return { "content-type": "application/json", "anthropic-version": version[0],
    ...(beta && { "anthropic-beta": beta[0] }) };
}

function post(url, headers, body, signal) {
  const wire = JSON.stringify(body);
  return new Promise((resolve, rejectPromise) => {
    const req = request(url, { method: "POST", agent: false, signal,
      headers: { ...headers, "content-length": Buffer.byteLength(wire) } }, resolve);
    req.once("error", rejectPromise);
    req.end(wire);
  });
}

export function requestSignal(req, res, stageSignal) {
  const client = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) client.abort();
  });
  req.once("aborted", () => client.abort());
  return AbortSignal.any([client.signal, stageSignal]);
}

function tokenUsage(usage, next) {
  for (const key of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
    if (next?.[key] !== undefined) {
      requireSite(Number.isSafeInteger(next[key]) && next[key] >= 0);
      usage[key] = next[key];
    }
  }
  if (next?.cache_creation) usage.cache_creation = next.cache_creation;
}

export async function* observeSse(source, wire, onStop, model) {
  let pending = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const usage = {};
  let firstText;
  for await (const chunk of source) {
    pending += decoder.decode(chunk, { stream: true });
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const end = separator.index + separator[0].length;
      const frame = pending.slice(0, end);
      pending = pending.slice(end);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (data) {
        const event = JSON.parse(data);
        if (event.type === "message_start") {
          requireSite(!wire.messageId && bounded(event.message?.id, 128) && event.message.model === model);
          wire.messageId = event.message.id;
          tokenUsage(usage, event.message.usage);
        } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
          firstText ??= event.delta.text;
        } else if (event.type === "message_delta") tokenUsage(usage, event.usage);
        else if (event.type === "message_stop") {
          requireSite(wire.stopEvents === 0 && typeof firstText === "string" && firstText.length > 0 && wire.messageId);
          wire.stopEvents++;
          await onStop(wire.messageId, firstText);
          wire.deltaBeforeCompletion = true;
        } else requireSite(event.type !== "error");
      }
      yield frame;
    }
  }
  requireSite(decoder.decode() === "" && pending === "" && source.complete && wire.stopEvents === 1);
  Object.assign(wire, {
    cleanEof: true, baseInput: usage.input_tokens, output: usage.output_tokens,
    create: usage.cache_creation_input_tokens ?? null, read: usage.cache_read_input_tokens ?? null,
    create5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? null,
    create1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
  });
}

export function usageRows(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`SELECT request_id, provider_id, endpoint, provider_name, model, user_path, labels,
      cache_type, input_tokens, output_tokens, total_tokens, raw_data FROM usage`).all();
  } finally { db.close(); }
}

export async function transcriptIdentity(profile, messageId, requestId, privateLogin = false, nativeTurn, mark) {
  const root = join(profile, "projects");
  const ids = new Set();
  if (privateLogin) requireSite(await realpath(root) === root);
  for (const file of await readdir(root, { recursive: true })) {
    if (!file.endsWith(".jsonl")) continue;
    const path = join(root, file);
    let text;
    if (privateLogin) {
      requireSite(await realpath(path) === path);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        requireSite(info.isFile() && info.nlink === 1);
        text = await handle.readFile("utf8");
      } finally { await handle.close(); }
    } else {
      text = await readFile(path, "utf8");
    }
    for (const line of text.split("\n").filter(Boolean)) {
      const row = JSON.parse(line);
      if (row.type === "assistant" && row.message?.id === messageId &&
          (nativeTurn === undefined || row.uuid === nativeTurn)) {
        if (row.requestId !== requestId) {
          mark?.("transcript request id");
          throw reject();
        }
        ids.add(JSON.stringify([row.sessionId, row.uuid]));
      }
    }
  }
  if (ids.size !== 1) {
    mark?.(ids.size === 0 ? "transcript projected snapshot" : "transcript identity cardinality");
    throw reject();
  }
  return JSON.parse([...ids][0]);
}

export async function joinLegacyTranscript(database, profile, { threadId, runId, attemptId, itemId, providerTurnId,
  messageId, requestId }) {
  const matches = database.prepare(`
    SELECT json_extract(t.payload_json, '$.nativeTurnRef.nativeId') AS nativeTurn,
      json_extract(i.payload_json, '$.nativeItemRef.nativeId') AS nativeItem
    FROM orchestration_v2_projection_turn_items i
    JOIN orchestration_v2_projection_provider_turns t
      ON t.provider_turn_id = i.provider_turn_id AND t.thread_id = i.thread_id
    WHERE i.turn_item_id = ? AND i.thread_id = ? AND i.run_id = ?
      AND t.provider_turn_id = ? AND t.run_attempt_id = ?
  `).all(itemId, threadId, runId, providerTurnId, attemptId);
  const [item] = matches;
  const prefix = messageId + ":text:";
  requireSite(matches.length === 1 && typeof item.nativeTurn === "string" && item.nativeTurn &&
    typeof item.nativeItem === "string" && item.nativeItem.startsWith(prefix) &&
    /^\d+$/u.test(item.nativeItem.slice(prefix.length)));
  return transcriptIdentity(profile, messageId, requestId, false, item.nativeTurn);
}

export async function startGateway(plan, config, bridge, apiKey, signal) {
  const dir = join(config.tmp, "claude-gateway");
  const db = join(dir, "usage.sqlite");
  const master = secret();
  const port = config.site.gatewayPort;
  const origin = "http://127.0.0.1:" + port;
  await mkdir(dir, { mode: 0o700 });
  const gatewayConfig = join(dir, "config.yaml");
  await writeFile(gatewayConfig, JSON.stringify({
    server: { port: String(port), master_key: master, auth_verify_enabled: true,
      user_path_header: "x-gomodel-user-path", enable_passthrough_routes: true,
      enabled_passthrough_providers: ["anthropic"], realtime_enabled: false, stream_stall_timeout: 0 },
    offline: true,
    resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
    admin: { endpoints_enabled: true, ui_enabled: false },
    logging: { enabled: false, log_headers: false, log_bodies: false },
    tagging: { headers: [{ header: "x-gomodel-labels", delimiter: ",", do_not_pass: true }] },
    usage: { enabled: true, flush_interval: 1 },
    storage: { type: "sqlite", sqlite: { path: db } },
    providers: { anthropic: { type: "anthropic", base_url: bridge + "/v1", api_key: apiKey,
      models: [plan.lane.model, ...(config.site.outsideModel ? [config.site.outsideModel] : [])], models_mode: "allowlist" } },
  }), { flag: "wx", mode: 0o600 });
  const { child, stop } = managedChild(plan.artifacts.gateway, [], dir,
    { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, GOMODEL_OFFLINE: "true" });
  const exited = new AbortController();
  child.once("close", () => exited.abort(reject()));
  const starting = signal ? AbortSignal.any([signal, exited.signal]) : exited.signal;
  try {
    await until(async () => {
      requireSite(child.exitCode === null && child.signalCode === null);
      const result = await requestJson(origin + "/v1/auth/verify", { token: master, signal: starting }).catch(() => null);
      return result?.status === 200 && result.body.method === "master_key";
    }, { signal: starting });
    const allowed = ["anthropic/" + plan.lane.model];
    const { status, body } = await requestJson(origin + "/admin/auth-keys", { token: master, method: "POST", signal: starting,
      body: { name: "claude-stage", allowed_models: allowed, dashboard_access: false, passthrough_access: true } });
    requireSite(status === 201 && isDeepStrictEqual(body.allowed_models, allowed) &&
      body.passthrough_access === true && !body.dashboard_access && bounded(body.value, 512));
    return { db, origin, pid: child.pid, key: body.value,
      async stop() {
        try { await stop(); }
        finally {
          try { await closedPort(origin); }
          finally { await rm(gatewayConfig, { force: true }); }
        }
      } };
  } catch (error) {
    try { await stop(); }
    finally { await rm(gatewayConfig, { force: true }); }
    throw error;
  }
}

function sitePlan(plan, config) {
  const site = config.site;
  const { lane } = plan;
  requireSite(site && Number.isInteger(site.gatewayPort) && site.gatewayPort >= 1024 && site.gatewayPort <= 65535 &&
    bounded(site.directThread, 128) && site.directThread !== lane.thread &&
    Array.isArray(site.prompts) && site.prompts.length === 2 && site.prompts.every(text => typeof text === "string" && text.length > 0) &&
    /^claude-[a-z0-9.-]+$/.test(site.outsideModel) && site.outsideModel !== lane.model &&
    /^[a-z0-9][a-z0-9-]*$/.test(lane.project) && /^[a-z0-9][a-z0-9-]*$/.test(lane.role) &&
    lane.scope === "/projects/" + lane.project + "/roles/" + lane.role);
  return site;
}

async function recordFailure(config, phase, error) {
  // Persist the source line without storing exception text or request data.
  const line = String(error.stack).split("\n").slice(2)
    .find(frame => frame.includes("data:text/javascript") && !frame.includes("at requireSite "))?.match(/:(\d+):\d+\)?$/)?.[1];
  await appendFile(join(config.tmp, "claude-site-failures.jsonl"),
    JSON.stringify({ phase, line, status: error.status,
      exitCode: error.exitCode, exitSignal: error.exitSignal }) + "\n", { mode: 0o600 }).catch(() => {});
}

// The supervisor supplies the only bridge that can reach the provider.
export async function bindWorker(input) {
  try { return await bindSite(input); }
  catch (error) {
    await recordFailure(input.config, "bind", error);
    throw error;
  }
}

async function bindSite({ plan, config, signal }) {
  const site = sitePlan(plan, config);
  const { lane } = plan;
  const profileDir = join(config.tmp, "claude-profile");
  const baseline = await readFile(config.settings);
  requireSite(shaFile(baseline) === plan.baselineSha256);
  const selected = JSON.parse(baseline).providerInstances[lane.instance];
  requireSite(selected?.driver === "claudeAgent" && selected.config?.binaryPath === plan.artifacts.claude &&
    Array.isArray(selected.environment) && new Set(selected.environment.map(row => row.name)).size === selected.environment.length &&
    selected.environment.every(row => typeof row.name === "string" && typeof row.value === "string"));
  const directEnv = environmentMap(selected.environment);
  const directOrigin = new URL(directEnv.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com");
  const directLoopback = directOrigin.hostname === "127.0.0.1";
  // A loopback baseline must name the binding's non-forwarding probe.
  // A remote direct profile is inspected in the worker namespace with no route to it.
  requireSite(directLoopback ?
    directOrigin.protocol === "http:" && Number(directOrigin.port) === site.directHoldPort &&
      site.directHoldPort !== site.gatewayPort && Number.isInteger(site.directHoldPort) &&
      site.directHoldPort >= 1024 && site.directHoldPort <= 65535 :
    directOrigin.protocol === "https:" && !site.directHoldPort);
  requireSite(!Object.keys(directEnv).some(name => /proxy/i.test(name)));
  const baseEnv = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: config.base, TMPDIR: config.tmp,
    XDG_RUNTIME_DIR: config.tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    T3CODE_DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
  const selection = { instanceId: lane.instance, model: lane.model };
  const bridgeBearer = secret();
  const oauth = plan.upstream?.authMode === "oauth";
  // The staged CLI sees only the local shim bearer. Its OAuth mode supplies
  // the stock Messages shape and beta flags without a provider credential.
  const ingressBearer = oauth ? "sk-ant-oat01-" + secret() : secret();
  const gatewayProviderKey = secret();
  const labels = ["project:" + lane.project, "role:" + lane.role, "provider:claudeagent"];
  const scopedPrefix = "/attr/p/" + lane.project + "/r/" + lane.role + "/prov/claudeagent";
  const turns = [];
  const guard = (phase, operation) => async (...args) => {
    try { return await operation(...args); }
    catch (error) {
      if (phase === "bridge" || phase === "shim") trafficViolation = true;
      await recordFailure(config, phase, error);
      throw error;
    }
  };
  let shim, upstream, gateway, native, stopping, current, holdThird = false, thirdSeen = false;
  let shimRequests = 0, gatewayRequests = 0, bridgeRequests = 0;
  let trafficViolation = false;
  const project = (server = native, threadId = lane.thread) =>
    server.rpc("orchestration.getThreadProjection", { threadId });
  const dispatch = (server, threadId, text) => server.rpc("orchestration.dispatchCommand", {
    type: "message.dispatch", commandId: randomUUID(), threadId, messageId: randomUUID(), text,
    attachments: [], createdBy: "user", creationSource: "server", dispatchMode: { type: "start_immediately" },
  });

  async function forwardBridge(req, res, origin) {
    if (trafficViolation || req.method !== "POST" || !messagePath(req.url) || req.headersDistinct["x-api-key"]?.length !== 1 ||
        !tokenEquals(req.headers["x-api-key"], gatewayProviderKey) || !current || current.bridgeStarted) {
      trafficViolation = true;
      return res.writeHead(403).end();
    }
    const observed = current;
    observed.bridgeStarted = true;
    bridgeRequests++;
    const body = await readBody(req);
    requireSite(req.url === observed.wire.path);
    requireSite(["model", "stream", "max_tokens", "system", "tools", "messages"].every(field =>
      isDeepStrictEqual(body[field], observed.body[field])));
    const headers = messageHeaders(req);
    const breakpoint = body.system.findLastIndex(entry => entry.cache_control?.type === "ephemeral");
    requireSite(breakpoint >= 0);
    observed.wire.prefixSha256 = sha([body.model, headers, body.tools, body.system.slice(0, breakpoint + 1)]);
    const response = await post(origin + req.url, {
      ...headers, authorization: "Bearer " + bridgeBearer,
    }, body, requestSignal(req, res, signal));
    const requestId = response.headers["request-id"];
    if (response.statusCode !== 200 || !bounded(requestId, 128) ||
        response.headers["content-type"]?.split(";")[0] !== "text/event-stream") {
      response.destroy();
      throw Object.assign(reject(), { status: response.statusCode });
    }
    Object.assign(observed.wire, { upstreamId: requestId, upstreamPath: req.url });
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": requestId });
    await pipeline(response, res);
  }

  function gatewayHeaders(headers) {
    return { ...headers, authorization: "Bearer " + gateway.key,
      "x-gomodel-user-path": lane.scope, "x-gomodel-labels": labels.join(",") };
  }

  async function scopedRequest(req, res) {
    shimRequests++;
    const path = req.url.startsWith(scopedPrefix) && req.url.slice(scopedPrefix.length);
    if (req.method !== "POST" || !messagePath(path)) return res.writeHead(404).end();
    if (req.headersDistinct.authorization?.length !== 1 || req.headers["x-api-key"] !== undefined ||
        !tokenEquals(req.headers.authorization, "Bearer " + ingressBearer)) return res.writeHead(401).end();
    if (trafficViolation) return res.writeHead(403).end();
    const body = await readBody(req);
    if (body?.model !== lane.model || body.stream !== true) return res.writeHead(403).end();
    if (holdThird && !thirdSeen) { thirdSeen = true; return; }
    requireSite(!holdThird && !current && turns.length < 2);
    const view = await project();
    const runs = view.runs.filter(active);
    requireSite(runs.length === 1 && isDeepStrictEqual(runs[0].modelSelection, selection));
    const attempts = view.attempts.filter(row => row.runId === runs[0].id && !row.completedAt);
    requireSite(attempts.length === 1);
    const headers = messageHeaders(req);
    const gatewayPath = "/p/anthropic" + path;
    const wire = { path, gatewayPath, ingressId: randomUUID(), startedAt: Date.now(), stopEvents: 0 };
    const observed = { runId: runs[0].id, attemptId: attempts[0].id, body, wire };
    current = observed;
    try {
      gatewayRequests++;
      const response = await post(gateway.origin + gatewayPath, gatewayHeaders(headers), body, requestSignal(req, res, signal));
      const requestId = response.headers["request-id"];
      requireSite(response.statusCode === 200 && bounded(requestId, 128) && requestId === wire.upstreamId &&
        response.headers["content-type"]?.split(";")[0] === "text/event-stream");
      Object.assign(wire, { status: 200, sse: true, requestId });
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": requestId });
      await pipeline(Readable.from(observeSse(response, wire, async (messageId, firstText) => {
        const escaped = JSON.stringify(firstText).slice(1, -1);
        const item = await until(async () => {
          const projection = await project();
          return projection.runs.some(row => row.id === observed.runId && active(row)) &&
            projection.turnItems.find(row => row.runId === observed.runId && row.id.includes(messageId) &&
              JSON.stringify(row).includes(escaped));
        }, { signal });
        observed.itemId = item.id;
      }, lane.model)), res);
      wire.finishedAt = Date.now();
      turns.push(observed);
    } finally { current = undefined; }
  }

  async function observeDenials() {
    const results = [];
    for (const [target, path] of [["missing-bearer", messages], ["outside-model", messages],
      ["outside-model-beta", messages + "?beta=true"]]) {
      const count = usageRows(gateway.db).length;
      const before = bridgeRequests;
      const missing = target === "missing-bearer";
      if (!missing) gatewayRequests++;
      const response = await post(missing ? loopback(shim) + scopedPrefix + path : gateway.origin + "/p/anthropic" + path,
        missing ? { "content-type": "application/json" } :
          gatewayHeaders({ "content-type": "application/json", "anthropic-version": "2023-06-01" }),
        { model: missing ? lane.model : site.outsideModel, stream: true, max_tokens: 16,
          messages: [{ role: "user", content: "Bounded model access check." }] }, signal);
      const body = await Array.fromAsync(response);
      const code = missing ? undefined : JSON.parse(Buffer.concat(body)).error?.code;
      results.push({ target, status: response.statusCode, code, upstreamAdded: bridgeRequests - before,
        rowsAdded: usageRows(gateway.db).length - count });
    }
    return results;
  }

  async function exercise() {
    for (const prompt of site.prompts) {
      signal.throwIfAborted();
      const expected = turns.length + 1;
      await dispatch(native, lane.thread, prompt);
      const observation = await until(() => {
        requireSite(!trafficViolation);
        return turns[expected - 1];
      }, { signal });
      const projection = await until(async () => {
        const view = await project();
        return view.runs.some(run => run.id === observation.runId && run.status === "completed" && run.completedAt) && view;
      }, { signal });
      const completed = projection.attempts.find(row => row.id === observation.attemptId && row.completedAt);
      const providerTurn = projection.providerTurns.find(row => row.runAttemptId === observation.attemptId && row.tokenUsage);
      requireSite(completed && providerTurn?.id);
      observation.providerTurnId = providerTurn.id;
    }
    await until(() => usageRows(gateway.db).length === 2, { signal });
    const denials = await observeDenials();
    await gateway.stop();
    const rows = usageRows(gateway.db);
    requireSite(rows.length === 2 && bridgeRequests === 2 && !trafficViolation);
    const joined = [];
    for (const { runId, attemptId, itemId, providerTurnId, wire } of turns) {
      const database = new DatabaseSync(join(config.base, "userdata/statev2.sqlite"), { readOnly: true });
      let sessionId;
      try {
        [sessionId] = await joinLegacyTranscript(database, profileDir, {
          threadId: lane.thread, runId, attemptId, itemId, providerTurnId, messageId: wire.messageId, requestId: wire.requestId,
        });
      } finally { database.close(); }
      const matches = rows.filter(row => row.provider_id === wire.messageId);
      requireSite(matches.length === 1);
      const row = matches[0];
      requireSite(row.cache_type === null &&
        isDeepStrictEqual(JSON.parse(row.labels).sort(), [...labels].sort()));
      const usage = JSON.parse(row.raw_data);
      wire.gatewayId = row.request_id;
      joined.push({ runId, attemptId, itemId, sessionId, providerTurnId, wire,
        native: { matches: matches.length, rowId: row.request_id, endpoint: row.endpoint, provider: row.provider_name,
          scope: row.user_path, model: row.model, messageId: row.provider_id, gatewayId: row.request_id,
          baseInput: row.input_tokens, output: row.output_tokens, total: row.total_tokens,
          create: usage.cache_creation_input_tokens ?? null, read: usage.cache_read_input_tokens ?? null } });
    }
    requireSite(joined[0].sessionId === joined[1].sessionId);
    holdThird = true;
    await dispatch(native, lane.thread, "Close the Claude stage without answering this control.");
    const control = await until(async () => {
      if (!thirdSeen) return;
      const { runs } = await project();
      const running = runs.filter(active);
      const previous = runs.find(run => run.id === joined[1].runId);
      requireSite(running.length === 1 && previous && running[0].ordinal === previous.ordinal + 1 &&
        isDeepStrictEqual(running[0].modelSelection, selection) && !joined.some(run => run.runId === running[0].id));
      return running[0];
    }, { signal });
    return { controlRunId: control.id, turns: joined, upstreamAttempts: bridgeRequests, nativeRows: rows.length, denials };
  }

  return {
    bridgeBearer,
    stagedProfile: guard("profile", async origin => {
      await mkdir(profileDir, { mode: 0o700 });
      upstream = await listener(guard("bridge", (req, res) => forwardBridge(req, res, origin)));
      shim = await listener(guard("shim", scopedRequest));
      return { ...selected, environment: Object.entries({
        CLAUDE_CONFIG_DIR: profileDir,
        ANTHROPIC_BASE_URL: loopback(shim) + scopedPrefix,
        [oauth ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_AUTH_TOKEN"]: ingressBearer,
      }).map(([name, value]) => ({ name, value, sensitive: false })) };
    }),
    startStage: guard("stage-start", async () => {
      gateway = await startGateway(plan, config, loopback(upstream), gatewayProviderKey, signal);
      native = await startT3(plan, config, baseEnv, undefined, signal);
      return { environmentId: lane.environment, project: guard("projection", () => project()),
        processes: guard("stage-processes", async () => {
          const claude = await claudeProcess(native, plan, signal);
          return { t3: native.pid, claude: claude.pid, gateway: gateway.pid };
        }),
        exercise: guard("exercise", exercise), cancel: runId => interruptRun(native, lane.thread, runId),
      };
    }),
    stopStage: guard("stage-stop", async () => {
      return stopping ??= (async () => {
        const stops = await Promise.allSettled([
          native && guard("t3-stop", native.stop)(), gateway && guard("gateway-stop", gateway.stop)(),
          closeListener(shim), closeListener(upstream),
        ]);
        requireSite(stops.every(result => result.status === "fulfilled"));
        for (const server of [shim, upstream]) if (server?.listening) throw reject();
      })();
    }),
    async traffic() { return [shimRequests, gatewayRequests, bridgeRequests]; },
    startDirect: guard("direct-start", async () => {
      requireSite((await readFile(config.settings)).equals(baseline));
      let sink;
      if (directLoopback) {
        // Hold the synthetic loopback probe without returning or forwarding any provider data.
        sink = createServer(req => req.resume());
        sink.listen(site.directHoldPort, "127.0.0.1");
        await once(sink, "listening");
      }
      let direct;
      try {
        direct = await startT3(plan, config, baseEnv, native.token);
        await dispatch(direct, site.directThread, "Open the isolated Claude process for the stopped-state check.");
      } catch (error) {
        await Promise.all([direct?.stop(), closeListener(sink)]);
        throw error;
      }
      let claude, directRunId;
      return { environmentId: lane.environment,
        async processes() {
          claude = await claudeProcess(direct, plan);
          return { t3: direct.pid, claude: claude.pid };
        },
        verify: guard("direct-verify", async () => {
          const entries = (await readFile("/proc/" + claude.pid + "/environ", "utf8")).split("\0");
          for (const name of stoppedEnvironment) {
            const values = entries.filter(row => row.startsWith(name + "="));
            if (Object.hasOwn(directEnv, name)) requireSite(values.length === 1 && values[0] === name + "=" + directEnv[name]);
            else if (name !== "CLAUDE_CONFIG_DIR") requireSite(values.length === 0);
          }
          requireSite(entries.every(row => !row.includes(ingressBearer) && !row.includes(bridgeBearer)));
          const view = await project(direct, site.directThread);
          const running = view.runs.filter(active);
          requireSite(running.length === 1 && isDeepStrictEqual(running[0].modelSelection, selection) &&
            bounded(running[0].id, 128));
          directRunId = running[0].id;
        }),
        async stop() {
          try {
            if (directRunId) await interruptRun(direct, site.directThread, directRunId);
          } finally {
            await Promise.all([direct.stop(), closeListener(sink)]);
          }
        } };
    }),
  };
}
