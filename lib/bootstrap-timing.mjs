// Aggregate-only monotonic-clock timings for authenticated GET /desk/api/bootstrap (#510).
// Records counts and percentiles only; never request identifiers, URLs, payloads, or tokens.
const WINDOW = 128;
const LOG_EVERY = 20;
const CHECKPOINT_DELAY_MS = 30 * 60 * 1000;
const FIELDS = [
  "descriptorBeforeMs",
  "readBoundSnapshotTotalMs",
  "firstShellChunkMs",
  "localProcessingMs",
  "serializedBytes",
  "responseFinishMs",
];

const percentile = (values, fraction) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
};
const fmt = (value) => (value === null ? "none" : Number.isInteger(value) ? String(value) : value.toFixed(1));

export function createBootstrapTiming({ log = console.error, windowSize = WINDOW, logEvery = LOG_EVERY, setTimeout: setTimeoutFn } = {}) {
  let count = 0;
  const samples = Object.fromEntries(FIELDS.map((name) => [name, []]));
  let checkpointScheduled = false;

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
    try {
      if (!timing || typeof timing !== "object") return;
      count += 1;
      for (const name of FIELDS) if (Object.hasOwn(timing, name)) push(name, timing[name]);
      if (shouldEmit(count)) {
        const current = snapshot();
        const parts = FIELDS.map((name) => {
          const field = current.fields[name];
          return `${name}{n=${field.samples} p50=${fmt(field.p50)} p95=${fmt(field.p95)} max=${fmt(field.max)}}`;
        });
        try {
          log(`[bootstrap-timing] count=${current.count} contentEncoding=${current.contentEncoding} ${parts.join(" ")}`);
        } catch {}
      }
    } catch {}
  }

  // Diagnostic checkpoint: first 30-minute window only. A missing line is unknown, not zero.
  function scheduleCheckpoint() {
    if (checkpointScheduled) return;
    checkpointScheduled = true;
    const timerFn = setTimeoutFn || globalThis.setTimeout;
    const timer = timerFn(() => {
      try {
        const bucket = count <= 0 ? "0" : count <= 2 ? "1-2" : "3+";
        try {
          log(`[bootstrap-timing-checkpoint] bucket=${bucket}`);
        } catch {}
      } catch {}
    }, CHECKPOINT_DELAY_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  return { record, snapshot, fields: [...FIELDS], scheduleCheckpoint };
}

export function recordBootstrapTiming(timing, sample) {
  try {
    timing?.record(sample);
  } catch {}
}

export function scheduleBootstrapTimingCheckpoint(timing) {
  try {
    timing?.scheduleCheckpoint();
  } catch {}
}
