import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function until(probe, description, timeout = 35_000, signal) {
  const deadline = timeout === null ? Infinity : performance.now() + timeout;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const value = await probe();
    if (value) return value;
    await delay(40, undefined, { signal });
  }
  throw new Error("Timed out waiting for " + description);
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

export function rpcClient(ws) {
  const pending = new Map();
  let sequence = 0;
  ws.addEventListener("message", ({ data }) => {
    for (const frame of [JSON.parse(data)].flat()) {
      if (frame._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      if (frame._tag !== "Exit") continue;
      const reply = pending.get(String(frame.requestId));
      if (!reply) continue;
      if (frame.exit._tag === "Success") reply.resolve(frame.exit.value);
      else reply.reject(new Error("Native T3 RPC failed: " + reply.method));
    }
  });
  ws.addEventListener("close", () => {
    for (const reply of pending.values()) reply.reject(new Error("Native T3 RPC socket closed"));
  });
  return async (method, payload, timeout = 40_000, signal) => {
    if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) throw new Error("Native T3 RPC socket closed");
    const id = String(++sequence);
    let deadline, abort;
    try {
      signal?.throwIfAborted();
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        if (timeout !== null) deadline = setTimeout(() => reject(new Error("Native T3 RPC timed out: " + method)), timeout);
        abort = () => reject(signal.reason);
        signal?.addEventListener("abort", abort, { once: true });
        ws.send(JSON.stringify({ _tag: "Request", id, tag: method, payload, headers: [] }));
      });
    } finally {
      if (abort) signal?.removeEventListener("abort", abort);
      clearTimeout(deadline);
      pending.delete(id);
    }
  };
}

export class NativePiT3StartupError extends Error {
  constructor(message, shutdown, cause, step) {
    super(message, { cause });
    this.shutdown = shutdown;
    this.step = step;
  }
}

export function nativeProcessGroupExited(pid) {
  try { process.kill(-pid, 0); return false; }
  catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

async function untimedLocalJson(url, { method = "GET", headers, body, signal }) {
  const response = await new Promise((resolve, reject) => {
    const req = request(url, { method, headers, signal, agent: false }, resolve);
    req.once("error", reject);
    req.end(body);
  });
  return { status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
    async json() {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks));
    } };
}

export async function startNativePiT3({ bin, base, cwd, env, discoveryTimeout, discoveryDiagnostics = false, detached = false, deadlines = true, signal }) {
  const issue = async (scopes, active) => {
    const { stdout } = await exec(bin, ["auth", "session", "issue", "--base-dir", base,
      ...scopes.flatMap(scope => ["--scope", scope]), ...(deadlines ? ["--ttl", "5m"] : []), "--token-only"], { cwd, env, signal: active, ...(deadlines && { timeout: 35_000 }) });
    return stdout.trim();
  };
  const resetScopes = ["orchestration:operate", "orchestration:read"];
  const token = await issue([...resetScopes, "providers:manage"], signal).catch(error => {
    throw new NativePiT3StartupError("Unable to issue a disposable T3 RPC session", "not-spawned", error, "session issue");
  });
  let origin, child, closed;
  try {
    const port = await freePort();
    origin = "http://127.0.0.1:" + port;
    child = spawn(bin, ["serve", "--base-dir", base, "--host", "127.0.0.1",
      "--port", String(port), "--no-browser"], { cwd, env, stdio: "ignore", detached });
    closed = new Promise(resolve => child.once("close", (_code, signal) => resolve(signal)));
    await once(child, "spawn");
  } catch (error) {
    throw new NativePiT3StartupError("Unable to spawn disposable T3",
      child?.pid === undefined ? "not-spawned" : "unverified", error, "serve spawn");
  }
  const exited = new AbortController();
  void closed.then(() => exited.abort(new Error("Disposable T3 exited")));
  const starting = signal ? AbortSignal.any([signal, exited.signal]) : exited.signal;
  const timedSignal = (active, ms) => deadlines ? AbortSignal.any([active, AbortSignal.timeout(ms)]) : active;
  let ws, stopping;
  let phase = "environment discovery";
  const stop = () => stopping ??= (async () => {
    ws?.close();
    const deadline = deadlines ? setTimeout(() => child.kill("SIGKILL"), 7000) : undefined;
    try {
      child.kill("SIGTERM");
      assert.notEqual(await closed, "SIGKILL", "Disposable T3 shut down cleanly");
      if (detached) await until(() => nativeProcessGroupExited(child.pid), "disposable T3 group exit", deadlines ? 5000 : null);
    } finally {
      clearTimeout(deadline);
    }
  })();

  const localRequest = deadlines ? fetch : untimedLocalJson;
  async function connect(bearer, active, onTicket) {
    const response = await localRequest(origin + "/api/auth/websocket-ticket/rpc", {
      method: "POST", body: "{}", signal: timedSignal(active, 14_000),
      headers: { "content-type": "application/json", authorization: "Bearer " + bearer,
        "x-t3-orchestration-protocol": "2" },
    });
    assert.equal(response.status, 200, "Disposable T3 RPC ticket issued");
    const { ticket } = await response.json();
    onTicket?.();
    const endpoint = new URL("/ws", origin);
    endpoint.protocol = "ws:";
    endpoint.searchParams.set("wsTicket", ticket);
    endpoint.searchParams.set("orchestrationProtocol", "2");
    const socket = new WebSocket(endpoint);
    try {
      await once(socket, "open", { signal: timedSignal(active, 18_000) });
      return socket;
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  const discoveryStarted = performance.now();
  let readiness = "unprobed";
  let httpStatus = null;
  try {
    const { environmentId } = await until(async () => {
      assert.equal(child.exitCode, null, "Disposable T3 is running");
      const response = await localRequest(origin + "/.well-known/t3/environment", {
        signal: timedSignal(starting, 1000),
      }).catch(() => undefined);
      if (!discoveryDiagnostics) return response?.ok && await response.json().catch(() => undefined);
      httpStatus = response?.status ?? null;
      if (!response?.ok) {
        readiness = response ? "http-error" : "no-response";
        return false;
      }
      const payload = await response.json().catch(() => undefined);
      readiness = payload?.environmentId ? "ready" : "invalid-environment";
      return payload;
    }, "disposable T3 environment", deadlines ? discoveryTimeout : null, deadlines ? signal : starting);
    assert.ok(environmentId, "Disposable T3 reported an environment ID");
    phase = "RPC ticket";
    ws = await connect(token, starting, () => { phase = "RPC websocket"; });
    return {
      environmentId, rpc: rpcClient(ws), stop, pid: child.pid,
      async withRollbackRpc(operation) {
        assert.ok(child.exitCode === null && child.signalCode === null && !stopping, "Owned T3 is running");
        const rollbackSocket = await connect(await issue(resetScopes), exited.signal);
        try { return await operation(rpcClient(rollbackSocket)); }
        finally { rollbackSocket.close(); }
      },
      processState: () => child.exitCode === null && child.signalCode === null ? "exit-not-observed" : "exited",
    };
  } catch (error) {
    let message = "Disposable T3 " + phase + ": " + error.message;
    if (discoveryDiagnostics && phase === "environment discovery") {
      const elapsedMs = Math.round(performance.now() - discoveryStarted);
      const details = `elapsedMs=${elapsedMs}, readiness=${readiness}, httpStatus=${httpStatus}, ` +
        `exitCode=${child.exitCode}, signal=${child.signalCode}`;
      message = "Disposable T3 environment discovery failed (" + details + ")";
    }
    try {
      await stop();
    } catch (shutdownError) {
      throw new NativePiT3StartupError(message + "; shutdown failed", "unverified", shutdownError, phase);
    }
    throw new NativePiT3StartupError(message, "stopped", error, phase);
  }
}
