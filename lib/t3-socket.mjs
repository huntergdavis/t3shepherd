class T3SocketError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export const t3SocketFailureKind = error => error instanceof T3SocketError ? error.kind : "unknown";

// Bind each server-side operation to the T3 environment of its first RPC.
export async function t3SocketRequests(t3, cookie, environmentId, requests, {
  timeoutMs = 8000, afterSnapshotTimeoutMs, requestTimeoutMs, onIdentityVerified, bearerToken, signal,
} = {}) {
  if (typeof environmentId !== "string" || !environmentId.trim())
    throw new Error("The originating T3 environment is required.");
  const ticketDeadline = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(new URL("/api/auth/websocket-ticket/rpc", t3), {
      method: "POST",
      headers: {
        ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : { cookie }),
        "content-type": "application/json",
        "x-t3-orchestration-protocol": "2",
      },
      body: "{}",
      redirect: "error",
      signal: signal ? AbortSignal.any([ticketDeadline, signal]) : ticketDeadline,
    });
  } catch {
    if (signal?.aborted) throw signal.reason;
    if (ticketDeadline.aborted) throw new T3SocketError("timeout", "T3 ticket request timed out.");
    throw new T3SocketError("socket", "T3 ticket endpoint is unavailable.");
  }
  if (!response.ok) {
    const kind = response.status === 401 || response.status === 403 ? "auth" : "ticket";
    throw new T3SocketError(kind, "T3 did not issue a session ticket.");
  }
  let ticket;
  try { ({ ticket } = await response.json() ?? {}); }
  catch {
    if (ticketDeadline.aborted) throw new T3SocketError("timeout", "T3 ticket request timed out.");
    throw new T3SocketError("parse", "T3 returned an unreadable session ticket.");
  }
  if (typeof ticket !== "string" || !ticket)
    throw new T3SocketError("parse", "T3 did not issue a session ticket.");
  signal?.throwIfAborted();
  const url = new URL("/ws", t3);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");

  return new Promise((resolve, reject) => {
    let socket;
    try { socket = new WebSocket(url); }
    catch {
      reject(new T3SocketError("socket", "T3 connection could not be opened."));
      return;
    }
    const results = [];
    let index = -1, settled = false, streamReady = false, verifiedConfig;
    const abort = () => finish(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    let timeout;
    function armTimeout(ms) {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(new T3SocketError("timeout", "T3 did not confirm the request.")), ms);
    }
    armTimeout(timeoutMs);

    function finish(error) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timeout);
      socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null;
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolve(results);
    }

    function send(id, tag, payload) {
      try { socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] })); }
      catch { throw new T3SocketError("socket", "T3 could not send on the connection."); }
    }

    function next() {
      index++;
      if (index === requests.length) return finish();
      const { tag, onSendAttempt } = requests[index];
      // A payload function sees the config this same socket just verified (for capability-gated requests).
      const payload = typeof requests[index].payload === "function" ? requests[index].payload(verifiedConfig) : requests[index].payload;
      onSendAttempt?.();
      // Optionally give each request, including a final send, its own confirmation window.
      // A request may also carry its own window, e.g. a large shell snapshot.
      const window = requests[index].timeoutMs ?? requestTimeoutMs;
      if (window !== undefined) armTimeout(window);
      send(String(index + 1), tag, payload);
    }

    socket.onopen = () => {
      try { send("0", "server.getConfig", {}); }
      catch (error) { finish(error); }
    };
    socket.onerror = socket.onclose = () => finish(new T3SocketError("socket", "T3 connection closed before confirmation."));
    socket.onmessage = ({ data }) => {
      let decoded;
      try { decoded = JSON.parse(data); }
      catch {
        finish(new T3SocketError("parse", "T3 returned an unreadable socket frame."));
        return;
      }
      try {
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (settled) return;
          if (frame?._tag === "Defect") return finish(new T3SocketError("rpc", "T3 reported an RPC failure."));
          if (frame?._tag === "Ping") {
            socket.send(JSON.stringify({ _tag: "Pong" }));
            continue;
          }
          if (String(frame?.requestId) !== String(index + 1)) continue;
          if (index === -1 && frame._tag === "Exit") {
            if (frame.exit?._tag !== "Success" || frame.exit.value?.environment?.environmentId !== environmentId)
              return finish(new T3SocketError("environment", "T3 environment changed or could not be verified. Refresh the desk."));
            verifiedConfig = frame.exit.value;
            onIdentityVerified?.();
            next();
          } else if (requests[index]?.snapshot && frame._tag === "Chunk") {
            if (!Array.isArray(frame.values))
              return finish(new T3SocketError("parse", "T3 returned an invalid shell snapshot."));
            const onShellItems = requests[index].onShellItems;
            if (onShellItems) socket.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
            const item = frame.values.find(value => value?.kind === "snapshot" && !value.resolvedRepositoryIdentityRoots);
            if (item && (!Array.isArray(item.snapshot?.projects) || !Array.isArray(item.snapshot?.threads)))
              return finish(new T3SocketError("parse", "T3 returned an invalid shell snapshot."));
            if (onShellItems) {
              if (item) {
                if (!Number.isSafeInteger(item.snapshot.snapshotSequence) || item.snapshot.snapshotSequence < 0)
                  return finish(new T3SocketError("parse", "T3 returned an invalid shell sequence."));
                streamReady = true;
                clearTimeout(timeout);
              }
              if (streamReady || frame.values.some(value => value?.kind === "snapshot-required"))
                onShellItems(frame.values);
              continue;
            }
            if (!item) continue;
            requests[index].validate?.(item.snapshot);
            results.push(item.snapshot);
            if (afterSnapshotTimeoutMs !== undefined && index + 1 < requests.length)
              armTimeout(afterSnapshotTimeoutMs);
            next();
          } else if (index >= 0 && frame._tag === "Exit") {
            const { snapshot, rejection, validate } = requests[index];
            if (requests[index].onShellItems)
              return finish(new T3SocketError("rpc", "T3 shell subscription ended."));
            if (snapshot || frame.exit?._tag !== "Success")
              return finish(new Error(rejection?.(frame.exit) || "T3 declined the request."));
            validate?.(frame.exit.value);
            results.push(frame.exit.value);
            next();
          }
        }
      } catch (error) {
        finish(error);
      }
    };
  });
}
