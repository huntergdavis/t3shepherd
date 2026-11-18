export async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-t3-orchestration-protocol": "2",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(
      typeof data.error === "string"
        ? data.error
        : data.message || "Request failed (" + res.status + ").",
    );
  }
  return res.json();
}
export async function rpc(tag, payload) {
  const { ticket } = await api("/api/auth/websocket-ticket/rpc", {});
  const url = new URL("/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(
      () => finish(new Error("T3 did not confirm the request.")),
      15000,
    );
    function finish(error, value) {
      clearTimeout(timer);
      ws.onclose = null;
      ws.close();
      if (error) reject(error);
      else resolve(value);
    }
    ws.onopen = () =>
      ws.send(
        JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }),
      );
    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        for (const frame of Array.isArray(data) ? data : [data]) {
          if (frame._tag === "Exit" && String(frame.requestId) === "1") {
            if (frame.exit._tag === "Success") finish(null, frame.exit.value);
            else
              finish(
                new Error(
                  "T3 declined the request. Check the thread in Workspace.",
                ),
              );
          }
        }
      } catch {
        finish(new Error("Unexpected response from T3."));
      }
    };
    ws.onerror = () => finish(new Error("T3 connection failed."));
    ws.onclose = () =>
      finish(new Error("T3 closed the connection before confirming."));
  });
}
export const dispatch = (command) =>
  rpc("orchestration.dispatchCommand", {
    commandId: crypto.randomUUID(),
    ...command,
  });
export function requestsFor(thread, projection) {
  const items = new Map(
    projection.turnItems
      .filter((item) => item.type === "user_input_request")
      .map((item) => [item.requestId, item]),
  );
  return projection.runtimeRequests
    .filter((r) => r.kind === "user_input" && r.status === "pending")
    .map((r) => ({
      thread,
      id: r.id,
      createdAt: r.createdAt,
      fields: items.get(r.id)?.questions || [],
      nativeOnly:
        r.responseCapability?.type === "not_resumable" ||
        items.get(r.id)?.questionAnswer != null,
    }));
}
export function questionSource(entries = [], errors = []) {
  return {
    entries,
    errors,
    status: errors.length ? "unavailable" : entries.length ? "available" : "empty",
  };
}

const approvalKinds = new Set([
  "command", "file-read", "file-change", "mcp-elicitation", "permission",
]);

export async function nativeQuestions(threads, project, get = api) {
  const results = await Promise.all(
    threads.filter((thread) =>
      (!project || thread.projectId === project) && thread.pendingRuntimeRequest,
    ).map(async (thread) => {
      try {
        const { projection } = await get(
          "/api/orchestration/threads/" + encodeURIComponent(thread.id),
        );
        if (projection.thread?.id !== thread.id || projection.thread.projectId !== thread.projectId)
          throw new Error("Native request scope changed.");
        return {
          entries: [
            ...requestsFor(thread, projection),
            ...projection.runtimeRequests
              .filter((r) => r.status === "pending" && approvalKinds.has(r.kind))
              .map((r) => ({ thread, id: r.id, approval: true, createdAt: r.createdAt })),
          ],
        };
      } catch (error) {
        const pending = thread.pendingRuntimeRequest;
        const entries = pending.kind === "user_input" || approvalKinds.has(pending.kind)
          ? [{
              thread,
              id: pending.id,
              approval: approvalKinds.has(pending.kind),
              fields: [],
              nativeOnly: true,
              unverified: true,
              createdAt: pending.createdAt,
            }]
          : [];
        return { entries, error: thread.title + ": " + error.message };
      }
    }),
  );
  return questionSource(
    results.flatMap(({ entries }) => entries).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    results.flatMap(({ error }) => error ? [error] : []),
  );
}

export async function readDesk({ deferQuestions = false } = {}) {
  const { paired, shell, desk, env } = await api("/desk/api/bootstrap");
  if (!paired) return null;
  if (env.orchestrationProtocolVersion !== 2)
    throw new Error("This T3 version needs an adapter update.");
  const threads = shell.threads.filter((t) => !t.archivedAt);
  const ownerThreads = new Set(
    desk.roles
      .filter((r) => ["vp", "coordinator"].includes(r.role.toLowerCase()))
      .map((r) => r.thread),
  );
  const pending = threads.filter(
    (t) => ownerThreads.has(t.id) && t.pendingRuntimeRequest,
  );
  const loadQuestions = async () => {
    const groups = await Promise.all(
      pending.map(async (thread) => {
        const { projection } = await api(
          "/api/orchestration/threads/" + encodeURIComponent(thread.id),
        );
        return requestsFor(thread, projection);
      }),
    );
    return groups.flat().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  };
  const loadAfterRender = deferQuestions && pending.length > 0;
  return {
    sequence: shell.snapshotSequence,
    threads,
    projects: shell.projects.filter((p) => !p.archivedAt),
    desk,
    env,
    questions: loadAfterRender ? [] : await loadQuestions(),
    loadQuestions: loadAfterRender ? loadQuestions : null,
  };
}
