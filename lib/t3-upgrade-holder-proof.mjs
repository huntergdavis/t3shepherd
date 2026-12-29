import { lstatSync, readFileSync } from "node:fs";

const defaultReadStat = pid => readFileSync("/proc/" + pid + "/stat", "utf8");
const defaultReadCgroup = pid => readFileSync("/proc/" + pid + "/cgroup", "utf8");
const defaultProcExists = pid => !!lstatSync("/proc/" + pid, { throwIfNoEntry: false });

function statFields(stat) {
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

// Classify a process whose fds cannot be read. Safe only when it is provably outside the T3 unit
// cgroup subtree and not descended from the former MainPID. Ambiguous/unreadable cgroup is unsafe.
export function classifyUnreadableHolder(pid, cg, {
  formerMainPid = 0,
  readStat = defaultReadStat,
  readCgroup = defaultReadCgroup,
  procExists = defaultProcExists,
} = {}) {
  const fields = statFields(readStat(pid));
  // VP ruling: every unreadable process (zombies included) must be outside the unit cgroup.
  let path;
  try { path = readCgroup(pid).trim().split("\n").find(line => line.startsWith("0::"))?.slice(3); }
  catch (error) {
    if (error.code === "ENOENT" && !procExists(pid)) throw error; // exited; no remaining fds
    return { safe: false, why: "cgroup unreadable" };
  }
  if (!path) return { safe: false, why: "cgroup unknown" };
  const inside = cg.find(unitCg => path === unitCg || path.startsWith(unitCg + "/"));
  if (inside) return { safe: false, why: "inside the T3 unit cgroup " + path };
  // Parent chain, best effort: never a descendant of the former T3 main process.
  for (let parent = Number(fields[1]), hops = 0; parent > 1 && hops < 64; hops++) {
    if (formerMainPid && parent === formerMainPid) return { safe: false, why: "descendant of the former T3 main process" };
    try { parent = Number(statFields(readStat(parent))[1]); } catch { break; }
  }
  return { safe: true, why: "outside the T3 cgroup (" + path + ")" };
}
