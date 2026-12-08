import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { setTimeout as pause } from "node:timers/promises";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function readFixtureJson(stream, maxBytes = 65_536, { fatalUtf8 = false } = {}) {
  let total = 0;
  const parts = [];
  for await (const chunk of stream) {
    total += Buffer.byteLength(chunk);
    if (total > maxBytes) throw new Error("body limit");
    parts.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  const bytes = Buffer.concat(parts);
  return JSON.parse(fatalUtf8 ? strictUtf8.decode(bytes) : bytes.toString());
}

export function openLoopback(url, { method = "GET", headers, body, ca, signal, idleMs = 3200 } = {}) {
  const target = new URL(url);
  if (target.hostname !== "127.0.0.1" || !target.port || target.username || target.password ||
      !["http:", "https:"].includes(target.protocol)) {
    throw new Error("Fixture transport requires an explicit IPv4 loopback port");
  }
  const tls = target.protocol === "https:";
  const agent = tls ? new HttpsAgent({ ca, minVersion: "TLSv1.2" }) : new HttpAgent();
  return new Promise((resolve, reject) => {
    const req = (tls ? httpsRequest : httpRequest)(target, { method, headers, agent, signal }, res => {
      res.once("close", () => agent.destroy());
      resolve(res);
    });
    if (idleMs > 0) req.setTimeout(idleMs, () => req.destroy(new Error("Fixture loopback stalled")));
    req.once("error", error => { agent.destroy(); reject(error); });
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export async function requestLoopbackJson(url, options) {
  const response = await openLoopback(url, { ...options, signal: AbortSignal.timeout(3200) });
  return { status: response.statusCode, body: await readFixtureJson(response) };
}

export function startQualification(args, options) {
  // PID 1 teardown kills and reaps any descendants, even if they change
  // groups. A separate host process group covers the launcher and init.
  return spawn("/usr/bin/unshare", ["--map-root-user", "--net", "--pid", "--kill-child", ...args], {
    ...options, detached: true,
  });
}

function groupMissing(id) {
  try { process.kill(-id, 0); return false; }
  catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

async function waitForExit(child, ms) {
  const deadline = ms === null ? Infinity : performance.now() + ms;
  do {
    if ((child.exitCode !== null || child.signalCode !== null) && groupMissing(child.pid)) return true;
    if (performance.now() >= deadline) return false;
    await pause(25);
  } while (true);
}

export async function stopQualification(child, { graceMs = 2500, forceMs = 2500 } = {}) {
  if (!child.pid) throw new Error("Cannot confirm qualification launcher identity");
  if (child.connected) child.disconnect();
  if (await waitForExit(child, graceMs)) return false;
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  if (!await waitForExit(child, forceMs)) throw new Error("Qualification process-tree exit could not be confirmed");
  return true;
}

export async function qualifyThenRemoveScratch(run, exercise) {
  const result = await exercise();
  await rm(run, { recursive: true, force: true });
  return result;
}
