// Worker thread for lib/gomodel-dashboard-redact.mjs: redacts one answer at a
// time and posts the result back. It holds no credential and no socket.
import { parentPort } from "node:worker_threads";
import { redactAnswer } from "./gomodel-dashboard-projection.mjs";

parentPort.on("message", ({ kind, text }) => {
  let out;
  try {
    out = redactAnswer(kind, text);
  } catch {
    out = undefined;
  }
  parentPort.postMessage({ out });
});
