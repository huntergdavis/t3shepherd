// t3-start-ready (#599): readiness hook for scripts/pi-start-gate.sh, which
// passes it explicitly (`--extension`) to each gated T3 start; it is not
// installed among Pi's auto-discovered extensions. A no-op unless the gate set
// PI_START_GATE_READY_CLAIM. On the first session_start, which Pi emits after
// every extension has loaded and before it reads any RPC request, it claims
// readiness by creating that directory. The gate's watchdog claims the same
// directory when its deadline passes; mkdir is atomic, so exactly one of
// "ready" and "timeout" wins. The variable is removed from this process's
// environment at load, so tool and shell children never inherit it.
import { mkdirSync } from "node:fs";

export default function t3StartReady(pi) {
  const claim = process.env.PI_START_GATE_READY_CLAIM;
  delete process.env.PI_START_GATE_READY_CLAIM;
  if (typeof claim !== "string" || !claim.startsWith("/")) return;
  let claimed = false;
  pi.on("session_start", () => {
    if (claimed) return;
    claimed = true;
    try {
      mkdirSync(claim, { mode: 0o700 });
    } catch {
      // Already claimed by the watchdog's timeout, or unwritable: nothing to do.
    }
  });
}
