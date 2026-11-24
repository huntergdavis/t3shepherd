import { t3SocketFailureKind } from "./t3-socket.mjs";

const resyncIntervalMs = 10 * 60_000;
const projectionRetryDelays = [2000, 5000, 15000];

export function startApprovalShellWatcher({ subscribe, poller, log = console.error }) {
  const pending = new Map(), queued = new Map(), projectionRetries = new Map();
  let stopped = false, running = false, controller, retryTimer;
  let backoff = 1000, immediateGapRetry = true;

  const isCurrent = thread => pending.get(thread.id) === thread;
  const projectionRetry = {
    isRetry: thread => projectionRetries.has(thread),
    unavailable(thread, error) {
      const failure = t3SocketFailureKind(error);
      if (stopped || !isCurrent(thread) || failure === "auth" || failure === "environment") return;
      const attempt = projectionRetries.get(thread)?.attempt ?? 0;
      const delay = projectionRetryDelays[attempt];
      if (delay === undefined) return;
      const timer = setTimeout(() => {
        if (stopped || !isCurrent(thread)) return;
        queued.set(thread.id, thread);
        void drain();
      }, delay);
      projectionRetries.set(thread, { attempt: attempt + 1, timer });
    },
  };

  function reset() {
    for (const { timer } of projectionRetries.values()) clearTimeout(timer);
    projectionRetries.clear();
    pending.clear();
    queued.clear();
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (!stopped && queued.size) {
        const batch = [...queued.values()];
        queued.clear();
        try {
          const { recorded, unavailable } = await poller.check(batch, isCurrent,
            (thread, requestId) => {
              // Reconnects rebuild hint objects even when the request is unchanged.
              const latest = pending.get(thread.id);
              return latest?.projectId === thread.projectId && latest.pendingRuntimeRequest.id === requestId;
            }, projectionRetry);
          if (recorded || unavailable)
            log(`Approval activity: ${recorded} recorded, ${unavailable} unavailable or unconfirmed.`);
        } catch (error) {
          log(`Approval activity check unavailable (${t3SocketFailureKind(error)}).`);
        }
      }
    } finally {
      running = false;
    }
  }

  function remove(id) {
    const thread = pending.get(id);
    clearTimeout(projectionRetries.get(thread)?.timer);
    projectionRetries.delete(thread);
    pending.delete(id);
    queued.delete(id);
  }

  function update(thread) {
    const hint = thread?.pendingRuntimeRequest;
    if (!thread?.id) return;
    if (thread.archivedAt || !hint?.id || !thread.projectId) return remove(thread.id);
    const previous = pending.get(thread.id);
    const delegatedHint = thread.lineage?.relationshipToParent === "subagent";
    if (previous?.projectId === thread.projectId && previous.pendingRuntimeRequest.id === hint.id &&
        previous.delegatedHint === delegatedHint) return;
    remove(thread.id);
    const target = { id: thread.id, projectId: thread.projectId, pendingRuntimeRequest: { id: hint.id }, delegatedHint };
    pending.set(thread.id, target);
    queued.set(thread.id, target);
  }

  async function connect() {
    const connection = controller = new AbortController();
    let sequence = null, safetyTimer, resync;
    const requestFreshSnapshot = reason => {
      resync = reason;
      reset();
      connection.abort();
    };
    try {
      await subscribe(items => {
        if (connection.signal.aborted) return;
        if (items.some(item => item?.kind === "snapshot-required")) return requestFreshSnapshot("gap");
        for (const item of items) {
          if (item?.kind === "snapshot" && !item.resolvedRepositoryIdentityRoots) {
            reset();
            sequence = item.snapshot.snapshotSequence;
            backoff = 1000;
            immediateGapRetry = true;
            for (const thread of item.snapshot.threads) update(thread);
            clearTimeout(safetyTimer);
            safetyTimer = setTimeout(() => requestFreshSnapshot("safety"), resyncIntervalMs);
          } else if (sequence !== null && Number.isSafeInteger(item?.sequence) && item.sequence >= sequence) {
            sequence = item.sequence;
            if (item.kind === "thread.updated") {
              if (item.location === "active") update(item.thread);
              if (item.location === "archive") remove(item.thread?.id);
            }
            if (item.kind === "thread.removed" && ["active", "archive"].includes(item.location)) remove(item.threadId);
            if (item.kind === "project.removed" || (item.kind === "project.updated" && item.project?.archivedAt)) {
              const projectId = item.projectId ?? item.project?.id;
              for (const [id, thread] of pending) if (thread.projectId === projectId) remove(id);
            }
          }
        }
        void drain();
      }, connection.signal);
    } catch (error) {
      if (!stopped && !resync)
        log(`Approval activity shell subscription unavailable (${t3SocketFailureKind(error)}).`);
    } finally {
      clearTimeout(safetyTimer);
      reset();
    }
    if (stopped) return;
    // Try one gap immediately. A connection that never supplies a snapshot
    // must back off even if every restart is explicitly requested by T3.
    const immediate = resync === "safety" || (resync === "gap" && immediateGapRetry);
    if (resync === "gap") immediateGapRetry = false;
    retryTimer = setTimeout(connect, immediate ? 0 : backoff);
    if (!immediate) backoff = Math.min(backoff * 2, 30_000);
  }

  void connect();
  return () => {
    stopped = true;
    reset();
    clearTimeout(retryTimer);
    controller?.abort();
    return poller.stop();
  };
}
