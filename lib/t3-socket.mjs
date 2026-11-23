// Bind each server-side operation to the T3 environment of its first RPC.
export async function t3SocketRequests(t3, cookie, environmentId, requests, { timeoutMs = 8000, onIdentityVerified, bearerToken } = {}) {
  if (typeof environmentId !== "string" || !environmentId.trim())
    throw new Error("The originating T3 environment is required.");
  const response = await fetch(new URL("/api/auth/websocket-ticket/rpc", t3), {
    method: "POST",
    headers: {
      ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : { cookie }),
      "content-type": "application/json",
      "x-t3-orchestration-protocol": "2",
    },
    body: "{}",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error("T3 did not issue a session ticket.");
  const { ticket } = await response.json();
  if (typeof ticket !== "string" || !ticket) throw new Error("T3 did not issue a session ticket.");
  const url = new URL("/ws", t3);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");

  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const results = [];
    let index = -1, settled = false;
    const timeout = setTimeout(() => finish(new Error("T3 did not confirm the request.")), timeoutMs);

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null;
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolve(results);
    }

    function send(id, tag, payload) {
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    }

    function next() {
      index++;
      if (index === requests.length) return finish();
      const { tag, payload, onSendAttempt } = requests[index];
      onSendAttempt?.();
      send(String(index + 1), tag, payload);
    }

    socket.onopen = () => {
      try { send("0", "server.getConfig", {}); }
      catch (error) { finish(error); }
    };
    socket.onerror = socket.onclose = () => finish(new Error("T3 connection closed before confirmation."));
    socket.onmessage = ({ data }) => {
      try {
        const decoded = JSON.parse(data);
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (settled) return;
          if (frame?._tag === "Ping") {
            socket.send(JSON.stringify({ _tag: "Pong" }));
            continue;
          }
          if (String(frame?.requestId) !== String(index + 1)) continue;
          if (index === -1 && frame._tag === "Exit") {
            if (frame.exit?._tag !== "Success" || frame.exit.value?.environment?.environmentId !== environmentId)
              return finish(new Error("T3 environment changed or could not be verified. Refresh the desk."));
            onIdentityVerified?.();
            next();
          } else if (requests[index]?.snapshot && frame._tag === "Chunk") {
            const item = frame.values?.find(value => value?.kind === "snapshot" && !value.resolvedRepositoryIdentityRoots);
            if (!item) continue;
            if (!Array.isArray(item.snapshot?.projects) || !Array.isArray(item.snapshot?.threads))
              return finish(new Error("T3 returned an invalid shell snapshot."));
            requests[index].validate?.(item.snapshot);
            results.push(item.snapshot);
            next();
          } else if (index >= 0 && frame._tag === "Exit") {
            const { snapshot, rejection, validate } = requests[index];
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
