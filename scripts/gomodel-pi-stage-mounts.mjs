import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";

const refuse = () => new Error("pi_stage_mount_refused");
const inside = (root, path) => typeof path === "string" && path.startsWith(root + "/");

export const piWorkerBroadMounts = checkout => ["/usr", checkout];

export async function validatePiCustody(root, checkout) {
  const custody = await realpath(root);
  if (root !== custody || custody === "/") throw refuse();
  for (const source of piWorkerBroadMounts(checkout)) {
    const mounted = await realpath(source);
    if (custody === mounted || inside(mounted, custody) || inside(custody, mounted)) throw refuse();
  }
}


// Pin the stock release together with its entry-point dependencies.
export async function piReleaseDigest(root) {
  const hash = createHash("sha256");
  const paths = (await readdir(root, { recursive: true })).sort();
  for (const relative of paths) {
    const path = join(root, relative);
    const info = await lstat(path);
    if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, "directory", info.mode & 0o777]) + "\n");
    } else if (info.isFile()) {
      hash.update(JSON.stringify([relative, "file", info.mode & 0o777, await stageFileDigest(path)]) + "\n");
    } else throw refuse();
  }
  return hash.digest("hex");
}

export async function piStageMounts({ plan, runPath }) {
  const work = join(runPath, "work");
  const release = join(runPath, "stock");
  const settings = [plan.configuration, plan.baseline];
  if (plan.lane.cwd !== join(work, "project") ||
      plan.artifacts.node !== await realpath(process.execPath) ||
      !["t3", "pi", "gateway"].every(role => inside(release, plan.artifacts[role])) ||
      plan.configuration !== join(runPath, "configuration.json") ||
      plan.baseline !== join(runPath, "baseline.json") ||
      !/^[a-f0-9]{64}$/.test(plan.stockSha256 ?? "")) throw refuse();
  for (const path of [work, release, plan.lane.cwd]) {
    const info = await lstat(path);
    if (path !== await realpath(path) || !info.isDirectory() || info.uid !== process.getuid() ||
        (info.mode & 0o777) !== 0o700) throw refuse();
  }
  // Start with an empty work tree apart from the designated project directory.
  if ((await readdir(work)).join() !== "project" || (await readdir(plan.lane.cwd)).length ||
      await piReleaseDigest(release) !== plan.stockSha256) throw refuse();
  const node = plan.artifacts.node;
  return ["--bind", work, work, "--ro-bind", release, release,
    ...(!inside("/usr", node) && !inside(release, node) ? ["--ro-bind", node, node] : []),
    ...settings.flatMap(path => ["--ro-bind", path, path])];
}
