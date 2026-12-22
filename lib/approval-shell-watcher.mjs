import { boundedRetryJitter } from "./retry-jitter.mjs";
import { t3SocketFailureKind } from "./t3-socket.mjs";

const resyncIntervalMs = 10 * 60_000;
const approvalScanMs = 30_000;
const approvalScanLimit = 16;
const decisionReadDelays = [2000, 10_000, 30_000, 60_000];
const projectionRetryDelays = [2000, 5000, 15000];

export function startApprovalShellWatcher({ subscribe, poller, environmentId, log = console.error,
  onStartup, onVerifiedSnapshot, onDisconnect, random = Math.random }) {
  const pending = new Map(), queued = new Map(), projectionRetries = new Map();
  const lanes = new Map(), probeQueue = new Map(), decisionTimers = new Set();
  let stopped = false, running = false, controller, retryTimer;
  let backoff = 1000, immediateGapRetry = true, lastScannedId = "";
  const notify = callback => {
    if (!callback) return;
    try { Promise.resolve(callback()).catch(() => log("Approval activity alert callback unavailable.")); }
    catch { log("Approval activity alert callback unavailable."); }
  };

  const isCurrent = thread => {
    if (!thread.probe) return pending.get(thread.id) === thread;
    const lane = lanes.get(thread.id);
    return lane?.scope === thread.scope && (!thread.approvalOnly || lane.approvalRequired);
  };
  const projectionRetry = {
    isRetry: thread => projectionRetries.has(thread),
    unavailable(thread, error) {
      const failure = t3SocketFailureKind(error);
      if (stopped || thread.probe || !isCurrent(thread) || failure === "auth" || failure === "environment") return;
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

  function queueProbe(scope, approvalOnly = false) {
    // A decision follow-up can still inspect after the old hint clears.
    if (probeQueue.get(scope.id)?.approvalOnly === false) return;
    probeQueue.set(scope.id, { ...scope, scope, probe: true, approvalOnly });
  }

  function queueApprovalScan() {
    const ids = [...lanes.keys()].filter(id => lanes.get(id).approvalRequired).sort();
    // Keep the cursor across snapshots so reconnects do not favor early lanes.
    const start = Math.max(0, ids.findIndex(id => id > lastScannedId));
    for (let index = 0; index < Math.min(ids.length, approvalScanLimit); index++) {
      lastScannedId = ids[(start + index) % ids.length];
      queueProbe(lanes.get(lastScannedId).scope, true);
    }
  }

  function afterDecision(target) {
    const lane = lanes.get(target.threadId);
    if (stopped || target.environmentId !== environmentId || lane?.scope.projectId !== target.projectId) return;
    const { scope } = lane;
    for (const wait of decisionReadDelays) {
      const timer = setTimeout(() => {
        decisionTimers.delete(timer);
        if (stopped || lanes.get(scope.id)?.scope !== scope) return;
        queueProbe(scope);
        void drain();
      }, wait);
      decisionTimers.add(timer);
    }
  }

  function reset() {
    for (const { timer } of projectionRetries.values()) clearTimeout(timer);
    projectionRetries.clear();
    pending.clear();
    queued.clear();
    lanes.clear();
    probeQueue.clear();
    for (const timer of decisionTimers) clearTimeout(timer);
    decisionTimers.clear();
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (!stopped && (queued.size || probeQueue.size)) {
        const batch = [...queued.values(), ...probeQueue.values()];
        queued.clear();
        probeQueue.clear();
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

  function clearHint(id) {
    const thread = pending.get(id);
    clearTimeout(projectionRetries.get(thread)?.timer);
    projectionRetries.delete(thread);
    pending.delete(id);
    queued.delete(id);
  }

  function remove(id) {
    clearHint(id);
    lanes.delete(id);
    probeQueue.delete(id);
  }

  function update(thread) {
    const hint = thread?.pendingRuntimeRequest;
    if (!thread?.id) return;
    if (thread.archivedAt || thread.deletedAt || !thread.projectId) return remove(thread.id);
    const delegatedHint = thread.lineage?.relationshipToParent === "subagent";
    let scope = lanes.get(thread.id)?.scope;
    if (!scope || scope.projectId !== thread.projectId || scope.delegatedHint !== delegatedHint) {
      remove(thread.id);
      scope = { id: thread.id, projectId: thread.projectId, delegatedHint };
    }
    lanes.set(thread.id, { scope, approvalRequired: thread.runtimeMode === "approval-required" });
    if (!hint?.id) return clearHint(thread.id);
    if (pending.get(thread.id)?.pendingRuntimeRequest.id === hint.id) return;
    clearHint(thread.id);
    const target = { ...scope, pendingRuntimeRequest: { id: hint.id } };
    pending.set(thread.id, target);
    queued.set(thread.id, target);
  }

  async function connect() {
    const connection = controller = new AbortController();
    let sequence = null, safetyTimer, approvalTimer, resync;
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
            notify(onVerifiedSnapshot);
            backoff = 1000;
            immediateGapRetry = true;
            for (const thread of item.snapshot.threads) update(thread);
            clearTimeout(safetyTimer);
            clearInterval(approvalTimer);
            approvalTimer = setInterval(() => {
              if (connection.signal.aborted) return;
              queueApprovalScan();
              void drain();
            }, approvalScanMs);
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
              for (const [id, { scope }] of lanes) if (scope.projectId === projectId) remove(id);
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
      clearInterval(approvalTimer);
      reset();
    }
    if (stopped) return;
    notify(onDisconnect);
    // Try one gap immediately. A connection that never supplies a snapshot
    // must back off even if every restart is explicitly requested by T3.
    const immediate = resync === "safety" || (resync === "gap" && immediateGapRetry);
    if (resync === "gap") immediateGapRetry = false;
    retryTimer = setTimeout(connect, immediate ? 0 : boundedRetryJitter(backoff, random));
    if (!immediate) backoff = Math.min(backoff * 2, 30_000);
  }

  notify(onStartup);
  void connect();
  return {
    afterDecision,
    stop() {
      stopped = true;
      reset();
      clearTimeout(retryTimer);
      controller?.abort();
      return poller.stop();
    },
  };
}
