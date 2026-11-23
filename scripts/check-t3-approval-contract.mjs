#!/usr/bin/env node
// Source-drift screen only. This never contacts a server or sends an approval.
import { execFileSync } from "node:child_process";

const source = process.argv[2];
const revision = process.argv[3];
if (!source || !/^[0-9a-f]{40}$/i.test(revision ?? "") || process.argv.length !== 4) {
  console.error("Usage: node scripts/check-t3-approval-contract.mjs T3_GIT_DIR EXACT_40_CHAR_COMMIT");
  process.exit(2);
}
const baseline = new Map([
  ["packages/contracts/src/auth.ts", "132cc7322337b3a8f03e3a9e2d0cdc324707ba2c"],
  ["packages/contracts/src/baseSchemas.ts", "7b000a4a22edc7930794d315b699c488cd7fed09"],
  ["packages/contracts/src/clientRpcPermissions.ts", "0b6164871a0ad22f652cb7524d031e913782e2ec"],
  ["packages/contracts/src/environment.ts", "b1b014cbc1312f56c5a2b4488cdbd9906bb14884"],
  ["packages/contracts/src/environmentHttp.ts", "8b8cc6b97e2c1bc9b113e9d7076a243a0c83b9d4"],
  ["packages/contracts/src/orchestrationV2.ts", "39543e9a5f261754dafd552148fe759ff9b8edbc"],
  ["packages/contracts/src/providerPolicy.ts", "1b94f43aabd5c621fa584f6ab76e13e65e3c4d29"],
  ["packages/contracts/src/rpc.ts", "d4206b74f2f5718d85e4a705b3a1a32c8c372eea"],
  ["packages/contracts/src/server.ts", "6ba3a09f8053bbc671431f6247857a9e9bfccfe4"],
  ["apps/server/src/auth/http.ts", "b8b49a1d1b34730e8749dfdb929168589a23abf0"],
  ["apps/server/src/auth/EnvironmentAuth.ts", "3d68f07b0b8f93e9a414ebd0fcf1469aadba54b4"],
  ["apps/server/src/auth/RpcAuthorization.ts", "a765c284763223ada439b59ab8bb8e8f156c8eb6"],
  ["apps/server/src/auth/SessionStore.ts", "5717479a47ba92b702dda00f05023c74fca13466"],
  ["apps/server/src/ws.ts", "bbe80f28e9681db09bbc06ecdc960ca8d7e9f375"],
  ["apps/server/src/orchestration-v2/Orchestrator.ts", "9ca65a32f3cf82af9966a56ab4b87077c57ceb06"],
  ["apps/server/src/orchestration-v2/ProjectionStore.ts", "5b8a636cc24f1e898d8c8fe6eae9cdd5b15cfc26"],
  ["apps/server/src/orchestration-v2/ProviderEventIngestor.ts", "45ed0d1c78180b54e83a8ee7b12c1ce95dca4803"],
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
