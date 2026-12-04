import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { piReleaseDigest, piStageMounts } from "../scripts/gomodel-pi-stage-mounts.mjs";

test("Pi worker mounts only the empty work tree, pinned release and two input files", async t => {
  const runPath = await mkdtemp(join(tmpdir(), "pi-mounts-"));
  t.after(() => rm(runPath, { recursive: true, force: true }));
  const work = join(runPath, "work");
  const cwd = join(work, "project");
  const stock = join(runPath, "stock");
  for (const path of [work, cwd, stock]) await mkdir(path, { mode: 0o700 });
  const [t3, pi, gateway] = ["t3", "pi", "gateway"].map(role => join(stock, role));
  for (const path of [t3, pi, gateway]) await writeFile(path, "artifact", { mode: 0o700 });
  const configuration = join(runPath, "configuration.json");
  const baseline = join(runPath, "baseline.json");
  const credential = join(runPath, "credential-test");
  for (const path of [configuration, baseline, credential]) await writeFile(path, "input", { mode: 0o600 });
  const plan = { configuration, baseline, lane: { cwd }, stockSha256: await piReleaseDigest(stock),
    artifacts: { t3, pi, gateway, node: await realpath("/usr/bin/node") } };
  assert.deepEqual(await piStageMounts({ plan, runPath }), [
    "--bind", work, work, "--ro-bind", stock, stock,
    "--ro-bind", configuration, configuration, "--ro-bind", baseline, baseline,
  ]);
  await symlink(credential, join(stock, "unexpected"));
  await assert.rejects(piStageMounts({ plan, runPath }), /pi_stage_mount_refused/);
  await rm(join(stock, "unexpected"));
  await writeFile(t3, "changed artifact");
  await assert.rejects(piStageMounts({ plan, runPath }), /pi_stage_mount_refused/);
});
