// Read the shell, environment and filtered identities from one T3 connection.
import { bootstrapStageError } from "./lib/bootstrap-failure.mjs";

function normalized(value, max, pattern) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max && pattern.test(trimmed) ? trimmed : null;
}
const providerSlug = (value) => normalized(value, 64, /^[a-zA-Z][a-zA-Z0-9_-]*$/);

function validSecretReference(secret) {
  return secret && typeof secret === "object" && !Array.isArray(secret) &&
    normalized(secret.provider, 64, /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/) !== null &&
    normalized(secret.reference, 1024, /^[^\r\n]+$/) !== null;
}

function validProviderEnvironment(environment) {
  return Array.isArray(environment) && environment.every((item) =>
    item && typeof item === "object" && !Array.isArray(item) &&
    normalized(item.name, 128, /^[a-zA-Z_][a-zA-Z0-9_]*$/) !== null &&
    (item.value === undefined || typeof item.value === "string") &&
    (item.sensitive === undefined || typeof item.sensitive === "boolean") &&
    (item.valueRedacted === undefined || typeof item.valueRedacted === "boolean") &&
    (item.secret === undefined || validSecretReference(item.secret))
  );
}

function project(instances, threads) {
  const normalizedInstances = Object.create(null);
  for (const [rawId, value] of Object.entries(instances)) {
    const id = providerSlug(rawId);
    if (!id || Object.hasOwn(normalizedInstances, id)) throw new Error("T3 provider identity cannot be verified.");
    normalizedInstances[id] = value;
  }
  const entries = Object.create(null);
  for (const thread of threads) {
    const id = thread.providerInstanceId;
    if (!Object.hasOwn(normalizedInstances, id)) continue;
    const value = normalizedInstances[id];
    // ProviderDriverKind is a <=64 character slug; displayName and
    // accentColor are optional nonempty strings, enabled an optional boolean.
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !providerSlug(value.driver) ||
        (value.displayName !== undefined && (typeof value.displayName !== "string" || !value.displayName.trim())) ||
        (value.accentColor !== undefined && (typeof value.accentColor !== "string" || !value.accentColor.trim())) ||
        (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
        (value.environment !== undefined && !validProviderEnvironment(value.environment)))
      throw new Error("T3 provider identity cannot be verified.");
    entries[id] = {
      id,
      driver: providerSlug(value.driver),
      displayName:
        typeof value?.displayName === "string" && value.displayName.trim()
          ? value.displayName.trim()
          : null,
    };
  }
  return entries;
}

export function validateBoundSnapshot(config, shell, expectedEnvironmentId) {
  const environment = config?.environment;
  const settings = config?.settings;
  const environmentId = typeof environment?.environmentId === "string" ? environment.environmentId.trim() : "";
  if (!environmentId || (expectedEnvironmentId !== undefined && environmentId !== expectedEnvironmentId) ||
      !settings || typeof settings !== "object" || Array.isArray(settings) ||
      !shell || typeof shell !== "object" || !Array.isArray(shell.threads) || !Array.isArray(shell.projects))
    throw bootstrapStageError("validate", "T3 identity cannot be verified.",
      expectedEnvironmentId !== undefined && environmentId && environmentId !== expectedEnvironmentId
        ? { environmentChanged: true } : undefined);
  const instances = Object.hasOwn(settings, "providerInstances") ? settings.providerInstances : {};
  if (!instances || typeof instances !== "object" || Array.isArray(instances))
    throw bootstrapStageError("validate", "T3 identity cannot be verified.");
  const threads = shell.threads.map((thread) => {
    const id = providerSlug(thread?.providerInstanceId);
    if (!id) throw bootstrapStageError("validate", "T3 provider identity cannot be verified.");
    return { ...thread, providerInstanceId: id };
  });
  let entries;
  try { entries = project(instances, threads); }
  catch { throw bootstrapStageError("validate", "T3 provider identity cannot be verified."); }
  return { environment: { ...environment, environmentId }, shell: { ...shell, threads }, entries };
}

// The shell and config must be served by the same T3 WebSocket. Independent
// HTTP requests, even bracketed by descriptors, cannot exclude an A-B-A swap.
export async function readBoundSnapshot(t3, cookie, timeoutMs = 6000, expectedEnvironmentId, timing, shellTimeoutMs = timeoutMs) {
  const startedAt = performance.now();
  let ticketResponse, ticket;
  try {
    ticketResponse = await fetch(new URL("/api/auth/websocket-ticket/rpc", t3), {
      method: "POST", headers: { cookie: cookie || "", "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
      body: "{}", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!ticketResponse.ok) throw new Error("ticket refused");
    ({ ticket } = await ticketResponse.json());
    if (typeof ticket !== "string" || !ticket) throw new Error("ticket missing");
  } catch {
    throw bootstrapStageError("ticket", "T3 identity is unavailable.");
  }
  const url = new URL("/ws", t3);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return new Promise((resolve, reject) => {
    let socket;
    try { socket = new WebSocket(url); }
    catch { reject(bootstrapStageError("ws-open", "T3 identity is unavailable.")); return; }
    let config, shell, finished = false, phase = "ws-open", timer;
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const stage = phase === "shell-timeout" ? "shell-timeout" : phase;
        finish(bootstrapStageError(stage, stage === "shell-timeout" ? "T3 identity timed out." : "T3 identity is unavailable."));
      }, ms);
    };
    // The original socket-open/config/shell path shares one deadline. The initial
    // GET may replace it once, after verified config, with its longer shell-only bound.
    arm(timeoutMs);
    function finish(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch {}
      if (timing) timing.totalMs = performance.now() - startedAt;
      if (error) reject(error); else resolve(value);
    }
    socket.onopen = () => {
      phase = "config";
      try {
        // The shell is requested only after this socket's environment is known and, when the caller
        // already verified one, matches it: nothing is read from a different environment's socket.
        socket.send(JSON.stringify({ _tag: "Request", id: "config", tag: "server.getConfig", payload: {}, headers: [] }));
      } catch { finish(bootstrapStageError("config", "T3 identity is unavailable.")); }
    };
    socket.onerror = () => finish(bootstrapStageError("ws-error", "T3 identity is unavailable."));
    socket.onclose = () => finish(bootstrapStageError("ws-close", "T3 identity is unavailable."));
    socket.onmessage = ({ data }) => {
      try {
        const decoded = JSON.parse(data);
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (frame?._tag === "Ping") { socket.send(JSON.stringify({ _tag: "Pong" })); continue; }
          if (frame?._tag === "Defect")
            throw bootstrapStageError(phase === "config" ? "config" : "validate", "T3 identity cannot be verified.");
          if (frame?._tag === "Exit" && frame.requestId === "config") {
            if (phase !== "config" || config !== undefined)
              throw bootstrapStageError("validate", "T3 identity cannot be verified.");
            if (frame.exit?._tag !== "Success") throw bootstrapStageError("config", "T3 identity is unavailable.");
            const verifiedConfig = frame.exit.value;
            const socketEnvironment = typeof verifiedConfig?.environment?.environmentId === "string" ? verifiedConfig.environment.environmentId.trim() : "";
            if (expectedEnvironmentId !== undefined && socketEnvironment !== expectedEnvironmentId)
              throw bootstrapStageError("validate", "T3 environment changed during the project read.", { environmentChanged: true });
            config = verifiedConfig;
            phase = "shell-timeout";
            if (shellTimeoutMs !== timeoutMs) arm(shellTimeoutMs);
            socket.send(JSON.stringify({ _tag: "Request", id: "shell", tag: "orchestration.subscribeShell", payload: {}, headers: [] }));
          }
          if (frame?._tag === "Exit" && frame.requestId === "shell")
            throw bootstrapStageError("validate", "T3 shell is unavailable.");
          if (frame?._tag === "Chunk" && frame.requestId === "shell") {
            socket.send(JSON.stringify({ _tag: "Ack", requestId: "shell" }));
            for (const item of frame.values || []) if (item.kind === "snapshot" && !item.resolvedRepositoryIdentityRoots) {
              if (timing && timing.firstShellChunkMs === undefined) timing.firstShellChunkMs = performance.now() - startedAt;
              shell = item.snapshot;
            }
          }
        }
        if (config && shell) finish(null, validateBoundSnapshot(config, shell, expectedEnvironmentId));
      } catch (error) {
        finish(error?.bootstrapStage ? error : bootstrapStageError("validate", "T3 identity cannot be verified."));
      }
    };
  });
}
