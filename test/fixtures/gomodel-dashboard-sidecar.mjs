// Test-only sidecar entry (#403): the production entry
// (scripts/gomodel-dashboard-sidecar.mjs) always uses the fixed gateway port;
// fixtures pass their loopback port here as the only argument.
import { startDashboardSidecar } from "../../lib/gomodel-dashboard-sidecar.mjs";

const port = /^[1-9]\d{0,4}$/.test(process.argv[2] ?? "") ? Number(process.argv[2]) : NaN;
try {
  const { server, ready } = await startDashboardSidecar(process.env, { upstreamPort: port });
  console.log(ready ? "GoModel dashboard sidecar ready." : "GoModel dashboard sidecar started in the down state.");
  process.once("SIGTERM", () => server.close(() => process.exit(0)));
} catch (error) {
  console.error("GoModel dashboard sidecar cannot start: " + (error?.message ?? "unknown error"));
  process.exit(1);
}
