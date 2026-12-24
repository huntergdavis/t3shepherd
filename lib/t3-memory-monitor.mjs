import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { sendThreadMessage } from "./provider-alarm.mjs";

export const t3MemoryPolicy = Object.freeze({
  sampleEveryMs: 60_000,
  thresholdBytes: 7 * 1024 ** 3,
  consecutiveSamples: 3,
  retentionMs: 14 * 24 * 60 * 60 * 1000,
  maximumBytes: 8 * 1024 * 1024,
});

const unitPattern = /^[A-Za-z0-9_.@:-]{1,128}$/;
const threadPattern = /^[A-Za-z0-9:_-]{1,128}$/;

function systemMainPid(unit, run = execFile) {
  return new Promise(resolve => run("/usr/bin/systemctl",
    ["--user", "show", unit, "--property=MainPID", "--value"],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 4096, killSignal: "SIGKILL",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: process.env.HOME ?? "" } },
    (error, stdout) => {
      const pid = !error && /^\d+\s*$/.test(stdout ?? "") ? Number(stdout) : 0;
      resolve(Number.isSafeInteger(pid) && pid > 0 ? pid : null);
    }));
}

function statusRss(text) {
  const match = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(text);
  if (!match) return null;
  const kib = Number(match[1]);
  return Number.isSafeInteger(kib) ? kib * 1024 : null;
}

function processStartTicks(text) {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const fields = text.slice(close + 2).trim().split(/\s+/);
  const ticks = Number(fields[19]); // field 22; fields[0] is stat field 3.
  return Number.isFinite(ticks) && ticks >= 0 ? ticks : null;
}

function uptimeSeconds(procUptime, startTicks, clockTicks) {
  const host = Number(String(procUptime).trim().split(/\s+/)[0]);
  if (!Number.isFinite(host) || !Number.isFinite(startTicks) || !(clockTicks > 0)) return null;
  return Math.max(0, host - startTicks / clockTicks);
}

function childCount(text) {
  const value = String(text).trim();
  if (!value) return 0;
  const children = value.split(/\s+/);
  return children.every(pid => /^\d+$/.test(pid)) ? children.length : null;
}

function parseRows(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row && Number.isFinite(Date.parse(row.sampledAt))) rows.push(row);
    } catch { /* A partial or damaged row is ignored. */ }
  }
  return rows;
}

async function saveRows(path, rows, policy) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const kept = [...rows];
  let body = kept.map(row => JSON.stringify(row) + "\n").join("");
  while (kept.length > 1 && Buffer.byteLength(body) > policy.maximumBytes) {
    kept.shift();
    body = kept.map(row => JSON.stringify(row) + "\n").join("");
  }
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, body, { mode: 0o600 });
  await rename(temporary, path);
}

function reconstruct(rows, policy) {
  let pid = null, consecutive = 0, delivered = false, lastAt = null;
  for (const row of rows) {
    const at = Date.parse(row.sampledAt);
    const continuous = row.pid === pid && lastAt !== null && at > lastAt && at - lastAt <= policy.sampleEveryMs * 1.5;
    if (!continuous) { consecutive = 0; delivered = false; }
    if (row.rssBytes > policy.thresholdBytes) consecutive++;
    else { consecutive = 0; delivered = false; }
    if (row.alert === "delivered") delivered = true;
    pid = row.pid;
    lastAt = at;
  }
  return { pid, consecutive, delivered, lastAt };
}

function message(row, policy) {
  return "T3 memory emergency (#576): main process RSS is " + (row.rssBytes / 1024 ** 3).toFixed(2) +
    " GiB, strictly above 7 GiB for " + policy.consecutiveSamples +
    " consecutive one-minute samples. PID " + row.pid + ", uptime " + Math.floor(row.uptimeSeconds) +
    " s, direct children " + row.directChildren + ", sampled " + row.sampledAt +
    ". Alert only; no restart or heap change was attempted.";
}

export async function createT3MemoryMonitor({ env, now = Date.now, policy = t3MemoryPolicy,
  readMainPid, readText = path => readFile(path, "utf8"), send = sendThreadMessage, log = console.error } = {}) {
  const alarmState = env?.PROVIDER_PACING_ALARM_STATE;
  const historyPath = alarmState && isAbsolute(alarmState) ? join(dirname(alarmState), "t3-memory-history.ndjson") : null;
  const unit = env?.T3_MEMORY_MONITOR_UNIT || "t3shepard-t3.service";
  const thread = env?.PROVIDER_PACING_ALARM_THREAD, cli = env?.PROVIDER_PACING_T3_CLI, home = env?.PROVIDER_PACING_T3_HOME;
  const configured = Boolean(historyPath && unitPattern.test(unit) && threadPattern.test(thread ?? "") &&
    isAbsolute(cli ?? "") && (!home || isAbsolute(home)));
  let rows = [], state = reconstruct([], policy), running = false, lastBucket = null;
  if (configured) {
    try { rows = parseRows(await readFile(historyPath, "utf8")); } catch { rows = []; }
    const cutoff = now() - policy.retentionMs;
    rows = rows.filter(row => Date.parse(row.sampledAt) >= cutoff);
    state = reconstruct(rows, policy);
    if (rows.length) lastBucket = Math.floor(Date.parse(rows.at(-1).sampledAt) / policy.sampleEveryMs);
  }
  async function sample() {
    if (!configured || running) return false;
    const at = now(), bucket = Math.floor(at / policy.sampleEveryMs);
    if (bucket === lastBucket) return false;
    lastBucket = bucket;
    running = true;
    try {
      const pid = await (readMainPid ? readMainPid(unit) : systemMainPid(unit));
      if (!pid) throw new Error("main pid unavailable");
      const [status, stat, procUptime, children] = await Promise.all([
        readText(`/proc/${pid}/status`), readText(`/proc/${pid}/stat`),
        readText("/proc/uptime"), readText(`/proc/${pid}/task/${pid}/children`),
      ]);
      const rssBytes = statusRss(status), startTicks = processStartTicks(stat);
      const uptime = uptimeSeconds(procUptime, startTicks, Number(env?.T3_MEMORY_MONITOR_CLK_TCK || 100));
      const directChildren = childCount(children);
      if (![rssBytes, uptime, directChildren].every(Number.isFinite)) throw new Error("process sample unavailable");
      const sampledAt = new Date(at).toISOString();
      const continuous = pid === state.pid && state.lastAt !== null && at > state.lastAt &&
        at - state.lastAt <= policy.sampleEveryMs * 1.5;
      if (!continuous) state = { pid, consecutive: 0, delivered: false, lastAt: null };
      if (rssBytes > policy.thresholdBytes) state.consecutive++;
      else { state.consecutive = 0; state.delivered = false; }
      const row = { sampledAt, pid, rssBytes, uptimeSeconds: Math.floor(uptime), directChildren, alert: null };
      if (state.consecutive >= policy.consecutiveSamples && !state.delivered) {
        const delivered = await send({ cli, home, thread, message: message(row, policy) });
        row.alert = delivered ? "delivered" : "failed";
        if (delivered) state.delivered = true;
      }
      state.pid = pid;
      state.lastAt = at;
      const cutoff = at - policy.retentionMs;
      rows.push(row);
      rows = rows.filter(item => Date.parse(item.sampledAt) >= cutoff);
      await saveRows(historyPath, rows, policy);
      return true;
    } catch {
      state = { pid: null, consecutive: 0, delivered: false, lastAt: null };
      log("T3 memory monitor: sample unavailable.");
      return false;
    } finally {
      running = false;
    }
  }
  return { configured, historyPath, sample, idle: async () => { while (running) await new Promise(resolve => setImmediate(resolve)); } };
}
