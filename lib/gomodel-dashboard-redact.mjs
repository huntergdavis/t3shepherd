// Redaction off the sidecar's event loop (#430, VP ruling on #440). Redacting
// a hostile 8 MiB answer (millions of tiny URLs or query values) costs
// seconds of work however linear the rules are; done inline it would block
// every other request, stream and heartbeat. A small answer is redacted
// inline; a larger one in a worker thread, so no synchronous slice of the
// sidecar's event loop holds a large redaction. Answers are never limited,
// truncated or refused for their shape: only where the work runs changes.
import { Worker } from "node:worker_threads";
import { redactAnswer } from "./gomodel-dashboard-projection.mjs";

// Inline below this many characters: at most a few tens of milliseconds for
// the most hostile shape, less than a worker round trip.
export const INLINE_CHARS = 64 * 1024;
const POOL = 2;
const workerFile = new URL("./gomodel-dashboard-redact-worker.mjs", import.meta.url);
const idle = [];
const queue = [];
let live = 0;

function spawn() {
  const worker = new Worker(workerFile);
  live++;
  worker.unref();
  worker.on("message", ({ out }) => {
    const task = worker.task;
    worker.task = undefined;
    worker.unref();
    task.resolve(out);
    release(worker);
  });
  const fail = () => {
    live--;
    const task = worker.task;
    worker.task = undefined;
    worker.dead = true;
    const index = idle.indexOf(worker);
    if (index >= 0) idle.splice(index, 1);
    task?.resolve(undefined);
    pump();
  };
  worker.on("error", fail);
  worker.on("exit", () => { if (!worker.dead) fail(); });
  return worker;
}

function release(worker) {
  if (worker.dead) return;
  idle.push(worker);
  pump();
}

function pump() {
  while (queue.length && (idle.length || live < POOL)) {
    const worker = idle.pop() ?? spawn();
    const task = queue.shift();
    worker.task = task;
    worker.ref();
    worker.postMessage({ kind: task.kind, text: task.text });
  }
}

// redactOffLoop resolves to redactAnswer(kind, text): the text to send, or
// undefined (also when a worker fails).
export function redactOffLoop(kind, text) {
  if (text.length < INLINE_CHARS) {
    try {
      return Promise.resolve(redactAnswer(kind, text));
    } catch {
      return Promise.resolve(undefined);
    }
  }
  return new Promise((resolve) => {
    queue.push({ kind, text, resolve });
    pump();
  });
}
