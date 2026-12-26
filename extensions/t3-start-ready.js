// t3-start-ready (#599): readiness signal for scripts/pi-start-gate.sh, which
// loads it explicitly (`--extension`) for each gated RPC start; it is not
// installed among Pi's auto-discovered extensions. A no-op unless the gate set
// PI_START_GATE_READY_FILE. On the first session_start, which Pi emits after
// every extension has loaded and before it reads any RPC request, it creates
// that file; the gate then releases its start slot and stops
// watching the start deadline. The variable is removed from this process's
// environment at load, so tool and shell children never inherit it.
import { closeSync, openSync } from "node:fs";

export default function t3StartReady(pi) {
  const file = process.env.PI_START_GATE_READY_FILE;
  delete process.env.PI_START_GATE_READY_FILE;
  if (typeof file !== "string" || !file.startsWith("/")) return;
  let signalled = false;
  pi.on("session_start", () => {
    if (signalled) return;
    signalled = true;
    try {
      closeSync(openSync(file, "a", 0o600));
    } catch {
      // The gate then falls back to its deadline; nothing else depends on it.
    }
  });
}
