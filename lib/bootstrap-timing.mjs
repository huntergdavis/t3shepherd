// Aggregate-only monotonic-clock timings for authenticated GET /desk/api/bootstrap (#510).
// Records counts and percentiles only; never request identifiers, URLs, payloads, or tokens.
const WINDOW = 128;
const LOG_EVERY = 20;
const FIELDS = [
  "descriptorBeforeMs",
  "readBoundSnapshotTotalMs",
  "firstShellChunkMs",
  "localProcessingMs",
  "serializedBytes",
  "responseFinishMs",
];

// Diagnostic checkpoint: first 30-minute window only. A missing checkpoint line is unknown,
// not zero successful authenticated GETs. This is not performance evidence.
const CHECKPOINT_DELAY_MS = 30 * 60 * 1000;
const CHECKPOINT_PREFIX = "[bootstrap-timing-checkpoint]";

const percentile = (values, fraction) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
};
const fmt = (value) => (value === null ? "none" : Number.isInteger(value) ? String(value) : value.toFixed(1));

export function bootstrapTimingCheckpointBucket(count) {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count <= 2) return "1-2";
  return "3+";
}

export function createBootstrapTiming({ log = console.error, windowSize = WINDOW, logEvery = LOG_EVERY, setTimeout: setTimeoutFn, checkpointDelayMs = CHECKPOINT_DELAY_MS } = {}) {
  let count = 0;
  const samples = Object.fromEntries(FIELDS.map((name) => [name, []]));
  let checkpointScheduled = false;
  let checkpointEmitted = false;
  let checkpointTimer = null;

  function push(name, value) {
    if (!Number.isFinite(value) || value < 0) return;
    const bucket = samples[name];
    bucket.push(value);
    if (bucket.length > windowSize) bucket.shift();
  }

  function snapshot() {
    const stats = {};
    for (const name of FIELDS) {
      const bucket = samples[name];
      stats[name] = {
        samples: bucket.length,
        p50: percentile(bucket, 0.5),
        p95: percentile(bucket, 0.95),
        max: bucket.length ? Math.max(...bucket) : null,
      };
    }
    return { count, contentEncoding: "none", fields: stats };
  }

  function shouldEmit(n) {
    if (n === 3 || n === 4 || n === 5) return true;
    return n > 5 && logEvery > 0 && (n - 5) % logEvery === 0;
  }

  function record(timing) {
    if (!timing || typeof timing !== "object") return;
    count += 1;
    for (const name of FIELDS) if (Object.hasOwn(timing, name)) push(name, timing[name]);
    if (shouldEmit(count)) {
      const current = snapshot();
      const parts = FIELDS.map((name) => {
        const field = current.fields[name];
        return `${name}{n=${field.samples} p50=${fmt(field.p50)} p95=${fmt(field.p95)} max=${fmt(field.max)}}`;
      });
      log(`[bootstrap-timing] count=${current.count} contentEncoding=${current.contentEncoding} ${parts.join(" ")}`);
    }
  }

  function emitCheckpoint() {
    if (checkpointEmitted) return;
    checkpointEmitted = true;
    const currentCount = snapshot().count;
    log(`${CHECKPOINT_PREFIX} bucket=${bootstrapTimingCheckpointBucket(currentCount)}`);
  }

  function scheduleCheckpoint(options = {}) {
    if (checkpointScheduled || checkpointEmitted) return checkpointTimer;
    checkpointScheduled = true;
    const delay = (options && (options.delayMs ?? options.delay ?? options.ms ?? options.afterMs)) ?? checkpointDelayMs;
    const timerFn = (options && (options.setTimeout ?? options.setTimeoutFn)) ?? setTimeoutFn ?? globalThis.setTimeout;
    const timer = timerFn(() => emitCheckpoint(), delay);
    if (timer && typeof timer.unref === "function") timer.unref();
    checkpointTimer = timer;
    return timer;
  }

  const api = {
    record,
    snapshot,
    fields: [...FIELDS],
    checkpoint: emitCheckpoint,
    emitCheckpoint,
    scheduleCheckpoint,
    startCheckpoint: scheduleCheckpoint,
    startCheckpointTimer: scheduleCheckpoint,
  };
  return api;
}

export function scheduleBootstrapTimingCheckpoint(timing, options = {}) {
  if (!timing || typeof timing.scheduleCheckpoint !== "function") return null;
  return timing.scheduleCheckpoint(options);
}
export const startBootstrapTimingCheckpoint = scheduleBootstrapTimingCheckpoint;
export const scheduleCheckpoint = scheduleBootstrapTimingCheckpoint;

export { CHECKPOINT_DELAY_MS, CHECKPOINT_PREFIX };
export const BOOTSTRAP_TIMING_CHECKPOINT_DELAY_MS = CHECKPOINT_DELAY_MS;
export const BOOTSTRAP_TIMING_CHECKPOINT_PREFIX = CHECKPOINT_PREFIX;
export const THIRTY_MINUTES_MS = CHECKPOINT_DELAY_MS;
