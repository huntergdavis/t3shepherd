// Read the shell, environment and filtered identities from one T3 connection.

function validSecretReference(secret) {
  return secret && typeof secret === "object" && !Array.isArray(secret) &&
    typeof secret.provider === "string" && secret.provider.length <= 64 && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(secret.provider) &&
    typeof secret.reference === "string" && secret.reference.trim().length > 0 && secret.reference.length <= 1024 && !/[\r\n]/.test(secret.reference);
}

function validProviderEnvironment(environment) {
  return Array.isArray(environment) && environment.every((item) =>
    item && typeof item === "object" && !Array.isArray(item) &&
    typeof item.name === "string" && item.name.length <= 128 && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(item.name) &&
    (item.value === undefined || typeof item.value === "string") &&
    (item.sensitive === undefined || typeof item.sensitive === "boolean") &&
    (item.valueRedacted === undefined || typeof item.valueRedacted === "boolean") &&
    (item.secret === undefined || validSecretReference(item.secret))
  );
}

function project(settings, threads) {
  const instances = settings.providerInstances;
  const entries = Object.create(null);
  for (const thread of threads) {
    const id = thread.providerInstanceId;
    if (typeof id !== "string" || id.length > 64 || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id))
      throw new Error("T3 provider identity cannot be verified.");
    if (!Object.hasOwn(instances, id)) continue;
    const value = instances[id];
    // ProviderDriverKind is a <=64 character slug; displayName and
    // accentColor are optional nonempty strings, enabled an optional boolean.
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        typeof value.driver !== "string" || value.driver.length > 64 || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value.driver) ||
        (value.displayName !== undefined && (typeof value.displayName !== "string" || !value.displayName.trim())) ||
        (value.accentColor !== undefined && (typeof value.accentColor !== "string" || !value.accentColor.trim())) ||
        (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
        (value.environment !== undefined && !validProviderEnvironment(value.environment)))
      throw new Error("T3 provider identity cannot be verified.");
    entries[id] = {
      id,
      driver: value.driver,
      displayName:
        typeof value?.displayName === "string" && value.displayName.trim()
          ? value.displayName.trim()
          : null,
    };
  }
  return entries;
}

// The shell and config must be served by the same T3 WebSocket. Independent
// HTTP requests, even bracketed by descriptors, cannot exclude an A-B-A swap.
export async function readBoundSnapshot(t3, cookie, timeoutMs = 6000) {
  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket/rpc", t3), {
    method: "POST", headers: { cookie: cookie || "", "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
    body: "{}", signal: AbortSignal.timeout(timeoutMs),
  });
  if (!ticketResponse.ok) throw new Error("T3 identity is unavailable.");
  const { ticket } = await ticketResponse.json();
  if (typeof ticket !== "string" || !ticket) throw new Error("T3 identity is unavailable.");
  const url = new URL("/ws", t3);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let config, shell, finished = false;
    const timer = setTimeout(() => finish(new Error("T3 identity timed out.")), timeoutMs);
    function finish(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch {}
      if (error) reject(error); else resolve(value);
    }
    socket.onopen = () => {
      try {
        for (const [id, tag] of [["config", "server.getConfig"], ["shell", "orchestration.subscribeShell"]])
          socket.send(JSON.stringify({ _tag: "Request", id, tag, payload: {}, headers: [] }));
      } catch { finish(new Error("T3 identity is unavailable.")); }
    };
    socket.onerror = socket.onclose = () => finish(new Error("T3 identity is unavailable."));
    socket.onmessage = ({ data }) => {
      try {
        const decoded = JSON.parse(data);
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (frame?._tag === "Ping") { socket.send(JSON.stringify({ _tag: "Pong" })); continue; }
          if (frame?._tag === "Defect") throw new Error("T3 identity is unavailable.");
          if (frame?._tag === "Exit" && frame.requestId === "config") {
            if (frame.exit?._tag !== "Success") throw new Error("T3 identity is unavailable.");
            config = frame.exit.value;
          }
          if (frame?._tag === "Exit" && frame.requestId === "shell") throw new Error("T3 shell is unavailable.");
          if (frame?._tag === "Chunk" && frame.requestId === "shell") {
            socket.send(JSON.stringify({ _tag: "Ack", requestId: "shell" }));
            for (const item of frame.values || []) if (item.kind === "snapshot" && !item.resolvedRepositoryIdentityRoots) shell = item.snapshot;
          }
        }
        if (config && shell) {
          const environment = config.environment;
          if (typeof environment?.environmentId !== "string" || !environment.environmentId || !config.settings?.providerInstances || typeof config.settings.providerInstances !== "object" || Array.isArray(config.settings.providerInstances) || !Array.isArray(shell.threads) || !Array.isArray(shell.projects))
            throw new Error("T3 identity cannot be verified.");
          const entries = project(config.settings, shell.threads);
          finish(null, { environment, shell, entries });
        }
      } catch { finish(new Error("T3 identity cannot be verified.")); }
    };
  });
}
