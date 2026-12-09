#!/usr/bin/env node
// Entry point for t3shepherd-gomodel-dashboard.service (#403). Configuration
// comes only from the unit: RUNTIME_DIRECTORY, CREDENTIALS_DIRECTORY,
// GOMODEL_DASHBOARD_ARTIFACT and GOMODEL_DASHBOARD_ARTIFACT_SHA256.
import { startDashboardSidecar } from "../lib/gomodel-dashboard-sidecar.mjs";

try {
  const { server, ready } = await startDashboardSidecar(process.env);
  console.log(ready ? "GoModel dashboard sidecar ready." : "GoModel dashboard sidecar started in the down state.");
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch (error) {
  console.error("GoModel dashboard sidecar cannot start: " + (error?.message ?? "unknown error"));
  process.exit(1);
}
