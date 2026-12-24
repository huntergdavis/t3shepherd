// Host adapters for the planned T3 restart (#594). Every read is read-only; the only write
// effects are `systemctl --user restart t3shepard-t3.service` and one `t3 thread send`.
import { execFile, spawn } from "node:child_process";
import { readFile, stat, mkdir, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sendThreadMessage } from "./provider-alarm.mjs";

export const t3Unit = "t3shepard-t3.service";
// The three helpers that must reconnect with a fresh snapshot, with the state file each one
// already keeps (lib/subscription-alerts.mjs) and the unit that hosts it.
export const helperSpecs = Object.freeze([
  { name: "Desk warm bootstrap", unit: "t3shepherd.service", file: join("warm-bootstrap", "subscription-alert.json") },
  { name: "approval watcher", unit: "t3shepherd-approval-watcher.service", file: join("approval-broker", "subscription-alert-approval-watcher.json") },
  { name: "completion wake", unit: "t3shepherd-completion-wake.service", file: join("completion-wake", "subscription-alert-completion-wake.json") },
]);
// "waiting" is a run parked on an approval or question card; a restart cuts it off like a running turn.
const activeStatuses = ["preparing", "starting", "running", "waiting"];
const threadPattern = /^[A-Za-z0-9:_-]{1,128}$/;

export function readRunningTurns(t3Home) {
  const db = new DatabaseSync(join(t3Home, "userdata", "statev2.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // state: "running" if any active run of the thread is not parked, otherwise "waiting".
    return db.prepare(`SELECT r.thread_id AS threadId, t.title AS title, t.project_id AS projectId,
        CASE WHEN MAX(r.status <> 'waiting') = 1 THEN 'running' ELSE 'waiting' END AS state
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE r.status IN (${activeStatuses.map(() => "?").join(",")}) AND r.completed_at IS NULL
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
      GROUP BY r.thread_id ORDER BY r.thread_id`).all(...activeStatuses).map(row => ({ ...row }));
  } finally { db.close(); }
}

// The Switch probe is a read-only executable (scripts/switch-attached-probe.sh by default):
// exit 0 = detached, 1 = attached. Anything else (including a timeout) is "unknown" with a short
// reason; the planned restart does not let an unknown state hold it back. Only the allowlisted
// probe settings are passed to it.
export const switchProbeKeys = Object.freeze(["T3_RESTART_SWITCH_IP", "T3_RESTART_SWITCH_RUN_PATTERN",
  "T3_RESTART_SWITCH_RUN_DIR_GLOB", "T3_RESTART_SWITCH_RUN_RECENT_MINUTES"]);
export function runSwitchCheck(path, run = execFile, settings = {}) {
  const env = { PATH: "/usr/bin:/bin" };
  for (const key of switchProbeKeys) if (typeof settings[key] === "string" && settings[key]) env[key] = settings[key];
  return new Promise(resolve => {
    run(path, [], { timeout: 30_000, killSignal: "SIGKILL", env }, (error, stdout, stderr) => {
      if (!error) return resolve({ state: "detached" });
      if (error.code === 1 && !error.killed) return resolve({ state: "attached" });
      const detail = String(stderr ?? "").split("\n")[0].replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 80);
      resolve({ state: "unknown", reason: error.killed ? "probe timed out after 30 s"
        : typeof error.code === "number" ? "probe exit " + error.code + (detail ? ": " + detail : "") : "probe could not be run" });
    });
  });
}

export async function readDescriptorVersion(url, fetcher = fetch) {
  const target = new URL(url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || target.protocol !== "http:")
    throw new Error("descriptor must be on loopback");
  const response = await fetcher(target, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error("descriptor unavailable");
  const { serverVersion } = await response.json();
  return typeof serverVersion === "string" ? serverVersion : "";
}

// `is-active` and `show` print the state and may exit non-zero for a stopped unit, so those
// keep their output; any other failure rejects.
export function systemctl(args, run = execFile, { keepOutput = false } = {}) {
  return new Promise((resolve, reject) => {
    run("systemctl", ["--user", ...args], { timeout: 180_000, killSignal: "SIGKILL", encoding: "utf8" },
      (error, stdout) => {
        const text = String(stdout ?? "").trim();
        if (!error || (keepOutput && text)) resolve(text); else reject(error);
      });
  });
}
export const restartT3 = (run) => systemctl(["restart", t3Unit], run);
export async function t3UnitFailed(run) {
  const state = await systemctl(["show", t3Unit, "-p", "ActiveState", "--value"], run, { keepOutput: true }).catch(() => "");
  return state === "failed";
}

// Reconnect proof, read-only: after a disconnect the helper writes its alert state, and every
// verified fresh snapshot writes it again with no outage open. So a state file written after the
// restart began, with no open outage, and an active unit, shows a fresh snapshot after the restart.
export async function readHelperStates(deskData, sinceMs, { run, statFile = stat, readText = readFile } = {}) {
  const states = [];
  for (const { name, unit, file } of helperSpecs) {
    const path = join(deskData, file);
    try {
      const active = await systemctl(["is-active", unit], run, { keepOutput: true }).catch(() => "inactive");
      if (active !== "active") { states.push({ name, ok: false, reason: unit + " is " + active }); continue; }
      const [info, text] = await Promise.all([statFile(path), readText(path, "utf8")]);
      const state = JSON.parse(text);
      if (state?.version !== 1 || !("disconnectedAt" in state)) states.push({ name, ok: false, reason: "state file not recognized" });
      else if (info.mtimeMs < sinceMs) states.push({ name, ok: false, reason: "no fresh snapshot since the restart" });
      else if (state.disconnectedAt !== null) states.push({ name, ok: false, reason: "still disconnected" });
      else states.push({ name, ok: true });
    } catch { states.push({ name, ok: false, reason: "state unreadable" }); }
  }
  return states;
}

// T3 RSS + swap in bytes, read only: the monitor's latest fresh sample for the current MainPID in
// desk/provider-alarm/t3-memory-history.ndjson (docs/t3-memory-monitor.md), else /proc/<pid>/status.
export async function readT3Memory(deskData, { run, readText = readFile, now = Date.now, maxAgeMs = 5 * 60_000 } = {}) {
  const pid = Number(await systemctl(["show", t3Unit, "-p", "MainPID", "--value"], run));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("T3 has no main process");
  try {
    const lines = (await readText(join(deskData, "provider-alarm", "t3-memory-history.ndjson"), "utf8")).slice(-512 * 1024).split("\n");
    for (let index = lines.length - 1; index >= 0; index--) {
      let sample; try { sample = JSON.parse(lines[index]); } catch { continue; }
      if (sample?.type !== "sample" || sample.pid !== pid) continue;
      const at = Date.parse(sample.at);
      if (Number.isFinite(at) && now() - at <= maxAgeMs && Number.isFinite(sample.rssBytes) && Number.isFinite(sample.swapBytes))
        return { bytes: sample.rssBytes + sample.swapBytes, source: "monitor sample" };
      break; // the newest sample for this process is stale: use /proc instead
    }
  } catch { /* no journal: fall through */ }
  const status = await readText("/proc/" + pid + "/status", "utf8");
  const kib = name => Number(new RegExp("^" + name + ":\\s+(\\d+) kB$", "m").exec(status)?.[1]);
  const rss = kib("VmRSS"), swap = kib("VmSwap");
  if (!Number.isFinite(rss) || !Number.isFinite(swap)) throw new Error("memory not readable");
  return { bytes: (rss + swap) * 1024, source: "/proc" };
}

// Read-only preflight for --check: each helper's state file must exist and parse. (The restart
// itself additionally needs the unit active and the file freshly written.)
export async function checkHelperStateFiles(deskData, { readText = readFile } = {}) {
  const states = [];
  for (const { name, file } of helperSpecs) {
    try {
      const state = JSON.parse(await readText(join(deskData, file), "utf8"));
      states.push(state?.version === 1 && "disconnectedAt" in state ? { name, ok: true } : { name, ok: false, reason: "state file not recognized" });
    } catch (error) { states.push({ name, ok: false, reason: error?.code === "ENOENT" ? "state file missing" : "state unreadable" }); }
  }
  return states;
}

// Resolve the VP thread at run time with the same team_directory tool agents use (stdio MCP).
export function resolveVpThread({ script, deskData, t3Url, node = process.execPath, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [script], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", DESK_DATA: deskData, ...(t3Url ? { T3_URL: t3Url } : {}) },
    });
    let output = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("team_directory timed out")); }, timeoutMs);
    child.stdout.on("data", chunk => { output += chunk; if (output.length > 256 * 1024) child.kill("SIGKILL"); });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(output.split("\n").find(line => line.trim()) ?? "");
        const rows = JSON.parse(reply.result.content[0].text).filter(row => String(row.role).toLowerCase() === "vp");
        if (rows.length !== 1 || !threadPattern.test(rows[0].thread)) throw new Error("VP thread is not unique");
        resolve(rows[0].thread);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "team_directory", arguments: { role: "VP" } } }) + "\n");
  });
}

export const sendToThread = ({ cli, home }, thread, message, run) => sendThreadMessage({ cli, home, thread, message, run, log: () => {} });

export async function saveRunRecord(dir, record) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "last-run.json");
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}
