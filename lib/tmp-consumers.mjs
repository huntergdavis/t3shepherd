import { Worker } from "node:worker_threads";

export const TMP_SCAN_INTERVAL_MS = 5 * 60_000;
// Two separate bounds. The worker may be slow to START under host load (spawn, module load, scanner set-up) without that
// being the scan's fault, so startup has its own, longer bound, ending when the worker reports it is ready. The per-sample
// watchdog starts only when a sample is requested from a ready worker, so startup delay never consumes sampling time.
export const TMP_WORKER_STARTUP_MS = 15_000;
export const TMP_SAMPLE_WATCHDOG_MS = 2000;

export function createTmpConsumers({
  spawn = () => new Worker(new URL("./tmp-consumers-worker.mjs", import.meta.url)),
  now = Date.now, monotonic = () => performance.now(),
} = {}) {
  let worker, deadline, startup, timer, sample, stopping = false;
  const unavailable = reason => ({ state: "unavailable", reason });
  const publish = value => { sample = { ...value, sampledAt: now(), sampledMono: monotonic() }; };

  function requestSample(current) {
    deadline = setTimeout(() => {
      publish(unavailable("Temporary directory scan timed out."));
      terminate(current);
    }, TMP_SAMPLE_WATCHDOG_MS);
    deadline.unref();
    current.postMessage("sample");
  }

  function refresh() {
    if (deadline || startup || stopping) return; // a sample is in flight, or the worker is still starting
    try {
      if (worker) return requestSample(worker);
      const current = worker = spawn();
      current.on("message", value => {
        if (current !== worker) return;
        if (value?.ready === true) { // the worker is up: only now does sampling start, with its own watchdog
          if (!startup) return;
          clearTimeout(startup);
          startup = undefined;
          requestSample(current);
          return;
        }
        if (!deadline) return;
        clearTimeout(deadline);
        deadline = undefined;
        publish(value);
      });
      current.on("error", () => {
        if (current === worker && (deadline || startup)) {
          publish(unavailable(startup ? "Temporary directory scanner failed to start." : "Temporary directory scan failed."));
          terminate(current);
        }
      });
      current.on("exit", () => {
        if (current !== worker) return;
        if (startup) publish(unavailable("Temporary directory scanner exited before it was ready."));
        else if (deadline) publish(unavailable("Temporary directory scan stopped."));
        clearTimeout(deadline);
        clearTimeout(startup);
        deadline = startup = undefined;
        worker = undefined;
        stopping = false;
      });
      current.unref();
      startup = setTimeout(() => {
        publish(unavailable("Temporary directory scanner did not start in time."));
        terminate(current);
      }, TMP_WORKER_STARTUP_MS);
      startup.unref();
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
    clearTimeout(startup);
    deadline = startup = undefined;
    stopping = true;
    void current.terminate().catch(() => {});
  }
}
