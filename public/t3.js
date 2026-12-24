import { approvalKinds, approvalSnapshot, canChooseApproval, matchApproval } from "./native-approval.js";

// Ordinary Desk reads retain the existing 45 s browser bound.
export const DESK_FETCH_ABORT_MS = 45000;
// Initial GET /desk/api/bootstrap alone covers the server's bounded worst case:
// session + two descriptors + ticket/config + 120 s shell wait + response overhead.
export const DESK_BOOTSTRAP_FETCH_ABORT_MS = 210000;
// Desk routes whose server side reads the full shell (status, role assignment,
// identity refresh, approval decision and approval handoff) wait up to 120 s for
// the snapshot, then run the unchanged dispatch windows: 210 s worst case in
// lib/shell-deadlines.mjs. The browser must outlast that so it never abandons a
// decision the server is still sending; it keeps a 30 s margin.
export const DESK_FULL_SHELL_FETCH_ABORT_MS = 240000;
// Give nativeQuestions time after the fetch abort to report per-thread errors
// and retain unverified rows before the desk uses its source backstop.
export const NATIVE_QUESTIONS_DEADLINE_MS = DESK_FETCH_ABORT_MS + 5000;

const FULL_SHELL_WRITES = new Set(["/desk/api/approval", "/desk/api/approval/activity", "/desk/api/role"]);
export function deskFetchAbortMs(path, body) {
  if (path === "/desk/api/bootstrap")
    return body === undefined ? DESK_BOOTSTRAP_FETCH_ABORT_MS
      : body?.refresh === true ? DESK_FULL_SHELL_FETCH_ABORT_MS : DESK_FETCH_ABORT_MS;
  if (body !== undefined) return FULL_SHELL_WRITES.has(path) ? DESK_FULL_SHELL_FETCH_ABORT_MS : DESK_FETCH_ABORT_MS;
  const [route, query = ""] = path.split("?");
  // The host and project-disk panels never read the shell; other status reads do.
  return route === "/desk/api/status" && !["host", "project-disk"].includes(new URLSearchParams(query).get("panel"))
    ? DESK_FULL_SHELL_FETCH_ABORT_MS : DESK_FETCH_ABORT_MS;
}

export async function api(path, body, signal) {
  const timeout = AbortSignal.timeout(deskFetchAbortMs(path, body));
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-t3-orchestration-protocol": "2",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error = new Error(
      typeof data.error === "string"
        ? data.error
        : data.message || "Request failed (" + res.status + ").",
    );
    error.status = res.status;
    throw error;
  }
  return res.json();
}
async function rpcSocketUrl(signal) {
  const { ticket } = await api("/api/auth/websocket-ticket/rpc", {}, signal);
  const url = new URL("/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return url;
}

// The issue RPC schema exposes typed reasons and details. Leave nested causes
// and defects out of the desk message because they can contain tool internals.
function issueListError(cause) {
  if (!Array.isArray(cause)) return undefined;
  for (const item of cause) {
    if (item?._tag !== "Fail") continue;
    const error = item.error;
    if (error?._tag === "IssueOperationError" && typeof error.detail === "string")
      return error.detail;
    if (error?._tag === "IssueUnavailableError") {
      switch (error.reason) {
        case "tool-missing": return "The issue tracker tool is missing or not set up.";
        case "unauthenticated": return "The issue tracker has no working credentials.";
        case "tracker-unsupported": return "T3 cannot browse issues for this project.";
      }
    }
    if (error?._tag === "EnvironmentAuthorizationError")
      return "This T3 session does not have permission to list issues.";
  }
}

export const rpcInEnvironment = (environmentId, signal) => (tag, payload, beforeSend, onSendAttempt) =>
  rpc(tag, payload, beforeSend, onSendAttempt, environmentId, signal);

export async function rpc(tag, payload, beforeSend = () => {}, onSendAttempt = () => {}, environmentId, signal) {
  const url = await rpcSocketUrl(signal);
  signal?.throwIfAborted();
  beforeSend();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(
      () => finish(new Error("T3 did not confirm the request.")),
      tag === "orchestration.getThreadProjection" ? NATIVE_QUESTIONS_DEADLINE_MS : DESK_FETCH_ABORT_MS,
    );
    const abort = () => finish(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    function finish(error, value) {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      ws.onopen = ws.onerror = ws.onclose = ws.onmessage = null;
      ws.close();
      if (error) reject(error);
      else resolve(value);
    }
    let verifying = environmentId !== undefined;
    function send(id, method, input) {
      ws.send(JSON.stringify({ _tag: "Request", id, tag: method, payload: input, headers: [] }));
    }
    function sendRequest() {
      beforeSend();
      onSendAttempt();
      send("1", tag, payload);
    }
    ws.onopen = () => {
      try {
        if (verifying) {
          beforeSend();
          send("0", "server.getConfig", {});
        } else sendRequest();
      } catch (error) { finish(error); }
    };
    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        for (const frame of Array.isArray(data) ? data : [data]) {
          if (frame._tag !== "Exit") continue;
          const id = String(frame.requestId);
          if (verifying && id === "0") {
            if (!environmentId || frame.exit?._tag !== "Success" ||
                frame.exit.value?.environment?.environmentId !== environmentId)
              return finish(new Error("T3 environment changed or could not be verified. Refresh the desk."));
            verifying = false;
            try { sendRequest(); } catch (error) { return finish(error); }
          } else if (!verifying && id === "1") {
            if (frame.exit._tag === "Success") {
              finish(null, frame.exit.value);
            } else {
              const rejectedAnswer = tag === "orchestration.dispatchCommand" &&
                payload.type === "runtime-request.respond" &&
                Array.isArray(frame.exit.cause)
                ? frame.exit.cause.find(({ _tag, error }) =>
                    _tag === "Fail" && error?._tag === "OrchestrationV2DispatchCommandError",
                  )?.error
                : undefined;
              const rejectedProjection = tag === "orchestration.getThreadProjection" && Array.isArray(frame.exit.cause)
                ? frame.exit.cause.find(({ _tag, error }) =>
                    _tag === "Fail" && error?._tag === "OrchestrationV2GetThreadProjectionError",
                  )?.error
                : undefined;
              finish(new Error(
                rejectedProjection?.message || rejectedAnswer?.detail || rejectedAnswer?.message ||
                (tag === "issues.list" ? issueListError(frame.exit.cause) : undefined) ||
                "T3 declined the request. Check the thread in Workspace.",
              ));
            }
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
// Read-only shell stream. Reconnect with a full snapshot so changes made
// during a disconnect do not depend on replay retention.
export function subscribeShell(onChange, onAuthFailure = () => {}, options = {}) {
  const initialAfterSequence = typeof options === "number" ? options : options?.afterSequence;
  const onSnapshotRequired = (typeof options === "object" && typeof options?.onSnapshotRequired === "function") ? options.onSnapshotRequired : undefined;
  let stopped = false;
  let socket, retryTimer, handshakeTimer;
  let backoff = 1000;
  let firstSnapshot = true;
  let firstSocket = true;
  let afterSequence = initialAfterSequence;

  function close() {
    clearTimeout(handshakeTimer);
    if (!socket) return;
    socket.onclose = socket.onerror = socket.onopen = socket.onmessage = null;
    socket.close();
    socket = null;
  }

  function reconnect() {
    clearTimeout(retryTimer);
    close();
    if (stopped) return;
    retryTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30000);
  }

  async function connect() {
    const thisIsFirstSocket = firstSocket;
    firstSocket = false;
    try {
      const url = await rpcSocketUrl();
      if (stopped) return;
      socket = new WebSocket(url);
      handshakeTimer = setTimeout(reconnect, DESK_FETCH_ABORT_MS);
      socket.onerror = socket.onclose = reconnect;
      socket.onopen = () => { firstSnapshot = true; const payload = (thisIsFirstSocket && Number.isSafeInteger(afterSequence)) ? { afterSequence } : {};
        socket.send(JSON.stringify({
        _tag: "Request", id: "1", tag: "orchestration.subscribeShell", payload, headers: [],
      })); };
      socket.onmessage = ({ data }) => {
        try {
          const decoded = JSON.parse(data);
          // Any frame from the server proves the connection is alive, so reset
          // the handshake timer (including Pong keepalives) instead of waiting
          // only for the first Chunk.
          if (handshakeTimer) {
            clearTimeout(handshakeTimer);
            handshakeTimer = setTimeout(reconnect, DESK_FETCH_ABORT_MS);
          }
          for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
            if (frame._tag === "Ping") {
              socket.send(JSON.stringify({ _tag: "Pong" }));
              continue;
            }
            if (frame._tag === "Defect" || frame._tag === "Exit") return reconnect();
            if (frame._tag !== "Chunk" || String(frame.requestId) !== "1") continue;
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
            backoff = 1000;
            socket.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
            for (const item of frame.values) {
              if (item.kind === "synchronized") {
                firstSnapshot = false;
                continue;
              }
              if (item.kind === "snapshot-required") {
                firstSnapshot = false;
                afterSequence = undefined;
                try { onSnapshotRequired?.(); } catch {}
                // Fall back to a full snapshot on a fresh socket immediately.
                close();
                if (!stopped) connect();
                return;
              }
              if (item.kind === "snapshot") {
                // Enrichment snapshots are partial. Their sequence can still
                // invalidate the local list, which is reread in full.
                // The first snapshot of a connection is flagged so callers can
                // avoid a redundant bootstrap re-read when it matches.
                onChange(item.snapshot.snapshotSequence, !item.resolvedRepositoryIdentityRoots, firstSnapshot, thisIsFirstSocket);
                firstSnapshot = false;
              } else if (Number.isSafeInteger(item.sequence)) {
                onChange(item.sequence, false, firstSnapshot, thisIsFirstSocket);
                firstSnapshot = false;
              }
            }
          }
        } catch {
          reconnect();
        }
      };
    } catch (error) {
      // A rejected ticket may mean the pairing ended; let the desk revalidate it. Other failures just reconnect.
      if (!stopped && error.status === 401) onAuthFailure();
      reconnect();
    }
  }

  void connect();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    close();
  };
}

export const dispatch = (command, beforeSend, environmentId) =>
  rpc("orchestration.dispatchCommand", {
    commandId: crypto.randomUUID(),
    ...command,
  }, beforeSend, undefined, environmentId);
export async function respondToQuestion(threadId, requestId, answers, beforeSend, environmentId) {
  // The public command routes by thread and request. T3 translates live
  // replies to the provider session and handles message replies internally.
  const result = await dispatch({
    type: "runtime-request.respond",
    threadId,
    requestId,
    answers,
  }, beforeSend, environmentId);
  if (!Number.isSafeInteger(result?.sequence) || result.sequence < 0)
    throw new Error("T3 did not confirm the answer: missing or invalid dispatch sequence. Check the thread in Workspace.");
}

function actionableCapability(capability) {
  return capability?.type === "message" ||
    (capability?.type === "live" && Boolean(capability.providerSessionId));
}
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
      responseCapability: r.responseCapability,
      fields: items.get(r.id)?.questions || [],
      nativeOnly: !actionableCapability(r.responseCapability) || items.get(r.id)?.questionAnswer != null,
    }));
}
// --- Questions audit (issue #107): read-only, every status, no response controls ---
// The recorded answer is T3's own shape (checked in the installed client schema, t3-0.1.11-nightly.20261117.4851):
//   questionAnswer = { requestId, questionTextById: {id: text}, answers: {id: string | array}, attachmentsByQuestionId: {id: [...]} }
// and a runtime request may itself carry `answers` and `resolvedAt` once resolved. A bare answers map, a string or an
// array of such is accepted too. Anything unreadable is reported as answered with the text unavailable, never guessed.
const valueText = (value) => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const items = value.map(valueText);
    return items.length && items.every((item) => item !== null) ? items.join(", ") : null;
  }
  if (value && typeof value === "object") return valueText(value.answer ?? value.label ?? value.value ?? value.text ?? null);
  return null;
};
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export function answerText(recorded) {
  if (recorded == null) return null;
  if (typeof recorded === "string" || typeof recorded === "number" || typeof recorded === "boolean") return String(recorded);
  const envelope = isRecord(recorded) && isRecord(recorded.answers);
  const answers = envelope ? recorded.answers : recorded;
  const parts = Array.isArray(answers) ? answers : Object.entries(answers).map(([key, value]) => ({ id: key, value }));
  const lines = parts.map((part) => {
    if (part == null) return null;
    if (typeof part === "string") return part;
    const text = valueText(part.value ?? part.answer ?? part.text);
    return text === null ? null : (part.id ? part.id + ": " : "") + text;
  });
  if (!lines.length || !lines.every((line) => line !== null)) return null;
  const attachments = envelope && isRecord(recorded.attachmentsByQuestionId) ? Object.values(recorded.attachmentsByQuestionId).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0) : 0;
  return lines.join("\n") + (attachments ? "\n[" + attachments + " attachment" + (attachments === 1 ? "" : "s") + " not shown]" : "");
}
export function auditEntries(thread, projection) {
  const items = new Map((projection.turnItems || []).filter((item) => item.type === "user_input_request").map((item) => [item.requestId, item]));
  const requests = (projection.runtimeRequests || []).filter((r) => r.kind === "user_input");
  const seen = new Set();
  const entry = (id, request, item) => {
    // Recorded on the turn item, or on the resolved runtime request itself (T3's request schema has `answers`).
    const recorded = item?.questionAnswer ?? request?.answers;
    const pending = (request ? request.status === "pending" : false) && recorded == null;
    const texts = isRecord(item?.questionAnswer?.questionTextById) ? item.questionAnswer.questionTextById : {};
    const asked = (item?.questions || []).map((q) => ({ id: q.id, question: q.question ?? q.header ?? texts[q.id] ?? "" }));
    return {
      thread, id, projectId: thread.projectId, createdAt: request?.createdAt ?? item?.createdAt ?? null,
      answeredAt: request?.resolvedAt ?? null,
      // "closed" is a request that is no longer pending and has no recorded answer anywhere (for example cancelled or expired).
      status: pending ? "pending" : recorded != null ? "answered" : "closed",
      // When the item carries no question list, the question text recorded with the answer is used.
      questions: asked.length ? asked : Object.entries(texts).map(([qid, question]) => ({ id: qid, question: String(question) })),
      answer: answerText(recorded), answerRecorded: recorded != null,
    };
  };
  const rows = requests.map((request) => { seen.add(request.id); return entry(request.id, request, items.get(request.id)); });
  for (const [id, item] of items) if (!seen.has(id)) rows.push(entry(id, null, item));
  return rows;
}
// Which threads the audit reads. `priorityIds` (bound to VP or Coordinator now or in the past, or holding a pending
// request) are always read. Every other thread T3 lists, archived ones included, follows newest-activity first up to
// `cap` of them; the rest are counted as not read, never silently dropped. The projection call is read-only and the
// number of simultaneous calls is bounded by readQuestionAudit.
export const AUDIT_OTHER_THREAD_CAP = 300;
export function selectAuditThreads(allThreads, priorityIds, cap = AUDIT_OTHER_THREAD_CAP) {
  const byId = new Map(allThreads.map((t) => [t.id, t]));
  const chosen = [...new Set(priorityIds)].filter((id) => byId.has(id));
  const missing = new Set(priorityIds).size - chosen.length;
  const taken = new Set(chosen);
  const recency = (t) => String(t.updatedAt ?? t.latestTurn?.completedAt ?? t.createdAt ?? "");
  const rest = allThreads.filter((t) => !taken.has(t.id)).sort((a, b) => recency(b).localeCompare(recency(a)));
  const others = rest.slice(0, cap);
  return { threads: [...chosen.map((id) => byId.get(id)), ...others], priority: chosen.length, others: others.length, notRead: rest.length - others.length, missing };
}
// Each thread is read once through the same scoped projection call the Questions view uses, so access is the owner
// session's. At most `concurrency` reads are in flight; `isCurrent` lets the caller stop the pool when the render or
// environment it belongs to is gone (unread threads are then not counted as failures).
export async function readQuestionAudit(threads, get, { concurrency = 6, isCurrent = () => true, onProgress = () => {} } = {}) {
  const results = new Array(threads.length);
  let next = 0, done = 0;
  const worker = async () => {
    while (isCurrent()) {
      const index = next++;
      if (index >= threads.length) return;
      const thread = threads[index];
      try {
        const projection = await get("orchestration.getThreadProjection", { threadId: thread.id });
        if (projection.thread?.id !== thread.id || projection.thread.projectId !== thread.projectId) throw new Error("scope changed");
        results[index] = { rows: auditEntries(thread, projection), error: null };
      } catch (error) {
        results[index] = { rows: [], error: (thread.title || thread.id) + ": " + error.message };
      }
      onProgress(++done, threads.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, threads.length)) }, worker));
  const finished = results.filter(Boolean);
  const rows = finished.flatMap((r) => r.rows).sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  const errors = finished.flatMap((r) => (r.error ? [r.error] : []));
  return { rows, errors, threadsAttempted: finished.length, threadsRead: finished.length - errors.length, stopped: finished.length < threads.length };
}
export function questionSource(entries = [], errors = []) {
  return {
    entries,
    errors,
    status: errors.length ? "unavailable" : entries.length ? "available" : "empty",
  };
}

export async function nativeQuestions(threads, project, get, includeThreads = new Set()) {
  const results = await Promise.all(
    threads.filter((thread) =>
      (!project || thread.projectId === project) && (thread.pendingRuntimeRequest || includeThreads.has(thread.id)),
    ).map(async (thread) => {
      try {
        let timer;
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Native T3 requests timed out after ${NATIVE_QUESTIONS_DEADLINE_MS / 1000} seconds.`)), NATIVE_QUESTIONS_DEADLINE_MS);
        });
        const projection = await Promise.race([
          Promise.resolve().then(() => get("orchestration.getThreadProjection", { threadId: thread.id })), deadline,
        ]).finally(() => clearTimeout(timer));
        if (projection.thread?.id !== thread.id || projection.thread.projectId !== thread.projectId)
          throw new Error("Native request scope changed.");
        return {
          threadId: thread.id, verifiedThread: thread.id,
          entries: [
            ...requestsFor(thread, projection),
            ...projection.runtimeRequests
              .filter((r) => r.status === "pending" && approvalKinds.has(r.kind))
              .map((r) => {
                const card = matchApproval(projection, { projectId: thread.projectId, threadId: thread.id, requestId: r.id });
                const decisions = ["accept", "decline"].filter((decision) => canChooseApproval(card, decision));
                return { thread, id: r.id, approval: true, createdAt: r.createdAt,
                  responseCapability: r.responseCapability, nativeOnly: !decisions.length,
                  card, decisions, approvalSnapshot: card ? approvalSnapshot(card) : null };
              }),
          ],
        };
      } catch (error) {
        const pending = thread.pendingRuntimeRequest;
        const entries = pending && (pending.kind === "user_input" || approvalKinds.has(pending.kind))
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
        return { threadId: thread.id, entries, error: thread.title + ": " + error.message };
      }
    }),
  );
  return { ...questionSource(
    results.flatMap(({ entries }) => entries).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    results.flatMap(({ error }) => error ? [error] : []),
  ), verifiedThreads: results.flatMap(({ verifiedThread }) => verifiedThread ? [verifiedThread] : []), threadResults: results };
}

export async function readDesk({ deferQuestions = false, refreshProviders = false, signal } = {}) {
  // The explicit re-projection is a same-origin POST, like every other desk write;
  // the bootstrap that follows sends the projection filtered to the shell's instances.
  if (refreshProviders) {
    const result = await api("/desk/api/bootstrap", { refresh: true }, signal);
    if (result.paired === false) return null;
    if (result.refreshed === true) {
      if (typeof result.env?.environmentId !== "string" || !result.env.environmentId.trim())
        throw new Error("The refreshed desk environment could not be verified.");
    }
  }
  const { paired, shell, desk, env } = await api("/desk/api/bootstrap", undefined, signal);
  if (!paired) return null;
  if (typeof env?.environmentId !== "string" || !env.environmentId.trim())
    throw new Error("T3 environment identity is unavailable.");
  if (env.orchestrationProtocolVersion !== 2)
    throw new Error("This T3 version needs an adapter update.");
  const rawThreads = [...shell.threads, ...(shell.archivedThreads || [])];
  const threads = shell.threads.filter((t) => !t.archivedAt);
  const pending = threads.filter((t) => t.pendingRuntimeRequest);
  const loadQuestions = () => nativeQuestions(threads, undefined, rpcInEnvironment(env.environmentId));
  const loadAfterRender = deferQuestions && pending.length > 0;
  const questionResult = loadAfterRender ? null : await loadQuestions();
  return {
    sequence: shell.snapshotSequence,
    threads,
    projects: shell.projects.filter((p) => !p.archivedAt),
    rawThreads,
    rawProjects: shell.projects,
    desk,
    env,
    questions: questionResult?.entries || [],
    questionErrors: questionResult?.errors || [],
    loadQuestions: loadAfterRender ? loadQuestions : null,
  };
}
