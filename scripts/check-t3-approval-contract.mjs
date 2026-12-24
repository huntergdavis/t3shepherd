#!/usr/bin/env node
// Source-drift screen only. This never contacts a server or sends an approval.
import { execFileSync } from "node:child_process";

const source = process.argv[2];
const revision = process.argv[3];
if (!source || !/^[0-9a-f]{40}$/i.test(revision ?? "") || process.argv.length !== 4) {
  console.error("Usage: node scripts/check-t3-approval-contract.mjs T3_GIT_DIR EXACT_40_CHAR_COMMIT");
  process.exit(2);
}
// Blob IDs at stable T3 v0.1.17 (7d83e0cad934e53da313b1e4e410695d9706669d), moved from nightly
// v0.1.14-nightly.20261203.5664 (4b8199987cb63f82912b8f3dbe9de6a96cdb057b) after a diff review of
// the approval path: the runtime-request.respond command and decision set are unchanged, new fields
// are optional, and the new project-approval gate only adds a refusal. Source comparison only.
const baseline = new Map([
  ["packages/contracts/src/auth.ts", "b4969a84fbd1420b4fbd5c794e33a7cae18bdcf7"],
  ["packages/contracts/src/baseSchemas.ts", "bab1ac3167755bb8e59840b245a497dd16f871d6"],
  ["packages/contracts/src/clientRpcPermissions.ts", "a7758eed8e944b7dd2bca7418dfca4c0cc9ecb5f"],
  ["packages/contracts/src/environment.ts", "98b67cb02e329246158085e4d039eaf198d89e13"],
  ["packages/contracts/src/environmentHttp.ts", "7f41dae07d9a3e667b47c6931ed7605c66d2b946"],
  ["packages/contracts/src/orchestrationV2.ts", "0d16791fed8dd53e487937c195cd4b833c91d4e5"],
  ["packages/contracts/src/providerPolicy.ts", "d11ceae9179bb2e971717ccafbf03b0249ff1362"],
  ["packages/contracts/src/rpc.ts", "45377a7b9d3549d98cbba5aa5410317aadd0e3af"],
  ["packages/contracts/src/server.ts", "646598659ef76fedd67550f32a84ba23e8b51e85"],
  ["apps/server/src/auth/http.ts", "f3292c2c55fbb22a4e667ce02e3e292131144c28"],
  ["apps/server/src/auth/EnvironmentAuth.ts", "888a9a6b9350573e9526e25d1eda0baa0877ce56"],
  ["apps/server/src/auth/RpcAuthorization.ts", "4de70acfe96057d40f18502f84fa90e179976c1e"],
  ["apps/server/src/auth/SessionStore.ts", "3967af97741378a069b4c0b0b07668c2964bdc35"],
  ["apps/server/src/ws.ts", "065ca742f343cef8d0a0b9404545b4884742cfde"],
  ["apps/server/src/orchestration-v2/Orchestrator.ts", "acee4c85bc09a7ef0d0d1616f40583520f90d2e8"],
  ["apps/server/src/orchestration-v2/ProjectionStore.ts", "a4f7b1778691bb390e4f48e5fcc2bbbfac1fdcb0"],
  ["apps/server/src/orchestration-v2/ProviderEventIngestor.ts", "a6715f834ecaa082928c2eb80fea95ed437827e0"],
]);
try {
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (git("rev-parse", "--verify", revision + "^{commit}") !== revision.toLowerCase()) throw Error("commit identity mismatch");
  let changed = false;
  for (const [path, expected] of baseline) {
    const actual = git("rev-parse", "--verify", `${revision}:${path}`);
    const same = actual === expected;
    console.log(`${same ? "UNCHANGED" : "REVIEW"} ${path} ${actual}`);
    changed ||= !same;
  }
  console.log("Source comparison only: binary provenance, runtime behavior, approval transport and delivery are NOT verified.");
  if (changed) { console.error("Approval contract source changed; independent review required before upgrade acceptance."); process.exitCode = 1; }
} catch {
  console.error("Unable to verify exact candidate commit and required source files; compatibility is unknown.");
  process.exitCode = 2;
}
