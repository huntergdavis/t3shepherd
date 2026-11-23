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
  const individuallyCheckedSources = [
    "apps/server/src/auth/RpcAuthorization.ts",
    "packages/contracts/src/clientRpcPermissions.ts",
    "packages/contracts/src/auth.ts",
    "packages/contracts/src/baseSchemas.ts",
    "packages/contracts/src/environment.ts",
    "packages/contracts/src/environmentHttp.ts",
    "packages/contracts/src/providerPolicy.ts",
  ];
  for (const path of [...individuallyCheckedSources, "packages/contracts/src/orchestrationV2.ts", "packages/contracts/src/rpc.ts",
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
  const previousRows = new Set(changed.stdout.trim().split("\n"));
  for (const source of individuallyCheckedSources) {
    git("checkout", "-q", "--detach", sha);
    writeFileSync(join(root, source), "synthetic isolated approval contract change\n");
    git("add", source);
    git("commit", "-qm", "change only one approval contract source");
    const isolated = git("rev-parse", "HEAD");
    assert.equal(git("diff", "--name-only", sha, isolated), source);
    const isolatedResult = run(root, isolated);
    assert.equal(isolatedResult.status, 1);
    assert.deepEqual(isolatedResult.stdout.trim().split("\n").filter(line => !previousRows.has(line)),
      [`REVIEW ${source} ${git("rev-parse", `${isolated}:${source}`)}`]);

    git("checkout", "-q", "--detach", sha);
    git("rm", "--", source);
    git("commit", "-qm", "remove only one required approval contract source");
    const missing = run(root, git("rev-parse", "HEAD"));
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /required source files/);
  }

  assert.equal(run(root, "0".repeat(40)).status, 2);
  assert.equal(run(root, "main").status, 2);
});
