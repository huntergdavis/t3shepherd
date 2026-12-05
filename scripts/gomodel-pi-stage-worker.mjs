import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { bindNativePi } from "./gomodel-pi-native-site.mjs";
import { startNativePiGateway } from "./gomodel-pi-native-gateway.mjs";
import { processIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";

const refuse = () => new Error("pi_worker_refused");
const lifetime = new AbortController();
let runtime, observing, closing;

function close() {
  lifetime.abort();
  return closing ??= Promise.resolve().then(() => runtime?.close());
}

async function dispatch(op, input) {
  if (op === "routed-progress") return runtime?.progress?.() ?? null;
  if (op === "close") return await close() === true;
  if (op === "observe" && observing) return observing();
  if (op !== "exercise" || runtime || lifetime.signal.aborted) throw refuse();
  const reportSubstage = phase => peer.call("substage", phase);
  await reportSubstage("worker-bind");
  const { plan, binding } = input;
  const bytes = Buffer.from(binding, "base64");
  if (createHash("sha256").update(bytes).digest("hex") !== plan.adapterSha256) throw refuse();
  const { default: bind } = await import("data:text/javascript;base64," + binding);
  runtime = await bind({
    plan, signal: lifetime.signal, bindNativePi, startNativePiGateway,
    async admit(body, observe, signal) {
      if (observing || signal.aborted) return false;
      observing = observe;
      try { return await peer.call("admit", new TextDecoder("utf-8", { fatal: true }).decode(body), 60_000, signal) === true; }
      finally { observing = undefined; }
    },
    closeAdmission: () => peer.call("seal", null),
    async openDirectAuth(phase) {
      const env = await peer.call("open-direct-auth", phase, 5000, lifetime.signal);
      if (typeof env?.NODE_OPTIONS !== "string" || typeof env.T3SHEPHERD_PI_DIRECT_AUTH !== "string") throw refuse();
      return { env: { NODE_OPTIONS: env.NODE_OPTIONS, T3SHEPHERD_PI_DIRECT_AUTH: env.T3SHEPHERD_PI_DIRECT_AUTH },
        async close() {
          if (await peer.call("close-direct-auth", phase) !== true) throw refuse();
        } };
    },
    reportSubstage,
    reportDirectMarker: (phase, observed) => peer.call("direct-marker", { phase, observed }),
    forward: (body, signal) => peer.stream("pi-chat-completions", { body },
      AbortSignal.any([signal, lifetime.signal]), { openTimeoutMs: 30_000, pullTimeoutMs: 20_000 }),
  });
  return runtime.exercise();
}

if (!process.connected || Object.keys(networkInterfaces()).join() !== "lo" ||
    JSON.parse(execFileSync("/usr/bin/ip", ["-j", "link", "show"], { timeout: 2000 })).map(row => row.ifname).join() !== "lo") throw refuse();
const peer = createQualificationPeer(process, dispatch, false);
process.once("disconnect", () => { void close().catch(() => { process.exitCode = 1; }); });
process.send({ type: "pi-worker-ready", proof: await processIdentity(process.pid) });
