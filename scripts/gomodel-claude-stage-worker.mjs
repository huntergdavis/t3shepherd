import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { fstatSync, fsyncSync, ftruncateSync, readSync, writeSync } from "node:fs";
import { readdir, lstat, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { claudeDirectProcessTimeoutMs, currentClaudeStageAttempt } from "../lib/gomodel-claude-stage.mjs";
import { isBearerToken } from "../lib/gomodel-claude-route.mjs";
import { fileIdentity, processIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { readFixtureJson } from "./gomodel-qualification-runtime.mjs";

const refuse = () => new Error("claude_worker_refused");
const sha = data => createHash("sha256").update(data).digest("hex");
const settingsFd = 4;
const baselineFd = 5;

function readHandle(fd) {
  const size = fstatSync(fd).size;
  if (size > 256 * 1024) throw refuse();
  const bytes = Buffer.alloc(size);
  if (readSync(fd, bytes, 0, size, 0) !== size) throw refuse();
  return bytes;
}

async function run() {
  if (!process.connected) throw refuse();
  const proof = await processIdentity(process.pid);
  const ip = (...args) => execFileSync("/usr/bin/ip", args, { encoding: "utf8", timeout: 2000 });
  if (JSON.parse(ip("-j", "link", "show")).map(row => row.ifname).join() !== "lo") throw refuse();
  if (Object.keys(networkInterfaces()).join() !== "lo") throw refuse();

  const listProcesses = async () => (await readdir("/proc")).filter(name => /^\d+$/.test(name)).sort();
  const baseProcesses = await listProcesses();

  let plan, config, site, baseline, settingsPath, relay, stage, stopping, stageRun, restored;
  let bridgeRequests = 0, controlRunId;
  const connections = new Set();
  const lifetime = new AbortController();

  async function checkSettingsIdentity() {
    if (settingsPath !== await realpath(settingsPath) ||
        fileIdentity(fstatSync(settingsFd)) !== fileIdentity(await lstat(settingsPath))) throw refuse();
  }

  async function checkSettings(expected) {
    await checkSettingsIdentity();
    if (!readHandle(settingsFd).equals(expected)) throw refuse();
  }

  async function writeSettings(bytes) {
    await checkSettingsIdentity();
    if (writeSync(settingsFd, bytes, 0, bytes.length, 0) !== bytes.length) throw refuse();
    ftruncateSync(settingsFd, bytes.length);
    fsyncSync(settingsFd);
    await checkSettings(bytes);
  }

  async function startBridge(credential) {
    if (!isBearerToken(credential)) throw refuse();
    const expected = Buffer.from("Bearer " + credential);
    relay = createServer({ headersTimeout: 5000, requestTimeout: 8000 }, (req, res) => {
      bridgeRequests++;
      const token = Buffer.from(req.headers.authorization ?? "");
      if (lifetime.signal.aborted || req.method !== "POST" ||
          !["/v1/messages", "/v1/messages?beta=true"].includes(req.url) ||
          token.length !== expected.length || !timingSafeEqual(token, expected) ||
          req.headers["x-api-key"] !== undefined) return res.writeHead(403).end();
      const client = new AbortController();
      res.once("close", () => client.abort());
      const signal = AbortSignal.any([client.signal, lifetime.signal]);
      void (async () => {
        const body = await readFixtureJson(req, 2 * 1024 * 1024, { fatalUtf8: true });
        const reply = await peer.stream("claude-messages", {
          path: req.url, body, version: req.headers["anthropic-version"], beta: req.headers["anthropic-beta"],
        }, signal, {
          // Opening the stream includes native PID mapping and executable
          // hashing. Keep that budget distinct from individual SSE pulls.
          openTimeoutMs: 45_000, pullTimeoutMs: 20_000,
        });
        res.writeHead(200, { "content-type": reply.type, ...(reply.requestId && { "request-id": reply.requestId }) });
        await pipeline(reply.body, res, { signal });
      })().catch(() => {
        if (res.headersSent || res.destroyed) res.destroy();
        else res.writeHead(502).end();
      });
    });
    relay.on("connection", socket => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    return "http://127.0.0.1:" + relay.address().port;
  }

  async function stagePair(input) {
    ({ plan, config } = input);
    settingsPath = config.settings;
    baseline = readHandle(baselineFd);
    if (sha(baseline) !== plan.baselineSha256) throw refuse();
    await checkSettings(baseline);
    lifetime.signal.throwIfAborted();
    const module = await import("data:text/javascript;base64," + input.binding);
    site = await module.bindWorker({ plan, config, signal: lifetime.signal });
    lifetime.signal.throwIfAborted();
    const origin = await startBridge(site.bridgeBearer);
    let profile = await site.stagedProfile(origin);
    if (plan.pins.t3Archive) {
      if (!Array.isArray(profile?.environment)) throw refuse();
      const environment = profile.environment.filter(row => row.name !== "CLAUDE_CODE_MAX_OUTPUT_TOKENS");
      environment.push({ name: "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
        value: String(plan.budget.maxOutputPerTurn), sensitive: false });
      profile = { ...profile, environment };
    }
    const saved = JSON.parse(baseline);
    const selected = saved.providerInstances?.[plan.lane.instance];
    if (selected?.driver !== "claudeAgent" || profile?.driver !== selected.driver) throw refuse();
    const staged = { ...saved, providerInstances: { ...saved.providerInstances, [plan.lane.instance]: profile } };
    lifetime.signal.throwIfAborted();
    await writeSettings(Buffer.from(JSON.stringify(staged)));
    stage = await site.startStage();
    if (stage.environmentId !== plan.lane.environment) throw refuse();
    lifetime.signal.throwIfAborted();
    return stage;
  }

  const stop = () => stopping ??= (async () => {
    lifetime.abort();
    await stageRun?.catch(() => {});
    const closed = relay ? new Promise((resolve, reject) => {
      relay.close(error => error ? reject(error) : resolve());
      for (const socket of connections) socket.destroy();
    }) : Promise.resolve();
    try {
      // Site supplies the native control handles. Check the active selection
      // after cancelling, while its server is still readable.
      if (stage) {
        const active = run => run.status === "running" && !run.completedAt;
        const runs = (await stage.project()).runs.filter(active);
        if (runs.length > 1 || (runs.length === 1 && !runs[0].id)) throw refuse();
        // On a failed exercise, still interrupt a sole active run for teardown.
        // A successful exercise must prove interruption of its observed control.
        const runId = controlRunId ?? runs[0]?.id;
        if (runId) {
          if (runs[0]?.id !== runId) throw refuse();
          await stage.cancel(runId);
          const after = (await stage.project()).runs;
          if (after.some(active) || !after.some(run => run.id === runId && run.completedAt &&
              ["interrupted", "cancelled", "canceled"].includes(run.status))) throw refuse();
        }
      }
    } finally {
      await Promise.all([site?.stopStage(), closed]);
    }
    if (!isDeepStrictEqual(await listProcesses(), baseProcesses)) throw refuse();
    return { processGroupExited: true, nativeStopped: Boolean(stage), listenerClosed: !relay?.listening, connections: connections.size,
      accessRevoked: lifetime.signal.aborted };
  })();

  const peer = createQualificationPeer(process, async (op, input) => {
    if (op === "stage" && !stageRun && !stopping) {
      stageRun = stagePair(input);
      const { controlRunId: observed, ...result } = await (await stageRun).exercise();
      if (typeof observed !== "string" || !observed || result.turns?.some(turn => turn.runId === observed) ||
          stopping) throw refuse();
      controlRunId = observed;
      return result;
    }
    if (op === "attempt" && stage && !stopping) {
      const { body } = input;
      const resolve = createT3AttributionResolver({
        stateDbPath: join(config.base, "userdata/statev2.sqlite"), registryDbPath: config.registry,
        environmentId: stage.environmentId, ttlMs: 0,
      });
      const current = currentClaudeStageAttempt({ lane: plan.lane, snapshot: await stage.project(),
        environmentId: stage.environmentId, resolve });
      if (!current || stopping) throw refuse();
      return { ...current, pids: await stage.processes(), tokenReservation: await stage.reserve(body) };
    }
    if (op === "stop") return stop();
    if (op === "restore" && stopping && !restored && baseline) {
      restored = true;
      await stopping;
      await writeSettings(baseline);
      if (!stage) throw refuse();
      const before = await site.traffic();
      const bridgeBefore = bridgeRequests;
      const direct = await site.startDirect();
      try {
        if (direct.environmentId !== plan.lane.environment ||
            (await peer.call("direct-process", await direct.processes(), claudeDirectProcessTimeoutMs)) !== true) throw refuse();
        await direct.verify();
      } finally { await direct.stop(); }
      if (!isDeepStrictEqual(await listProcesses(), baseProcesses)) throw refuse();
      // Stock may persist defaults during direct verification. Restore the
      // approved bytes again only after the direct process tree has exited.
      await writeSettings(baseline);
      const after = await site.traffic();
      if (!isDeepStrictEqual(before, after) || bridgeBefore !== bridgeRequests) throw refuse();
      return { environment: direct.environmentId, directLaunch: true, directProcessExited: true,
        relayAdded: 0, shimAdded: 0, gatewayAdded: 0 };
    }
    throw refuse();
  });

  process.send({ type: "claude-worker-ready", proof });
  await once(process, "disconnect");
  await stop();
}

process.umask(0o077);
try { await run(); }
catch { process.exitCode = 1; }
finally { if (process.connected) process.disconnect(); }
