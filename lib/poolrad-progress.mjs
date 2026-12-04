import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const defaultRepo = path.join(os.homedir(), "workspace", "poolrad-decomp");

// Read the fetched main ref. The checkout may contain unpublished work.
export async function readPoolradPercent(repo = defaultRepo) {
  try {
    const { stdout } = await git("git", ["-C", repo, "show", "refs/remotes/origin/main:docs/re/progress.json"], {
      timeout: 1000,
      maxBuffer: 4096,
    });
    const { merged_c_callables: merged, locked_denominator: total } = JSON.parse(stdout);
    return total === 813 && Number.isInteger(merged) && merged >= 0 && merged <= total
      ? 100 * merged / total : null;
  } catch {
    return null;
  }
}
