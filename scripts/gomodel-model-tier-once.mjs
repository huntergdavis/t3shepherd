#!/usr/bin/env node
import { constants } from "node:fs";
import { chmod, lstat, open, readdir, realpath } from "node:fs/promises";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSystemOneEgress } from "../lib/gomodel-egress-relay.mjs";
import { readIngressToken } from "../lib/gomodel-ingress.mjs";
import { loadProductionCredentials, startProduction } from "./gomodel-production.mjs";
import { readFixtureJson } from "./gomodel-qualification-runtime.mjs";

const binary = "/opt/t3shepherd-gomodel/gomodel";
const maxArmMs = 600_000;
const socketName = "stop.sock";
const refuse = () => new Error("Model-tier one-shot refused");
const privateMode = (stat, mode) => stat.uid === process.getuid() && (stat.mode & 0o7777) === mode;

async function privateDirectory(path) {
  if (typeof path !== "string" || !isAbsolute(path) || await realpath(path) !== path) throw refuse();
  const stat = await lstat(path);
  if (!stat.isDirectory() || !privateMode(stat, 0o700)) throw refuse();
}

function controlPath(state) {
  const path = join(state, socketName);
  // Linux sockaddr_un reserves one byte for the terminator.
  if (Buffer.byteLength(path) > 107) throw refuse();
  return path;
}

async function readPlan(path) {
  if (!isAbsolute(path)) throw refuse();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || ![0o400, 0o600].some(mode => privateMode(stat, mode)) || stat.nlink !== 1) throw refuse();
    const plan = await readFixtureJson(file.createReadStream({ autoClose: false }), 4096, { fatalUtf8: true });
    const keys = ["state", "credentialDirectory", "callerIngressFile", "assignmentId", "expiresAt"];
    if (!plan || typeof plan !== "object" || Object.keys(plan).length !== keys.length ||
        !keys.every(key => Object.hasOwn(plan, key)) ||
        ![plan.state, plan.credentialDirectory, plan.callerIngressFile].every(path => typeof path === "string" && isAbsolute(path)) ||
        typeof plan.assignmentId !== "string" || !/^[a-zA-Z0-9_.:/-]{1,256}$/.test(plan.assignmentId) ||
        !Number.isSafeInteger(plan.expiresAt) || plan.expiresAt <= Date.now() || plan.expiresAt - Date.now() > maxArmMs) throw refuse();
    return plan;
  } finally {
    await file.close();
  }
}

async function apply(planPath, { start, loadCredentials, makeUpstream, report }) {
  const { state, credentialDirectory, callerIngressFile, assignmentId, expiresAt } = await readPlan(planPath);
  await privateDirectory(state);
  await privateDirectory(credentialDirectory);
  if (state === "/var/lib/t3shepherd-gomodel" || (await readdir(state)).length !== 0) throw refuse();
  const socketPath = controlPath(state);
  // Reserve this dedicated state once. Retain the marker after every exit,
  // including failed or ambiguous setup. The operator must never recycle it.
  const marker = await open(join(state, "one-shot-consumed"), "wx", 0o600);
  try { await marker.sync(); }
  finally { await marker.close(); }
  const directory = await open(state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); }
  finally { await directory.close(); }

  let stopping = false, service, answerStop;
  const requested = new Promise(resolve => { answerStop = resolve; });
  function requestStop() {
    stopping = true;
    answerStop();
  }
  const clients = new Set();
  const server = createServer(socket => {
    if (clients.size >= 4) return socket.destroy();
    clients.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => clients.delete(socket));
    requestStop();
  });
  server.on("error", requestStop);
  process.on("SIGTERM", requestStop);
  process.on("SIGINT", requestStop);
  const timer = setTimeout(requestStop, Math.max(0, expiresAt - Date.now()));
  let listening = false;
  let outcome = "not_started";
  try {
    server.listen(socketPath);
    await once(server, "listening");
    listening = true;
    await chmod(socketPath, 0o600);
    const credentials = await loadCredentials(credentialDirectory);
    const callerToken = await readIngressToken(callerIngressFile);
    if (!callerToken || stopping || Date.now() >= expiresAt) throw refuse();
    outcome = "unconfirmed";
    service = await start({
      binary, state, credentials, port: 0, upstream: makeUpstream(credentials.provider),
      modelTierArm: { callerToken, assignmentId, expiresAt },
    });
    if (!stopping && Date.now() < expiresAt) {
      report({ status: "ready", origin: "http://127.0.0.1:" + service.port, assignmentId, expiresAt });
      await Promise.race([requested, service.exited]);
    }
  } finally {
    clearTimeout(timer);
    try {
      if (service) outcome = await service.stop() ? "confirmed" : "unconfirmed";
    } finally {
      const receipt = { status: "stopped", teardown: outcome };
      if (listening) {
        const closed = new Promise(resolve => server.close(resolve));
        const drainDeadline = setTimeout(() => {
          for (const socket of clients) socket.destroy();
        }, 1_000);
        try {
          for (const socket of clients) {
            socket.end(JSON.stringify(receipt) + "\n");
            socket.destroySoon();
          }
          await closed;
        } finally {
          clearTimeout(drainDeadline);
        }
        // Node removes its Unix socket on close. Retain the state and marker
        // for readback even when private worker teardown is uncertain.
      }
      process.removeListener("SIGTERM", requestStop);
      process.removeListener("SIGINT", requestStop);
      report(receipt);
    }
  }
  if (outcome !== "confirmed") throw refuse();
}

async function disarm(state, report) {
  await privateDirectory(state);
  const socketPath = controlPath(state);
  const socketInfo = await lstat(socketPath);
  if (!socketInfo.isSocket() || !privateMode(socketInfo, 0o600)) throw refuse();
  const socket = createConnection(socketPath, { signal: AbortSignal.timeout(60_000) });
  try {
    const receipt = await readFixtureJson(socket, 256, { fatalUtf8: true });
    report(receipt);
    if (receipt?.status !== "stopped" || receipt.teardown !== "confirmed") throw refuse();
  } finally {
    socket.destroy();
  }
}

export async function runModelTierOnce([mode, path, ...rest], {
  start = startProduction, loadCredentials = loadProductionCredentials,
  makeUpstream = createSystemOneEgress, report = value => console.log(JSON.stringify(value)),
} = {}) {
  if (!path || rest.length !== 0) throw refuse();
  if (mode === "--apply") return apply(path, { start, loadCredentials, makeUpstream, report });
  if (mode === "--disarm") return disarm(path, report);
  throw refuse();
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url)) {
  try { await runModelTierOnce(process.argv.slice(2)); }
  catch {
    console.error("model-tier one-shot: refused or teardown unconfirmed");
    process.exitCode = 1;
  }
}
