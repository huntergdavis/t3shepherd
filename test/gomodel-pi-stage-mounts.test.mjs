import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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
    artifacts: { t3, pi, gateway, node: await realpath(process.execPath) } };
  const node = plan.artifacts.node;
  assert.deepEqual(await piStageMounts({ plan, runPath }), [
    "--bind", work, work, "--ro-bind", stock, stock,
    ...(!node.startsWith("/usr/") ? ["--ro-bind", node, node] : []),
    "--ro-bind", configuration, configuration, "--ro-bind", baseline, baseline,
  ]);
  await symlink(credential, join(stock, "unexpected"));
  await assert.rejects(piStageMounts({ plan, runPath }), /pi_stage_mount_refused/);
  await rm(join(stock, "unexpected"));
  await writeFile(t3, "changed artifact");
  await assert.rejects(piStageMounts({ plan, runPath }), /pi_stage_mount_refused/);
});


test("Pi mount policy can bind a separately pinned Node with /usr/bin/node unavailable", async t => {
  const runPath = await mkdtemp(join(tmpdir(), "pi-node-mount-"));
  t.after(() => rm(runPath, { recursive: true, force: true }));
  const node = join(runPath, "fixture-node");
  await copyFile(await realpath(process.execPath), node, constants.COPYFILE_FICLONE);
  const work = join(runPath, "work");
  const cwd = join(work, "project");
  const stock = join(runPath, "stock");
  for (const path of [work, cwd, stock]) await mkdir(path, { mode: 0o700 });
  const module = new URL("../scripts/gomodel-pi-stage-mounts.mjs", import.meta.url);
  await promisify(execFile)(node, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const original = fs.realpath;
    fs.realpath = async function (path, ...args) {
      if (path === "/usr/bin/node") throw Object.assign(new Error("absent"), { code: "ENOENT" });
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    const { piStageMounts, piReleaseDigest } = await import(${JSON.stringify(module.href)});
    const root = process.argv[1], stock = root + "/stock";
    const plan = {
      configuration: root + "/configuration.json", baseline: root + "/baseline.json",
      lane: { cwd: root + "/work/project" }, stockSha256: await piReleaseDigest(stock),
      artifacts: { node: process.execPath, t3: stock + "/t3", pi: stock + "/pi", gateway: stock + "/gateway" },
    };
    await assert.rejects(fs.realpath("/usr/bin/node"), { code: "ENOENT" });
    const args = await piStageMounts({ plan, runPath: root });
    const at = args.indexOf(process.execPath);
    assert.ok(at > 0);
    assert.deepEqual(args.slice(at - 1, at + 2), ["--ro-bind", process.execPath, process.execPath]);
  `, runPath], { timeout: 8000 });
});
