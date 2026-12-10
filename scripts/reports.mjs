import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseProgress } from "../lib/poolrad-progress.mjs";

const exec = promisify(execFile);
const defaultRepo = path.join(os.homedir(), "workspace", "poolrad-decomp");
const labels = {
  OVL_001C: "ECL scripting · U1C",
  OVL_0086: "Spells and effects · U86",
  RES_0802: "Archive and selector · 0802",
};

export function poolradReport(progress, ledger, revision) {
  const { merged_c_callables: bounded, locked_denominator: total } = parseProgress(progress) ?? {};
  const [header, ...rows] = ledger.trimEnd().split(/\r?\n/);
  if (header !== "id,evidence_doc" || total === undefined) return null;
  const groups = new Map();
  const ids = new Set();
  for (const row of rows) {
    const match = /^((?:OVL|RES)_[0-9A-F]{4})_[0-9A-F]{4},docs\/re\/.+$/.exec(row);
    const id = row.split(",", 1)[0];
    if (!match || ids.has(id)) return null;
    ids.add(id);
    const unit = match[1];
    if (!groups.has(unit)) groups.set(unit, []);
    groups.get(unit).push(id);
  }
  if (ids.size > bounded) return null;
  const strictGroups = [...groups.keys()].sort().map(unit => ({
    label: labels[unit] ?? unit.replace("OVL_", "Overlay U").replace("RES_", "Resident "),
    ids: groups.get(unit).sort(),
  }));
  return {
    version: 1,
    revision,
    denominatorLabel: "Working census",
    total,
    panels: [
      { title: "Bounded C callables", count: bounded, groups: [], description: "Aggregate count from the merged progress manifest." },
      { title: "Strict full-C", count: ids.size, groups: strictGroups, description: "Credited functions grouped by original unit.", remainderLabel: "Remaining strict credits" },
    ],
  };
}

export async function readPoolradReport(repo = defaultRepo) {
  try {
    const git = async (...args) => (await exec("git", ["-C", repo, ...args], {
      timeout: 2000, maxBuffer: 65536,
    })).stdout;
    const revision = (await git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}")).trim();
    const [progress, ledger] = await Promise.all([
      git("show", revision + ":docs/re/progress.json"),
      git("show", revision + ":docs/re/strict_full_c_addresses.csv"),
    ]);
    return poolradReport(progress, ledger, revision);
  } catch {
    return null;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedDirectly()) {
  const report = await readPoolradReport(process.argv[2]);
  if (report) console.log(JSON.stringify(report));
  else {
    console.error("Poolrad report data unavailable.");
    process.exitCode = 1;
  }
}
