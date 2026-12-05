import { piNativeSubstage } from "../lib/gomodel-pi-diagnostics.mjs";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPiStageRelay } from "../lib/gomodel-pi-stage-relay.mjs";
import { descendantProcesses, processIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { piWorkerBroadMounts } from "./gomodel-pi-stage-mounts.mjs";
import { openPiDirectAuth } from "./gomodel-pi-direct-auth.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { startQualification, stopQualification } from "./gomodel-qualification-runtime.mjs";

const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const refuse = () => new Error("pi_stage_runtime_refused");

// The outer launcher chooses the mount policy and opens the provider transport
// only after the approval has been spent. No endpoint or credential crosses IPC.
export function createPiRuntime(bytes, { mounts, openUpstream, directCredential }) {
  return async ({ plan, signal, admit, closeAdmission, reportSubstage = () => {}, reportDirectMarker = () => {} }) => {
    const args = await mounts(plan);
    signal.throwIfAborted();
    const child = startQualification(["--fork", "--mount-proc", "/bin/sh", "-c",
      '/usr/bin/ip link set lo up && exec "$@"', "pi-stage", "/usr/bin/bwrap", "--die-with-parent",
      ...piWorkerBroadMounts(checkout).flatMap(path => ["--ro-bind", path, path]),
      "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--proc", "/proc", "--dev", "/dev",
      ...args, "--chdir", plan.lane.cwd, plan.artifacts.node, join(checkout, "scripts/gomodel-pi-stage-worker.mjs"),
    ], { env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child.on("error", () => {});

    let peer, gate, closing, open = true, pending = false, exerciseStarted = false;
    let directAuth, directPhase, openingDirect;
    function seal() {
      open = false;
      closeAdmission();
    }
    function close() {
      seal();
      return closing ??= (async () => {
        let acknowledged = false;
        try {
          await openingDirect?.catch(() => {});
          await directAuth?.close();
          await gate?.close();
          acknowledged = peer && await peer.call("close", null, 16_000) === true;
        } finally {
          const forced = await stopQualification(child);
          if (forced || child.exitCode !== 0) acknowledged = false;
        }
        return acknowledged;
      })();
    }
    try {
      const ready = once(child, "message", { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
      const exited = once(child, "close").then(() => { throw refuse(); });
      void exited.catch(() => {});
      void ready.catch(() => {});
      const launcher = await processIdentity(child.pid);
      const [message] = await Promise.race([ready, exited]);
      if (message.type !== "pi-worker-ready") throw refuse();
      const { proof } = message;
      const { worker } = await descendantProcesses(launcher, proof, {}, { includeWorker: true });
      gate = createPiStageRelay({ plan, signal, open: await openUpstream(plan) });

      peer = createQualificationPeer(child, async (op, body) => {
        if (op === "substage" && exerciseStarted && piNativeSubstage(body)) {
          reportSubstage(body);
          return true;
        }
        if (op === "direct-marker" && exerciseStarted && (body?.phase === "bypass" || body?.phase === "restore")) {
          reportDirectMarker(body.phase, body.observed);
          return true;
        }
        if (op === "open-direct-auth") {
          if (closing || openingDirect || directAuth || open || !exerciseStarted ||
              !gate.evidence().completed || (directPhase === undefined ? body !== "bypass" :
                directPhase !== "bypass" || body !== "restore")) throw refuse();
          openingDirect = openPiDirectAuth(plan, directCredential, body);
          try {
            directAuth = await openingDirect;
            directPhase = body;
            return directAuth.env;
          } finally { openingDirect = undefined; }
        }
        if (op === "close-direct-auth") {
          if (body !== directPhase || !directAuth) throw refuse();
          await directAuth.close();
          directAuth = undefined;
          return true;
        }
        if (op === "seal") {
          seal();
          await gate.close();
          return true;
        }
        if (op !== "admit" || !open || pending || !exerciseStarted || typeof body !== "string" || Buffer.byteLength(body) > plan.budget.uploadBytes) throw refuse();
        pending = true;
        try {
          return await admit(Buffer.from(body), async () => {
            const observed = await peer.call("observe", null, 12_000, signal);
            const { t3, node, gateway, pi } = observed.processes;
            const mapped = await descendantProcesses(launcher, proof, { t3, node, gateway });
            return { ...observed, processes: { t3: mapped.t3.pid, node: mapped.node.pid, gateway: mapped.gateway.pid, pi } };
          }, signal, { workerPid: worker.pid, grant: (wire, permit) => gate.grant(wire.toString("utf8"), permit) });
        } finally { pending = false; }
      }, gate.forward, 20_000);

      return {
        async exercise() {
          if (exerciseStarted) throw refuse();
          exerciseStarted = true;
          const observed = await Promise.race([
            peer.call("exercise", { plan, binding: bytes.toString("base64") }, 900_000, signal), exited,
          ]);
          const evidence = gate.evidence();
          if (!evidence.completed || evidence.attempts !== 1 || observed?.wire?.upstreamAttempts !== evidence.attempts) throw refuse();
          return observed;
        },
        upstream: gate.upstream,
        async progress() {
          const relay = gate.progress();
          const site = await peer.call("routed-progress", null, 1000).catch(() => null);
          return { site, relay };
        },
        close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  };
}
