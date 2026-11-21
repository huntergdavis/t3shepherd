import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("upgrade source check refuses missing provenance and flags changed contracts", t => {
  const root = mkdtempSync(join(process.cwd(), ".upgrade-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  git("init", "-q");
  git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  for (const path of ["packages/contracts/src/orchestrationV2.ts", "packages/contracts/src/rpc.ts",
    "packages/contracts/src/server.ts", "apps/server/src/auth/http.ts",
    "apps/server/src/auth/EnvironmentAuth.ts", "apps/server/src/auth/SessionStore.ts",
    "apps/server/src/ws.ts", "apps/server/src/orchestration-v2/Orchestrator.ts",
    "apps/server/src/orchestration-v2/ProjectionStore.ts",
    "apps/server/src/orchestration-v2/ProviderEventIngestor.ts"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "synthetic changed contract\n");
  }
  git("add", "."); git("commit", "-qm", "fixture");
  const sha = git("rev-parse", "HEAD");
  const run = (...args) => spawnSync(process.execPath, ["scripts/check-t3-approval-contract.mjs", ...args], { encoding: "utf8" });
  const changed = run(root, sha);
  assert.equal(changed.status, 1);
  assert.match(changed.stdout, /REVIEW packages\/contracts/);
  assert.match(changed.stdout, /runtime behavior.*NOT verified/);
  assert.equal(run(root, "0".repeat(40)).status, 2);
  assert.equal(run(root, "main").status, 2);
});
