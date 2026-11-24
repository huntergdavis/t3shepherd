import { Worker } from "node:worker_threads";

export const TMP_SCAN_INTERVAL_MS = 5 * 60_000;
const watchdogMs = 2000;

export function createTmpConsumers({
  spawn = () => new Worker(new URL("./tmp-consumers-worker.mjs", import.meta.url)),
  now = Date.now, monotonic = () => performance.now(),
} = {}) {
  let worker, deadline, timer, sample, stopping = false;
  const unavailable = reason => ({ state: "unavailable", reason });
  const publish = value => { sample = { ...value, sampledAt: now(), sampledMono: monotonic() }; };

  function refresh() {
    if (deadline || stopping) return;
    try {
      if (!worker) {
        const current = worker = spawn();
        current.on("message", value => {
          if (current !== worker || !deadline) return;
          clearTimeout(deadline);
          deadline = undefined;
          publish(value);
        });
        current.on("error", () => {
          if (current === worker && deadline) {
            publish(unavailable("Temporary directory scan failed."));
            terminate(current);
          }
        });
        current.on("exit", () => {
          if (current !== worker) return;
          if (deadline) publish(unavailable("Temporary directory scan stopped."));
          clearTimeout(deadline);
          deadline = undefined;
          worker = undefined;
          stopping = false;
        });
        current.unref();
      }
      deadline = setTimeout(() => {
        publish(unavailable("Temporary directory scan timed out."));
        terminate(worker);
      }, watchdogMs);
      deadline.unref();
      worker.postMessage("sample");
    } catch {
      publish(unavailable("Temporary directory scan could not start."));
      if (worker) terminate(worker);
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(refresh, TMP_SCAN_INTERVAL_MS);
      timer.unref();
      refresh();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      if (worker && !stopping) terminate(worker);
    },
    snapshot() {
      if (!sample) return unavailable("Temporary directories have not been sampled yet.");
      const { sampledMono, ...value } = sample;
      return { ...value, source: "/tmp allocated blocks",
        ageMs: Math.max(0, now() - value.sampledAt, monotonic() - sampledMono),
        staleAfterMs: 2 * TMP_SCAN_INTERVAL_MS };
    },
  };

  function terminate(current) {
    clearTimeout(deadline);
    deadline = undefined;
    stopping = true;
    void current.terminate().catch(() => {});
  }
}
