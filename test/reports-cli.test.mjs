import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

test("Reports CLI runs by real path and through the release symlink, and stays quiet on import", async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "reports-cli-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const repo = path.join(fixture, "poolrad");
  const docs = path.join(repo, "docs", "re");
  await mkdir(docs, { recursive: true });
  await writeFile(path.join(docs, "progress.json"), '{"merged_c_callables":2,"locked_denominator":813}');
  await writeFile(path.join(docs, "strict_full_c_addresses.csv"), "id,evidence_doc\nOVL_0086_1100,docs/re/fixture.md\n");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "docs");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Progress fixture");
  const revision = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", revision);

  const release = path.join(fixture, "current");
  await symlink(fileURLToPath(new URL("../", import.meta.url)), release, "dir");
  const realScript = fileURLToPath(new URL("../scripts/reports.mjs", import.meta.url));
  const linkedScript = path.join(release, "scripts/reports.mjs");
  const run = (...args) => spawnSync(process.execPath, args, { encoding: "utf8" });

  const direct = run(realScript, repo);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stderr, "");
  const report = JSON.parse(direct.stdout);
  assert.equal(report.revision, revision);
  assert.deepEqual(report.panels.map(panel => panel.count), [2, 1]);

  const linked = run(linkedScript, repo);
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal(linked.stderr, "");
  assert.equal(linked.stdout, direct.stdout);

  const importer = path.join(fixture, "importer.mjs");
  await writeFile(importer, `import ${JSON.stringify(pathToFileURL(linkedScript).href)};\n`);
  const imported = run(importer, repo);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stderr, "");
  assert.equal(imported.stdout, "");
});
