import { t3SocketFailureKind } from "./t3-socket.mjs";

const resyncIntervalMs = 10 * 60_000;

export function startApprovalShellWatcher({ subscribe, poller, log = console.error }) {
  const pending = new Map(), queued = new Map();
  let stopped = false, running = false, controller, retryTimer;
  let backoff = 1000, immediateGapRetry = true;

  function reset() {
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
          const { recorded, unavailable } = await poller.check(batch,
            thread => pending.get(thread.id) === thread,
            (thread, requestId) => {
              // Reconnects rebuild hint objects even when the request is unchanged.
              const latest = pending.get(thread.id);
              return latest?.projectId === thread.projectId && latest.pendingRuntimeRequest.id === requestId;
            });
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
    pending.delete(id);
    queued.delete(id);
  }

  function update(thread) {
    const hint = thread?.pendingRuntimeRequest;
    if (!thread?.id) return;
    if (thread.archivedAt || !hint?.id || !thread.projectId) return remove(thread.id);
    const previous = pending.get(thread.id);
    if (previous?.projectId === thread.projectId && previous.pendingRuntimeRequest.id === hint.id) return;
    const target = { id: thread.id, projectId: thread.projectId, pendingRuntimeRequest: { id: hint.id } };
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
