import { spawn, execFileSync } from "node:child_process";
import { closeSync, constants, createReadStream, fstatSync, readSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createGoModelBoundary, decisionsRoute, modelTierHostOperation, modelTierRoute, nativeUsagePath } from "../lib/gomodel-boundary.mjs";
import { createProductionModelTierHostBinding } from "../lib/decision-source.mjs";
import { GOMODEL_URL, normalizeSlug, VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";
import { GOMODEL_BINARY_SHA256 } from "../lib/gomodel-release.mjs";
import { createSystemOneEgress, systemOneRoute, systemOneUpstreamPath } from "../lib/gomodel-egress-relay.mjs";
import { bootstrapDecisionKeys } from "./gomodel-bootstrap-keys.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { openLoopback, readFixtureJson, startQualification, stopQualification } from "./gomodel-qualification-runtime.mjs";

const script = fileURLToPath(import.meta.url);
const binarySha = GOMODEL_BINARY_SHA256;
const target = "gpt-6-luna-decision";
const publicPort = Number(new URL(GOMODEL_URL).port);
const restrictedEnv = { PATH: "/usr/bin:/bin" };
const failure = () => new Error("GoModel production guard refused");

const usageDeadlineMs = 5000;
class UnconfirmedTeardown extends Error {}
const key = /^[A-Za-z0-9_-]{24,128}$/;

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function listen(server, port) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

// On systemd v259 the named-user ACL changes the mode's group-class mask.
export function privateServiceAcl(acl, uid) {
  const expected = new Set(["user::r--", `user:${uid}:r--`, "group::---", "mask::r--", "other::---"]);
  for (const entry of acl.trim().split("\n")) if (!expected.delete(entry)) return false;
  return expected.size === 0;
}

async function readCredential(dir, name) {
  const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.nlink !== 1 || meta.size < 1 || meta.size > 257) throw failure();
    const mode = meta.mode & 0o7777;
    if (mode !== 0o400 && mode !== 0o600) {
      if (mode !== 0o440 || meta.uid !== 0) throw failure();
      // Inspect the opened inode, so a pathname change cannot swap the ACL.
      const acl = execFileSync("/usr/bin/getfacl", ["-cpn", "--", `/proc/${process.pid}/fd/${file.fd}`], {
        env: { ...restrictedEnv, LC_ALL: "C" }, encoding: "utf8", timeout: 1000, maxBuffer: 4096,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (!privateServiceAcl(acl, process.getuid())) throw failure();
    }
    const value = await file.readFile("utf8");
    return value.replace(/\n$/, "");
  } finally {
    await file.close();
  }
}

export async function loadProductionCredentials(dir) {
  if (!dir || !isAbsolute(dir) || process.getuid() === 0) throw failure();
  const [provider, master, decision, desk, project, permit] = await Promise.all(
    ["jev-provider", "gateway-master", "decision-ingress", "desk-ingress", "project", "permit"].map(name => readCredential(dir, name)),
  );
  if (permit !== "enable-jev-decisions-v1" || !/^[A-Za-z0-9_-]{24,256}$/.test(provider) ||
      ![master, decision, desk].every(value => key.test(value)) ||
      new Set([provider, master, decision, desk]).size !== 4 || normalizeSlug(project) !== project) throw failure();
  return { provider, master, decision, desk, project };
}

function config(state, adapter) {
  return {
    server: { port: String(publicPort), stream_stall_timeout: 0, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
      user_path_header: "X-GoModel-User-Path", realtime_enabled: false, enable_passthrough_routes: false },
    offline: true, resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
    storage: { type: "sqlite", sqlite: { path: join(state, "gomodel.sqlite") } },
    logging: { log_headers: false, log_bodies: false }, usage: { enabled: true, flush_interval: 1 },
    tagging: { headers: [{ header: "X-GoModel-Labels", delimiter: ",", do_not_pass: true }] },
    providers: { "opencode-decisions": { type: "jev", base_url: adapter, api_key: "${DECISION_API_KEY}",
      models: [target], models_mode: "allowlist", billable: false } },
    virtual_models: [{ source: VIRTUAL_MODELS.decision, target: "opencode-decisions/" + target }],
  };
}

function acceptsSystemOne(body) {
  if (!body || Object.keys(body).length !== 3 || body.model !== target ||
      typeof body.state !== "string" || !body.state.trim() || !body.questions ||
      typeof body.questions !== "object" || Array.isArray(body.questions)) return false;
  const entries = Object.entries(body.questions);
  if (entries.length !== 1) return false;
  const [[name, question]] = entries;
  return /^[a-z][a-z0-9_]{0,31}$/.test(name) && question && Object.keys(question).length === 2 &&
    question.type === "noul" && typeof question.instructions === "string" && !!question.instructions.trim();
}

function observedHttpStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

async function gateway(path, token, { body, headers } = {}, timeout = 3000, onHeaders, signal) {
  const response = await openLoopback(GOMODEL_URL + path, {
    method: body ? "POST" : "GET", headers: { ...headers, Authorization: "Bearer " + token,
      ...(body && { "Content-Type": "application/json" }) }, body,
    idleMs: timeout ?? 0, signal: timeout === null ? signal : AbortSignal.timeout(timeout),
  });
  onHeaders?.(response.statusCode);
  return { status: response.statusCode, body: await readFixtureJson(response, timeout === null ? Infinity : undefined) };
}

async function runWorker(state, binary, project) {
  if (process.pid !== 1 || typeof process.send !== "function" || !process.connected) throw failure();
  const startup = new AbortController();
  let adapter, backend;
  process.once("disconnect", () => {
    startup.abort();
    if (!backend) process.exit(0);
    adapter.close();
    adapter.closeAllConnections();
    backend.kill("SIGTERM");
  });
  const master = await process.stdin.toArray().then(parts => Buffer.concat(parts).toString());
  if (!key.test(master)) throw failure();
  const placeholder = randomBytes(32).toString("hex");
  execFileSync("/usr/bin/ip", ["link", "set", "lo", "up"], { stdio: "ignore" });
  let keys, smoke;
  const peer = createQualificationPeer(process, async (operation, input, signal) => {
    if (keys && operation === modelTierHostOperation) return peer.call(operation, input, null, signal);
    if (keys && operation === "smoke-decide" && !smoke) {
      // The observer exists only for the isolated, one-shot operator request.
      smoke = { adapterPhase: null, adapterStatus: null, nativePhase: "no_headers", nativeStatus: null };
      let result;
      try {
        result = await gateway(decisionsRoute, keys.decision, input, null, status => {
          smoke.nativeStatus = observedHttpStatus(status);
          smoke.nativePhase = "body_unreadable";
        }, signal);
        smoke.nativePhase = "body_decoded";
      } catch {
        // Match the private IPC failure result used by ordinary decisions.
        result = { status: 502, body: null };
      }
      return { ...result, observation: smoke };
    }
    if (keys && operation === "decide") return gateway(decisionsRoute, keys.decision, input, null, undefined, signal);
    if (keys && operation === "usage") {
      const path = nativeUsagePath(input);
      if (path) return gateway(path, keys.desk);
    }
    return { status: 403, body: null };
  }, undefined, 38_000);
  adapter = createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => {
    if (smoke) {
      smoke.adapterPhase = "entered";
      res.once("finish", () => {
        smoke.adapterPhase = "response_finished";
        smoke.adapterStatus = observedHttpStatus(res.statusCode);
      });
    }
    void (async () => {
      if (req.method !== "POST" || req.url !== systemOneRoute ||
          req.headersDistinct.authorization?.length !== 1 || req.headers.authorization !== "Bearer " + placeholder ||
          req.headers["content-type"]?.split(";")[0] !== "application/json" ||
          req.headers["x-gomodel-user-path"] || req.headers["x-gomodel-labels"]) return json(res, 403, {});
      const body = await readFixtureJson(req, Infinity);
      const abort = new AbortController();
      const disconnect = () => { if (!res.writableFinished) abort.abort(); };
      res.once("close", disconnect);
      try {
        if (res.destroyed) return;
        const result = await peer.call("system-one", body, null, abort.signal);
        json(res, result.status, result.body);
      } finally { res.off("close", disconnect); }
    })().catch(() => { if (!res.headersSent && !res.destroyed) json(res, 502, {}); });
  });
  const port = await listen(adapter, 0);
  const configPath = join(state, "config.yaml");
  await writeFile(configPath + ".next", JSON.stringify(config(state, "http://127.0.0.1:" + port)), { flag: "wx", mode: 0o600 });
  await rename(configPath + ".next", configPath);
  backend = spawn(binary, [], { cwd: state, stdio: "ignore", env: {
    ...restrictedEnv, HOME: state, TMPDIR: state, GOMODEL_OFFLINE: "true",
    GOMODEL_MASTER_KEY: master, DECISION_API_KEY: placeholder,
  } });
  backend.on("error", () => process.exit(1));
  backend.on("exit", (code, signal) => process.exit(startup.signal.aborted && code === 0 && !signal ? 0 : 1));
  try {
    for (;;) {
      startup.signal.throwIfAborted();
      const result = await gateway("/v1/auth/verify", master, undefined, null, undefined, startup.signal).catch(() => null);
      if (result?.status === 200 && result.body?.method === "master_key") break;
      await pause(100, undefined, { signal: startup.signal });
    }
    keys = await bootstrapDecisionKeys(GOMODEL_URL, master, state, project);
    startup.signal.throwIfAborted();
    const denied = await gateway(decisionsRoute, keys.desk, { body: {
      model: VIRTUAL_MODELS.decision, input: "Authorization check.",
      questions: [{ name: "allowed", type: "predicate", instructions: "Is this allowed?" }],
    } });
    if (denied.status !== 400 || denied.body?.error?.code !== "model_access_denied" ||
        (await gateway("/admin/usage/summary", keys.desk)).status !== 403 ||
        (await gateway("/v1/usage", keys.desk)).body?.user_path !== "/projects/" + project) throw failure();
    if (!startup.signal.aborted) process.send({ type: "ready" });
  } catch (error) {
    if (!startup.signal.aborted) throw error;
  }
}

export async function startProduction({ binary, state, credentials, port = publicPort, upstream, onTeardown = () => {}, smokeOutcome, modelTierHost, modelTierArm, signal }) {
  signal?.throwIfAborted();
  const typedOnly = modelTierArm !== undefined;
  if (typedOnly) {
    if (modelTierHost || credentials.project !== "t3shepherd" ||
        [credentials.master, credentials.provider, credentials.decision, credentials.desk].includes(modelTierArm?.callerToken)) {
      throw failure();
    }
    modelTierHost = createProductionModelTierHostBinding(modelTierArm, upstream);
  }
  const root = await realpath(state);
  const stateInfo = await stat(root);
  if (!stateInfo.isDirectory() || stateInfo.uid !== process.getuid() || (stateInfo.mode & 0o7777) !== 0o700) throw failure();
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  if (hash.digest("hex") !== binarySha) throw failure();
  let privateWorker, handler, active = 0, stopping;
  const lifetime = new AbortController();
  const server = createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => {
    if (typedOnly && (req.method !== "POST" || req.url !== modelTierRoute)) return json(res, 403, { error: "denied" });
    if (!handler || active >= 8) return json(res, 503, { error: "gateway unavailable" });
    active++;
    void handler(req, res).finally(() => active--);
  });
  const stop = () => stopping ??= (async () => {
    lifetime.abort();
    modelTierHost?.disarm?.();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    let graceful = true;
    if (privateWorker?.pid) {
      try {
        const forced = await stopQualification(privateWorker, { graceMs: null });
        graceful = !forced && privateWorker.exitCode === 0;
        onTeardown(graceful ? "graceful" : "confirmed_nongraceful");
      } catch {
        onTeardown("unconfirmed");
        throw new UnconfirmedTeardown("GoModel namespace exit unconfirmed");
      }
    }
    await closed;
    return graceful;
  })();
  try {
    const selectedPort = await listen(server, port);
    signal?.throwIfAborted();
    privateWorker = startQualification(["--fork", process.execPath, script, "private-worker", root, binary, credentials.project],
      { env: restrictedEnv, stdio: ["pipe", "ignore", "ignore", "ipc"] });
    privateWorker.stdin.on("error", () => {});
    const exited = once(privateWorker, "exit");
    const ready = once(privateWorker, "message", { signal: signal ?? lifetime.signal });
    privateWorker.stdin.end(Buffer.from(credentials.master));
    const peer = createQualificationPeer(privateWorker, async (operation, body, signal) => {
      if (handler && modelTierHost && operation === modelTierHostOperation) return modelTierHost.dispatch(operation, body);
      if (typedOnly || !handler || operation !== "system-one" || !acceptsSystemOne(body)) return { status: 403, body: null };
      const result = await upstream("POST", systemOneRoute, body, signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal);
      return { status: 200, body: await readFixtureJson(result.body, Infinity) };
    }, undefined, 38_000);
    if ((await Promise.race([ready, exited]))[0]?.type !== "ready") throw failure();
    signal?.throwIfAborted();
    handler = createGoModelBoundary({
      attribution: { project: credentials.project }, deskProject: credentials.project, deskToken: credentials.desk,
      readUsage: days => peer.call("usage", days, days === undefined ? undefined : usageDeadlineMs),
      modelTier: modelTierHost?.frontend(peer),
      decision: { token: credentials.decision,
        invoke: async (input, signal) => {
          const result = await peer.call(smokeOutcome ? "smoke-decide" : "decide", input, null, signal);
          const observation = result.observation;
          if (smokeOutcome && observation) {
            const { adapterPhase, adapterStatus, nativePhase, nativeStatus } = observation;
            smokeOutcome.adapterPhase = ["entered", "response_finished"].includes(adapterPhase) ? adapterPhase : null;
            smokeOutcome.adapterStatus = observedHttpStatus(adapterStatus);
            smokeOutcome.nativePhase = ["no_headers", "body_unreadable", "body_decoded"].includes(nativePhase) ? nativePhase : null;
            smokeOutcome.nativeStatus = observedHttpStatus(nativeStatus);
          }
          return result;
        },
        ...(smokeOutcome && { observe: phase => {
          if (phase !== "gateway_non_200") smokeOutcome.decisionResult = phase;
          else if (smokeOutcome.nativeStatus === null) smokeOutcome.decisionResult = "native_status_unavailable";
          else if (smokeOutcome.nativeStatus === 200) smokeOutcome.decisionResult = "native_body_unreadable";
          else smokeOutcome.decisionResult = "native_non_200";
        } }),
      },
    });
    void exited.then(() => {
      handler = undefined;
      modelTierHost?.disarm?.();
    });
    return { port: selectedPort, stop, exited };
  } catch (error) {
    if (await stop() && signal?.aborted) {
      if (!privateWorker?.pid) onTeardown("graceful");
      signal.throwIfAborted();
    }
    throw error;
  }
}

function smokeUpstream(outcome) {
  let contents, upstream;
  try {
    const meta = fstatSync(3);
    if (!meta.isFile() || meta.nlink !== 1 || meta.size < 1 || meta.size > 257 || (meta.mode & 0o7077) !== 0) throw failure();
    contents = Buffer.alloc(meta.size);
    if (readSync(3, contents, 0, contents.length, 0) !== contents.length) throw failure();
    outcome.phase = "bearer_validation";
    upstream = createSystemOneEgress(contents.toString().replace(/\n$/, ""));
    return upstream;
  } finally {
    contents?.fill(0);
    try { closeSync(3); }
    catch { if (upstream) { outcome.phase = "fd_close"; throw failure(); } }
  }
}

export async function runDisposableSmoke(scratch, start, exercise) {
  const state = await mkdtemp(join(scratch, "jev-smoke-"));
  let service;
  let retain = false;
  try {
    service = await start(state);
    return await exercise(service);
  } catch (error) {
    retain = error instanceof UnconfirmedTeardown;
    throw error;
  } finally {
    if (!retain) {
      // An exception from stop means teardown is unconfirmed. Keep the state.
      const graceful = service ? await service.stop() : true;
      await rm(state, { recursive: true });
      if (!graceful) throw failure();
    }
  }
}

async function smoke(binary, scratch) {
  const outcome = {
    path: systemOneUpstreamPath, model: target, phase: "arguments",
    relay: "not_invoked", upstreamPhase: null, upstreamStatus: null,
    adapterPhase: null, adapterStatus: null, nativePhase: null, nativeStatus: null, decisionResult: null,
    status: null, accepted: null, teardown: "not_started",
  };
  try {
    if (process.argv.length !== 5 || typeof binary !== "string" || typeof scratch !== "string" ||
        !isAbsolute(binary) || !isAbsolute(scratch) || process.getuid() === 0) throw failure();
    outcome.phase = "fd_read";
    const openUpstream = smokeUpstream(outcome);
    const upstream = async (...args) => {
      // Entering the HTTPS relay does not establish a dial or provider receipt.
      if (outcome.relay === "invoked") throw failure();
      outcome.relay = "invoked";
      return openUpstream(...args, (phase, status) => {
        outcome.upstreamPhase = phase;
        if (observedHttpStatus(status) !== null) outcome.upstreamStatus = status;
      });
    };
    const token = () => randomBytes(32).toString("hex");
    const credentials = { master: token(), desk: token(), decision: token(), project: "isolated-smoke" };
    outcome.phase = "scratch_allocation";
    await runDisposableSmoke(scratch, state => {
      outcome.phase = "gateway_startup";
      return startProduction({ binary, state, credentials, port: 0, upstream, smokeOutcome: outcome,
        onTeardown: value => { outcome.teardown = value; } });
    }, async service => {
      outcome.phase = "request";
      const response = await openLoopback("http://127.0.0.1:" + service.port + decisionsRoute, {
        method: "POST", idleMs: 40_000, signal: AbortSignal.timeout(42_000),
        headers: { Authorization: "Bearer " + credentials.decision, "Content-Type": "application/json" },
        body: { model: VIRTUAL_MODELS.decision, input: "The sky is blue.",
          questions: [{ name: "color", type: "predicate", instructions: "Does the sentence say the sky is blue?" }] },
      });
      outcome.status = response.statusCode;
      await readFixtureJson(response);
      outcome.accepted = outcome.status === 200;
      outcome.phase = "shutdown";
    });
    outcome.phase = "complete";
  } finally {
    console.log(JSON.stringify(outcome));
  }
  if (!outcome.accepted) process.exitCode = 1;
}

async function main() {
  process.umask(0o077);
  if (process.argv[2] === "private-worker" && process.argv.length === 6) {
    try { await runWorker(...process.argv.slice(3)); }
    catch { process.exit(1); } // PID 1 exit also tears down the backend.
    return;
  }
  if (process.argv[2] === "--smoke-fd3") return smoke(...process.argv.slice(3));
  if (process.argv.length !== 3 || process.argv[2] !== "--serve") throw failure();
  const credentials = await loadProductionCredentials(process.env.CREDENTIALS_DIRECTORY);
  const binary = "/opt/t3shepherd-gomodel/gomodel";
  const info = await stat(binary);
  if (await realpath(binary) !== binary || !info.isFile() || info.uid !== 0 || (info.mode & 0o6022) !== 0) throw failure();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    const service = await startProduction({ binary, signal: shutdown.signal,
      state: "/var/lib/t3shepherd-gomodel", credentials, upstream: createSystemOneEgress(credentials.provider) });
    console.log("GoModel ready: loopback Decisions and scoped Desk usage");
    if (!shutdown.signal.aborted) {
      await Promise.race([service.exited, once(shutdown.signal, "abort")]);
    }
    if (!await service.stop() || !shutdown.signal.aborted) process.exitCode = 1;
  } catch (error) {
    if (error !== shutdown.signal.reason) throw error;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === script) {
  try { await main(); }
  catch {
    console.error("GoModel startup or shutdown refused; inspect provisioning and private issuance intent.");
    process.exitCode = 1;
  }
}
