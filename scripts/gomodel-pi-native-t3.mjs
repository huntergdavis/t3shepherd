import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openLoopback, readFixtureJson } from "./gomodel-qualification-runtime.mjs";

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
  ws.addEventListener("close", () => {
    for (const reply of pending.values()) reply.reject(new Error("Native T3 RPC disconnected: " + reply.method));
  }, { once: true });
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
  return async (method, payload, timeout = 40_000, signal) => {
    const id = String(++sequence);
    let deadline, abort;
    try {
      signal?.throwIfAborted();
      if (ws.readyState > WebSocket.OPEN) throw new Error("Native T3 RPC disconnected: " + method);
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

// Keep the stock WebSocket handshake and framing. For the deadline-free
// loopback lane, use an HTTP upgrade without Undici's header or dial clock.
const loopbackUpgrade = {
  dispatch({ origin, path, method, headers, upgrade }, handler) {
    const endpoint = new URL(path, origin);
    if (endpoint.origin !== origin || endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" ||
        endpoint.pathname !== "/ws" || method !== "GET" || upgrade !== "websocket") {
      handler.onError(new Error("Disposable T3 RPC upgrade refused"));
      return false;
    }
    const requestHeaders = Array.isArray(headers) ? [...headers, "connection", "Upgrade", "upgrade", "websocket"] :
      { ...headers, connection: "Upgrade", upgrade: "websocket" };
    const req = request(endpoint, { method, agent: false, headers: requestHeaders });
    req.once("error", error => handler.onError(error));
    req.once("response", response => {
      response.destroy();
      handler.onError(new Error("Disposable T3 RPC upgrade rejected"));
    });
    req.once("upgrade", (response, socket, head) => {
      try {
        if (head.length) socket.unshift(head);
        handler.onUpgrade(response.statusCode, response.rawHeaders.map(value => Buffer.from(value)), socket);
      } catch (error) { socket.destroy(); handler.onError(error); }
    });
    handler.onConnect(error => req.destroy(error));
    req.end();
    return true;
  },
};

export async function startNativePiT3({ bin, base, cwd, env, discoveryTimeout, discoveryDiagnostics = false,
  detached = false, useDeadlines = true, startupRpc = true, sessionTtl = "5m", signal, progress,
}) {
  const waitSignal = (ms, active) => useDeadlines
    ? AbortSignal.any([AbortSignal.timeout(ms), ...(active ? [active] : [])]) : active;
  const issue = async (scopes, active) => {
    const { stdout } = await exec(bin, ["auth", "session", "issue", "--base-dir", base,
      ...scopes.flatMap(scope => ["--scope", scope]), ...(sessionTtl === null ? [] : ["--ttl", sessionTtl]), "--token-only"], {
      cwd, env, signal: active, ...(useDeadlines && { timeout: 35_000 }),
    });
    return stdout.trim();
  };
  const resetScopes = ["orchestration:operate", "orchestration:read"];
  const startupScopes = [...resetScopes, "providers:manage"];
  const token = useDeadlines && startupRpc ? await issue(startupScopes, signal).catch(error => {
    throw new NativePiT3StartupError("Unable to issue a disposable T3 RPC session", "not-spawned", error, "session issue");
  }) : undefined;
  let origin, child, closed;
  try {
    progress?.("serve spawn");
    signal?.throwIfAborted();
    const port = await freePort();
    signal?.throwIfAborted();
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
  const startup = useDeadlines ? signal : AbortSignal.any([exited.signal, ...(signal ? [signal] : [])]);
  const rpcSignal = active => useDeadlines ? active : AbortSignal.any([exited.signal, ...(active ? [active] : [])]);
  let ws, stopping;
  let phase = "environment discovery";
  const stop = () => stopping ??= (async () => {
    ws?.close();
    const deadline = useDeadlines ? setTimeout(() => child.kill("SIGKILL"), 7000) : undefined;
    try {
      child.kill("SIGTERM");
      assert.notEqual(await closed, "SIGKILL", "Disposable T3 shut down cleanly");
      if (detached) await until(() => nativeProcessGroupExited(child.pid), "disposable T3 group exit", useDeadlines ? 5000 : Infinity);
    } finally {
      clearTimeout(deadline);
    }
  })();

  async function requestJson(path, { method, headers, body, signal: cancel } = {}) {
    const url = origin + path;
    if (useDeadlines) {
      return fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: cancel });
    }
    const response = await openLoopback(url, { method, headers, body, signal: cancel, idleMs: 0 });
    const ok = response.statusCode >= 200 && response.statusCode < 300;
    if (!ok) response.destroy();
    return { status: response.statusCode, ok, json: () => readFixtureJson(response, Infinity) };
  }

  async function connect(bearer, onTicket, cancel) {
    const response = await requestJson("/api/auth/websocket-ticket/rpc", {
      method: "POST", body: {}, signal: waitSignal(14_000, cancel),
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
    const socket = new WebSocket(endpoint, useDeadlines ? undefined : { dispatcher: loopbackUpgrade });
    const disconnected = new AbortController();
    const failed = () => disconnected.abort(new Error("Disposable T3 RPC websocket did not open"));
    socket.addEventListener("error", failed, { once: true });
    socket.addEventListener("close", failed, { once: true });
    try {
      await once(socket, "open", { signal: waitSignal(18_000,
        AbortSignal.any([disconnected.signal, ...(cancel ? [cancel] : [])])) });
      return socket;
    } catch (error) {
      socket.close();
      throw error;
    } finally {
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", failed);
    }
  }

  const discoveryStarted = performance.now();
  let readiness = "unprobed";
  let httpStatus = null;
  try {
    progress?.(phase);
    const { environmentId } = await until(async () => {
      startup?.throwIfAborted();
      assert.equal(child.exitCode, null, "Disposable T3 is running");
      const response = await requestJson("/.well-known/t3/environment", {
        signal: waitSignal(1000, startup),
      }).catch(() => undefined);
      startup?.throwIfAborted();
      if (!discoveryDiagnostics) return response?.ok && await response.json().catch(() => undefined);
      httpStatus = response?.status ?? null;
      if (!response?.ok) {
        readiness = response ? "http-error" : "no-response";
        return false;
      }
      const payload = await response.json().catch(() => undefined);
      readiness = payload?.environmentId ? "ready" : "invalid-environment";
      return payload;
    }, "disposable T3 environment", useDeadlines ? discoveryTimeout : Infinity);
    assert.ok(environmentId, "Disposable T3 reported an environment ID");
    if (startupRpc) {
      phase = "session issue";
      if (!token) progress?.(phase);
      const bearer = token ?? await issue(startupScopes, startup);
      phase = "RPC ticket";
      progress?.(phase);
      ws = await connect(bearer, () => { phase = "RPC websocket"; progress?.(phase); }, startup);
    }
    return {
      environmentId, rpc: ws && rpcClient(ws), stop, pid: child.pid,
      async withRollbackRpc(operation, active, verifyOwner) {
        const open = async cancel => {
          assert.ok(child.exitCode === null && child.signalCode === null && !stopping, "Owned T3 is running");
          if (verifyOwner) await verifyOwner();
          const socket = await connect(await issue(resetScopes, cancel), undefined, cancel);
          try {
            if (verifyOwner) {
              await verifyOwner();
              cancel.throwIfAborted();
            }
            return socket;
          } catch (error) {
            socket.close();
            throw error;
          }
        };
        if (!verifyOwner) {
          const socket = await open(rpcSignal(active));
          try { return await operation(rpcClient(socket)); }
          finally { socket.close(); }
        }
        const finished = new AbortController();
        const cancel = rpcSignal(AbortSignal.any([finished.signal, ...(active ? [active] : [])]));
        let connection, opening;
        const call = async (method, payload, timeout, signal) => {
          const requestSignal = signal ? AbortSignal.any([signal, cancel]) : cancel;
          // A scoped stock session can expire during a turn. Reissue on
          // disconnect, preserving the exact command ID for native receipt replay.
          const replayable = method === "orchestration.getThreadProjection" ||
            (method === "orchestration.dispatchCommand" && typeof payload?.commandId === "string");
          for (;;) {
            requestSignal.throwIfAborted();
            if (connection?.socket.readyState !== WebSocket.OPEN) {
              await (opening ??= open(cancel).then(socket => {
                if (cancel.aborted) {
                  socket.close();
                  cancel.throwIfAborted();
                }
                connection = { socket, rpc: rpcClient(socket) };
              }).finally(() => { opening = undefined; }));
            }
            const { socket, rpc } = connection;
            try { return await rpc(method, payload, timeout, requestSignal); }
            catch (error) {
              requestSignal.throwIfAborted();
              if (!replayable || socket.readyState <= WebSocket.OPEN ||
                  error.message !== "Native T3 RPC disconnected: " + method) throw error;
            }
          }
        };
        try { return await operation(call); }
        finally {
          finished.abort();
          connection?.socket.close();
        }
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
