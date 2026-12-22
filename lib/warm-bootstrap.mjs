import { fstatSync, readFileSync } from "node:fs";
import { validateBoundSnapshot } from "../provider-identity.mjs";
export const warmBootstrapFreshMs = 15_000, warmBootstrapInitialDeadlineMs = 120_000,
  warmBootstrapParseRetryFloorMs = 60_000;
const pingEveryMs = 5_000, stableUptimeMs = 60_000, maxBearerBytes = 64 * 1024;
class WarmBootstrapRefreshError extends Error {}
export function loadWarmBootstrapBearer(env = process.env, { stat = fstatSync, read = readFileSync } = {}) {
  if (env.DESK_WARM_BOOTSTRAP !== "1") return null;
  try {
    const info = stat(3);
    if (!info.isFile() || info.size < 1 || info.size > maxBearerBytes || (info.mode & 0o777) !== 0o600) return null;
    const bearer = read(3, "utf8").trim();
    return bearer && Buffer.byteLength(bearer) <= maxBearerBytes && !/[\s\u0000]/.test(bearer) ? bearer : null;
  } catch { return null; }
}
const cloneBound = ({ environment, shell, entries }) => ({ environment: { ...environment },
  shell: { ...shell, projects: shell.projects.map(project => ({ ...project })), threads: shell.threads.map(thread => ({ ...thread })),
    ...(Array.isArray(shell.archivedThreads) ? { archivedThreads: shell.archivedThreads.map(thread => ({ ...thread })) } : {}) },
  entries: Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, { ...entry }])) });
const upsert = (rows, row) => { const index = rows.findIndex(candidate => candidate.id === row.id); return index < 0 ? [...rows, row] : rows.map((candidate, at) => at === index ? row : candidate); };
function applyShellItem(shell, item) {
  if (!item || typeof item !== "object") throw new Error("invalid shell item");
  if (item.kind === "synchronized") return shell;
  if (item.kind === "snapshot-required") throw new WarmBootstrapRefreshError("shell snapshot required");
  if (!shell) {
    if (item.kind !== "snapshot" || item.resolvedRepositoryIdentityRoots !== undefined || !item.snapshot ||
        !Number.isSafeInteger(item.snapshot.snapshotSequence) || item.snapshot.snapshotSequence < 0 ||
        !Array.isArray(item.snapshot.projects) || item.snapshot.projects.some(row => !row || typeof row.id !== "string" || typeof row.workspaceRoot !== "string") ||
        !Array.isArray(item.snapshot.threads) || item.snapshot.threads.some(row => !row || typeof row.id !== "string" || typeof row.projectId !== "string") || !Array.isArray(item.snapshot.archivedThreads))
      throw new Error("missing shell baseline");
    return item.snapshot;
  }
  if (item.kind === "snapshot") {
    if (!Array.isArray(item.resolvedRepositoryIdentityRoots) || !item.snapshot ||
        !Number.isSafeInteger(item.snapshot.snapshotSequence) || item.snapshot.snapshotSequence < 0 ||
        !Array.isArray(item.snapshot.projects) || !Array.isArray(item.snapshot.threads) || !Array.isArray(item.snapshot.archivedThreads) ||
        item.resolvedRepositoryIdentityRoots.some(root => typeof root !== "string") || item.snapshot.projects.some(project =>
          !project || typeof project.id !== "string" || typeof project.workspaceRoot !== "string"))
      throw new Error("invalid shell enrichment");
    const candidates = new Map(item.snapshot.projects.map(project => [project.id, project]));
    const roots = new Set(item.resolvedRepositoryIdentityRoots);
    let changed = false;
    const projects = shell.projects.map(project => {
      const candidate = candidates.get(project.id);
      if (!candidate || candidate.workspaceRoot !== project.workspaceRoot) return project;
      const repositoryIdentity = roots.has(project.workspaceRoot) ? candidate.repositoryIdentity
        : project.repositoryIdentity == null && candidate.repositoryIdentity != null ? candidate.repositoryIdentity : project.repositoryIdentity;
      if (JSON.stringify(project.repositoryIdentity) === JSON.stringify(repositoryIdentity)) return project;
      changed = true; return { ...project, repositoryIdentity };
    });
    return changed ? { ...shell, projects } : shell;
  }
  if (!["project.updated", "project.removed", "thread.updated", "thread.removed"].includes(item.kind) ||
      !Number.isSafeInteger(item.sequence) || item.sequence < 0) throw new Error("unknown shell update");
  // This cursor is global: the pinned browser reducer advances over filtered sequence gaps.
  if (item.sequence <= shell.snapshotSequence) return shell;
  if (item.kind === "project.updated") {
    if (!item.project || typeof item.project.id !== "string" || typeof item.project.workspaceRoot !== "string") throw new Error("invalid project update");
    const previous = shell.projects.find(project => project.id === item.project.id);
    const project = item.project.repositoryIdentity == null && previous?.repositoryIdentity != null && previous.workspaceRoot === item.project.workspaceRoot
      ? { ...item.project, repositoryIdentity: previous.repositoryIdentity } : item.project;
    return { ...shell, projects: upsert(shell.projects, project), snapshotSequence: item.sequence };
  }
  if (item.kind === "project.removed") {
    if (typeof item.projectId !== "string") throw new Error("invalid project removal");
    return { ...shell, projects: shell.projects.filter(project => project.id !== item.projectId), snapshotSequence: item.sequence };
  }
  if ((item.kind === "thread.updated" && (!item.thread || typeof item.thread.id !== "string" || typeof item.thread.projectId !== "string" ||
       typeof item.thread.providerInstanceId !== "string" || !["active", "archive"].includes(item.location))) ||
      (item.kind === "thread.removed" && (typeof item.threadId !== "string" || !["active", "archive"].includes(item.location))))
    throw new Error("invalid thread update");
  const id = item.kind === "thread.updated" ? item.thread.id : item.threadId;
  const without = rows => rows.filter(thread => thread.id !== id);
  return { ...shell,
    threads: item.kind === "thread.updated" && item.location === "active" ? upsert(shell.threads, item.thread) : without(shell.threads),
    archivedThreads: without(shell.archivedThreads), snapshotSequence: item.sequence };
}
export function createWarmBootstrap({ t3, bearerToken, fetcher = fetch, WebSocketClass = WebSocket, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, random = Math.random, onStartup, onVerifiedSnapshot, onDisconnect } = {}) {
  let stopped = false, active = null, current = null, reconnectTimer, reconnectAttempt = 0;
  const notify = callback => { try { Promise.resolve(callback?.()).catch(() => {}); } catch {} };
  const later = (callback, delay) => { const timer = schedule(callback, delay); timer?.unref?.(); return timer; };
  const scheduleReconnect = (minimumDelayMs = 0) => {
    if (stopped || reconnectTimer) return;
    const backoff = Math.min(30_000, 1000 * 2 ** Math.min(reconnectAttempt++, 5)) + Math.floor(random() * 250);
    reconnectTimer = later(() => { reconnectTimer = undefined; void connect(); }, Math.max(minimumDelayMs, backoff)); };
  const fail = (connection, reconnectFloorMs = 0) => {
    if (active !== connection) return;
    active = null; current = null; cancel(connection.heartbeat); cancel(connection.baselineDeadline); cancel(connection.stableTimer); connection.controller.abort();
    if (connection.socket) { connection.socket.onopen = connection.socket.onmessage = connection.socket.onerror = connection.socket.onclose = null; try { connection.socket.close(); } catch {} }
    notify(onDisconnect); scheduleReconnect(reconnectFloorMs);
  };
  const heartbeat = connection => {
    if (active !== connection || stopped) return;
    if (!connection.socket || connection.socket.readyState !== 1 ||
        (connection.verified && now() - connection.lastFrameAt >= warmBootstrapFreshMs)) return fail(connection);
    try { connection.socket.send(JSON.stringify({ _tag: "Ping" })); } catch { return fail(connection); }
    connection.heartbeat = later(() => heartbeat(connection), pingEveryMs);
  };
  const publish = connection => {
    if (!connection.config || !connection.shell) return; current = { connection, bound: validateBoundSnapshot(connection.config, connection.shell, connection.environmentId) };
    if (!connection.verified) { connection.verified = true; cancel(connection.baselineDeadline); connection.stableTimer = later(() => { if (active === connection) reconnectAttempt = 0; }, stableUptimeMs); notify(onVerifiedSnapshot); } };
  async function connect() {
    if (stopped || active) return;
    const connection = { controller: new AbortController(), socket: null, config: null, shell: null,
      environmentId: null, lastFrameAt: 0, heartbeat: undefined, baselineDeadline: undefined, stableTimer: undefined, verified: false };
    active = connection; connection.baselineDeadline = later(() => fail(connection), warmBootstrapInitialDeadlineMs);
    try {
      const response = await fetcher(new URL("/api/auth/websocket-ticket/rpc", t3), { method: "POST", redirect: "error",
        headers: { authorization: `Bearer ${bearerToken}`, "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
        body: "{}", signal: AbortSignal.any([AbortSignal.timeout(6000), connection.controller.signal]) });
      const answer = response.ok ? await response.json() : null;
      if (typeof answer?.ticket !== "string" || !answer.ticket) throw new Error("ticket refused");
      if (active !== connection || stopped) return;
      const url = new URL("/ws", t3);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("wsTicket", answer.ticket); url.searchParams.set("orchestrationProtocol", "2");
      const socket = connection.socket = new WebSocketClass(url);
      socket.onopen = () => { try {
        socket.send(JSON.stringify({ _tag: "Request", id: "config", tag: "subscribeServerConfig", payload: { omitKeybindings: true }, headers: [] }));
        socket.send(JSON.stringify({ _tag: "Request", id: "shell", tag: "orchestration.subscribeShell", payload: {}, headers: [] }));
        connection.heartbeat = later(() => heartbeat(connection), pingEveryMs);
      } catch { fail(connection); } };
      socket.onerror = socket.onclose = () => fail(connection);
      socket.onmessage = ({ data }) => {
        if (active !== connection) return;
        try {
          const decoded = JSON.parse(data);
          const frames = Array.isArray(decoded) ? decoded : [decoded];
          if (!frames.length) throw new Error("empty socket frame");
          let changed = false;
          for (const frame of frames) {
            if (frame?._tag === "Ping") { socket.send(JSON.stringify({ _tag: "Pong" })); connection.lastFrameAt = now(); continue; }
            if (frame?._tag === "Pong") { connection.lastFrameAt = now(); continue; }
            if (frame?._tag !== "Chunk" || !["config", "shell"].includes(frame.requestId) || !Array.isArray(frame.values) || !frame.values.length)
              throw new Error("unexpected socket frame");
            socket.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId })); connection.lastFrameAt = now();
            if (frame.requestId === "config") for (const event of frame.values) {
              if (event?.version !== 1) throw new Error("invalid config update");
              if (connection.config) {
                if (["providerStatuses", "providerStatusDeltas", "keybindingsUpdated", "environmentThemesUpdated"].includes(event.type)) continue;
                if (["settingsUpdated", "snapshot"].includes(event.type)) throw new WarmBootstrapRefreshError("config changed");
                throw new Error("unknown config update");
              }
              if (event.type !== "snapshot") throw new Error("missing config baseline");
              connection.config = event.config; changed = true;
              connection.environmentId = typeof event.config?.environment?.environmentId === "string"
                ? event.config.environment.environmentId.trim() : "";
              if (!connection.environmentId || !event.config?.settings || typeof event.config.settings !== "object" || Array.isArray(event.config.settings))
                throw new Error("invalid config snapshot");
            }
            else for (const item of frame.values) {
              const next = applyShellItem(connection.shell, item);
              if (next !== connection.shell) { connection.shell = next; changed = true; }
            }
          }
          if (changed) publish(connection);
        } catch (error) { fail(connection, error instanceof WarmBootstrapRefreshError ? 0 : warmBootstrapParseRetryFloorMs); }
      };
    } catch { fail(connection); }
  }
  const available = environmentId => Boolean(current && current.connection === active && active.socket?.readyState === 1 && current.bound.environment.environmentId === environmentId && now() - active.lastFrameAt < warmBootstrapFreshMs);
  return {
    start() { if (!stopped) { notify(onStartup); void connect(); } }, available,
    read(environmentId) {
      if (!available(environmentId)) return null;
      return { generation: current, bound: cloneBound(current.bound) };
    },
    isCurrent: lease => Boolean(lease && current === lease.generation && available(current.bound.environment.environmentId)),
    stop() { stopped = true; cancel(reconnectTimer); reconnectTimer = undefined; if (active) fail(active); current = null; },
  };
}
