import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const defaultRepo = path.join(os.homedir(), "workspace", "poolrad-decomp");

export function parseProgress(text) {
  const manifest = JSON.parse(text);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
      !Object.hasOwn(manifest, "merged_c_callables") || !Object.hasOwn(manifest, "locked_denominator")) return null;

  // JSON.parse collapses duplicate names, including names written with escapes.
  // Count member tokens in the validated JSON before trusting the parsed values.
  const members = [...text.matchAll(/"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?/g)].filter(match => match[1]);
  if (members.length !== 2) return null;

  const { merged_c_callables: merged, locked_denominator: total } = manifest;
  return total === 813 && Number.isInteger(merged) && merged >= 0 && merged <= total
    ? manifest : null;
}

// Read the fetched main ref. The checkout may contain unpublished work.
export async function readPoolradPercent(repo = defaultRepo) {
  try {
    const { stdout } = await git("git", ["-C", repo, "show", "refs/remotes/origin/main:docs/re/progress.json"], {
      timeout: 1000,
      maxBuffer: 4096,
    });
    const progress = parseProgress(stdout);
    return progress ? 100 * progress.merged_c_callables / progress.locked_denominator : null;
  } catch {
    return null;
  }
}
