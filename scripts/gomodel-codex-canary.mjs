#!/usr/bin/env node
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, readlink, realpath, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  canaryRefused, canaryRequest, codexCanary as canary, codexCanaryProfile, matchesCanaryTurn,
  observeCanaryStream, readCanaryUsage,
} from "../lib/gomodel-codex-canary.mjs";
import { buildAttributionHeaders } from "../lib/gomodel-contract.mjs";
import { GOMODEL_BINARY_SHA256 } from "../lib/gomodel-release.mjs";
import { confirmedCanaryApply, withCodexCanaryLaunch } from "../lib/gomodel-codex-canary-launch.mjs";
import { createCodexCanaryRelaySlot } from "../lib/gomodel-codex-relay-slot.mjs";
import { chatgptCodexOrigin, chatgptCodexTrust, codexResponsesPath } from "../lib/gomodel-egress-relay.mjs";
import { runNativeSharedStage } from "./gomodel-codex-shared-runtime.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { readFixtureJson, startQualification, stopQualification } from "./gomodel-qualification-runtime.mjs";

const binarySha = GOMODEL_BINARY_SHA256;
const worker = fileURLToPath(new URL("./gomodel-codex-canary-worker.mjs", import.meta.url));
const env = { PATH: "/usr/bin:/bin" };
const destination = "POST " + chatgptCodexOrigin + codexResponsesPath;
const streamType = "text/event-stream";
const maxCanaryIngressBytes = 128 * 1024;
const privateFile = { flag: "wx", mode: 0o600 };
const isHttpStatus = code => Number.isInteger(code) && code >= 100 && code <= 599;
const contentTypeFieldCounts = ["missing", "single", "multiple"];
const contentTypeBases = ["sse", "other"];
const contentTypeSyntaxOutcomes = ["valid", "malformed"];
const firstFrameOutcomes = ["accepted", "missing", "refused"];
const adapterOutcomes = ["http_200", "http_403", "http_502", "transport_close"];

async function verifyInputs(args) {
  const [mode, approvalId, runPath] = args;
  const owner = userInfo();
  if (args.length !== 3 || !["--accepted-relay-only", "--accepted-shared-stage"].includes(mode) || owner.username !== "hunter" ||
      owner.uid === 0 || hostname() !== "cell" || process.env.T3SHEPHERD_BYPASS_GOMODEL === "1") {
    throw canaryRefused();
  }
  const shared = mode === "--accepted-shared-stage";
  return {
    shared, approvalId, runPath, operator: owner.username, host: "cell", goModelSha: binarySha,
    root: join(owner.homedir, "workspace", "t3shepherd-scratch", shared ? "vp204-codex-launches" : "vp199-launches"),
    checkout: dirname(dirname(worker)),
    destination: {
      name: canary.provider, model: canary.model, origin: chatgptCodexOrigin, path: codexResponsesPath,
      trustSha256: createHash("sha256").update(chatgptCodexTrust).digest("hex"),
    },
  };
}

function hasBearer(req, key) {
  const credentials = req.headersDistinct.authorization;
  if (credentials?.length !== 1) return false;
  const supplied = Buffer.from(credentials[0]);
  return supplied.length === key.length && timingSafeEqual(supplied, key);
}

function status(res, code) {
  if (!res.headersSent && !res.destroyed) res.writeHead(code, { "Cache-Control": "no-store" }).end();
  else res.destroy();
}

// The CLI supplies a claimed launch and the fixed TLS relay. Tests supply a loopback slot.
export async function runCodexCanary({ launch, signal, onReady = () => {}, openSlot, requireNativeScope = false, preparedProfile = false }) {
  const receipt = {
    event: "codex-canary", result: "startup_failed", destination,
    model: canary.selectedModel, scope: canary.userPath, epoch: null, appliedAt: null,
    isolatedWorker: false, placeholderOnly: false, admitted: 0, attempts: 0, retries: 0, tls: false, upstreamStatus: null,
    upstreamContentTypeFields: "not_checked", upstreamContentTypeBase: "not_checked",
    upstreamContentTypeSyntax: "not_checked",
    upstreamMedia: "not_checked", upstreamFirstFrame: "not_checked", adapterOutcome: "not_observed",
    ingressStatus: null, gatewayStatus: null, adapterCalls: null, adapterMatches: null,
    firstDeltaMs: null, completedMs: null, doneEvents: 0, cleanEof: false,
    responseUsage: null, nativeUsage: null, workerExit: "not_started", slotClosed: false, ingressRevoked: null,
  };
  const shutdown = new AbortController();
  const { state, goModelFd, deadline, launchEpoch } = launch;
  receipt.launchEpoch = launchEpoch;
  receipt.deadline = new Date(deadline).toISOString();
  let lifetime, slot, child, server, relayDrained;
  let ready = false, forwarding = false, keyWritten = false, applyConfirmed = false;
  const done = Promise.withResolvers();
  const gatewayDir = join(state, "gateway");
  const profileDir = join(state, "codex-home");
  const ingressFile = join(state, "ingress.key");
  const scopedKey = randomBytes(32).toString("hex");
  const bearer = Buffer.from("Bearer " + scopedKey);
  const nativeHeaders = requireNativeScope && buildAttributionHeaders({ project: launch.scope.project, role: launch.scope.role, provider: "codex" });

  function windowOpen() {
    if (launch.timeWithinWindow() === null) shutdown.abort();
    return !lifetime.aborted;
  }

  async function bindingMatches() {
    try {
      await launch.checkBinding();
      return true;
    } catch {
      shutdown.abort();
      return false;
    }
  }

  try {
    const now = launch.timeWithinWindow();
    if (now === null) throw canaryRefused();
    lifetime = AbortSignal.any([
      shutdown.signal, AbortSignal.timeout(deadline - now), ...(signal ? [signal] : []),
    ]);
    await mkdir(gatewayDir, { mode: 0o700 });
    if (!await bindingMatches() || !windowOpen()) throw canaryRefused();
    child = startQualification(["--fork", process.execPath, worker], {
      cwd: gatewayDir, env, stdio: ["ignore", "ignore", "ignore", "ipc", goModelFd],
    });
    const exited = once(child, "exit");
    const peer = createQualificationPeer(child, () => ({ status: 403 }), async (op, body, requestSignal) => {
      if (op !== "codex-upstream" || !matchesCanaryTurn(body) || !await bindingMatches() ||
          !ready || !windowOpen() || receipt.admitted !== 1 || forwarding) throw canaryRefused();
      const request = AbortSignal.any([requestSignal, lifetime, AbortSignal.timeout(30_000)]);
      request.throwIfAborted();
      forwarding = true;
      const pending = slot.forward({ body: canaryRequest() }, request, (phase, value) => {
        if (phase === "transport") receipt.attempts++;
        if (phase === "tls_connected") receipt.tls = true;
        if (phase === "http_status" && isHttpStatus(value)) receipt.upstreamStatus = value;
        if (phase === "content_type_fields" && contentTypeFieldCounts.includes(value)) receipt.upstreamContentTypeFields = value;
        if (phase === "content_type_base" && contentTypeBases.includes(value)) receipt.upstreamContentTypeBase = value;
        if (phase === "content_type_syntax" && contentTypeSyntaxOutcomes.includes(value)) receipt.upstreamContentTypeSyntax = value;
        if (phase === "response_headers") receipt.upstreamMedia = "refused";
        if (phase === "response_body") receipt.upstreamMedia = "accepted";
        if (phase === "first_frame" && firstFrameOutcomes.includes(value)) receipt.upstreamFirstFrame = value;
      });
      relayDrained = pending.then(stream => stream.closed, () => {});
      return pending;
    }, 22_000);
    const [started] = await Promise.race([
      once(child, "message", { signal: AbortSignal.any([lifetime, AbortSignal.timeout(18_000)]) }), exited,
    ]);
    if (started?.type !== "ready" || !/^net:\[\d+\]$/.test(started.namespace) ||
        started.namespace === await readlink("/proc/self/ns/net")) throw canaryRefused();
    receipt.isolatedWorker = true;

    if (!preparedProfile) await mkdir(profileDir, { mode: 0o700 });
    const relayDir = join(state, "relay");
    await mkdir(relayDir, { mode: 0o700 });
    if (!await bindingMatches() || !windowOpen()) throw canaryRefused();
    const relay = randomUUID();
    slot = await openSlot({
      config: { name: canary.provider, model: canary.model }, acknowledgementDir: relayDir,
      relay, state: launchEpoch, authFile: launch.scope.protectedReference,
    });
    if (!windowOpen()) throw canaryRefused();
    receipt.result = "apply_unconfirmed";
    const applied = await slot.sync();
    if (!["ok", "expiring_soon"].includes(applied.status) || !applied.lastSyncedAt) {
      receipt.result = "apply_refused";
      throw canaryRefused();
    }
    const confirmation = await confirmedCanaryApply({ launch, relayDir, relay, slotScope: slot.scope, applied });
    Object.assign(receipt, confirmation);
    applyConfirmed = true;
    receipt.result = "startup_failed";
    receipt.placeholderOnly = await peer.call("placeholder-only") === true;
    if (!receipt.placeholderOnly) throw canaryRefused();

    async function respond(req, res) {
      if (!ready || !windowOpen()) return status(res, 503);
      if (req.method !== "POST" || req.url !== canary.route || req.headers.upgrade) return status(res, 404);
      if (!hasBearer(req, bearer)) return status(res, 403);
      if (nativeHeaders && !Object.entries(nativeHeaders).every(([name, value]) => {
        const fields = req.headersDistinct[name.toLowerCase()];
        return fields?.length === 1 && fields[0] === value;
      })) return status(res, 403);
      if (receipt.admitted !== 0) return status(res, 409);
      if (req.headersDistinct["content-type"]?.length !== 1 ||
          req.headers["content-type"]?.split(";")[0] !== "application/json") return status(res, 415);
      if (Number(req.headers["content-length"]) > maxCanaryIngressBytes) return status(res, 400);
      const disconnected = new AbortController();
      res.once("close", () => { if (!res.writableFinished) disconnected.abort(); });
      let body;
      try {
        body = await readFixtureJson(addAbortSignal(
          AbortSignal.any([lifetime, disconnected.signal, AbortSignal.timeout(5000)]), req,
        ), maxCanaryIngressBytes);
      } catch { return status(res, 400); }
      if (!matchesCanaryTurn(body)) return status(res, 400);
      // Body reads can overlap. Recheck and spend the admission synchronously before IPC.
      if (!await bindingMatches() || !ready || !windowOpen() || disconnected.signal.aborted) return status(res, 503);
      if (receipt.admitted !== 0) return status(res, 409);
      receipt.admitted++;
      const begun = performance.now();
      const request = AbortSignal.any([lifetime, disconnected.signal, AbortSignal.timeout(34_000)]);
      try {
        const stream = await peer.stream("responses", canaryRequest(canary.selectedModel), request);
        res.writeHead(200, { "Content-Type": streamType, "Cache-Control": "no-store" });
        receipt.ingressStatus = 200;
        await pipeline(observeCanaryStream(stream.body, receipt, begun), res, { signal: request });
        done.resolve("completed");
      } catch {
        receipt.ingressStatus ??= 502;
        status(res, 502);
        done.resolve("request_failed");
      }
    }

    server = createServer({ headersTimeout: 5000, requestTimeout: 8000, connectionsCheckingInterval: 1000 },
      (req, res) => { void respond(req, res).catch(() => status(res, 502)); });
    server.maxConnections = 8;
    server.on("upgrade", (_req, socket) => socket.destroy());
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: lifetime });
    const { port } = server.address();
    await writeFile(join(profileDir, "config.toml"), codexCanaryProfile(port), privateFile);
    await writeFile(ingressFile, scopedKey + "\n", privateFile);
    keyWritten = true;
    if (!await bindingMatches() || !windowOpen()) throw canaryRefused();
    ready = true;
    const stopped = new Promise(resolve => lifetime.addEventListener("abort", () => resolve("stopped"), { once: true }));
    onReady({ ...receipt, event: "codex-canary-ready", result: "ready", port });
    receipt.result = await Promise.race([done.promise, exited.then(() => "worker_lost"), stopped]);
    ready = false;
    if (receipt.admitted !== 0 && child.connected && !lifetime.aborted) {
      const observed = await peer.call("observed", null, 2000).catch(() => null);
      if (isHttpStatus(observed?.status)) receipt.gatewayStatus = observed.status;
      if (adapterOutcomes.includes(observed?.adapterOutcome)) receipt.adapterOutcome = observed.adapterOutcome;
      for (const count of ["adapterCalls", "adapterMatches"]) {
        if (Number.isSafeInteger(observed?.[count]) && observed[count] >= 0) receipt[count] = observed[count];
      }
    }
    if (receipt.result === "completed") {
      receipt.placeholderOnly = await peer.call("placeholder-only", null, 4000).catch(() => false) === true;
      if (!receipt.placeholderOnly || receipt.attempts !== 1 || !receipt.tls || receipt.upstreamStatus !== 200 ||
          receipt.gatewayStatus !== 200 || receipt.adapterCalls !== 1 || receipt.adapterMatches !== 1 ||
          !receipt.cleanEof) receipt.result = "stream_unconfirmed";
    }
  } catch {
    if (lifetime?.aborted || launch.timeWithinWindow() === null) receipt.result = "stopped";
  } finally {
    ready = false;
    shutdown.abort();
    if (server) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    if (keyWritten) receipt.ingressRevoked = await unlink(ingressFile).then(() => true, () => false);
    if (child?.pid) {
      try {
        const forced = await stopQualification(child, { graceMs: 6000 });
        receipt.workerExit = !forced && child.exitCode === 0 ? "clean" : "confirmed_nongraceful";
      } catch { receipt.workerExit = "unconfirmed"; }
    }
    if (slot && applyConfirmed && receipt.workerExit === "clean") {
      try {
        const drained = await Promise.race([
          Promise.resolve(relayDrained).then(() => true), pause(2000, false, { ref: false }),
        ]);
        if (!drained) throw canaryRefused();
        await slot.close();
        receipt.slotClosed = true;
      } catch { /* Retain the private state for reconciliation. */ }
    }
  }

  if (receipt.result === "completed") {
    receipt.result = "teardown_unconfirmed";
    if (receipt.workerExit === "clean" && receipt.slotClosed && receipt.ingressRevoked) {
      try {
        receipt.nativeUsage = await readCanaryUsage(join(gatewayDir, "canary.sqlite"), receipt.responseUsage);
        receipt.result = "pass";
      } catch { receipt.result = "usage_unconfirmed"; }
    }
  }
  return receipt;
}

async function main() {
  const inputs = await verifyInputs(process.argv.slice(2));
  process.umask(0o077);
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => stop.abort());
  const receipt = await withCodexCanaryLaunch(inputs, launch => {
    const startRelay = options => runCodexCanary({
      launch, signal: stop.signal, openSlot: createCodexCanaryRelaySlot,
      onReady: value => console.log(JSON.stringify(value)), ...options,
    });
    return inputs.shared ? runNativeSharedStage({ launch, startRelay, runPath: inputs.runPath,
      checkout: inputs.checkout, signal: stop.signal }) : startRelay();
  });
  console.log(JSON.stringify(receipt));
  if (receipt.result !== "pass") process.exitCode = 1;
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch {
    console.error(JSON.stringify({ event: "codex-canary", result: "launch_refused" }));
    process.exitCode = 1;
  }
}
