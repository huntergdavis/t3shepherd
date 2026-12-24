import { execFile } from "node:child_process";
import { appendFile, link, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { sendThreadMessage } from "./provider-alarm.mjs";

export const t3MemoryPolicy = Object.freeze({
  sampleEveryMs: 60_000,
  alertBytes: 7 * 1024 ** 3,
  rearmBytes: 6 * 1024 ** 3,
  consecutiveSamples: 3,
  retentionMs: 14 * 24 * 60 * 60 * 1000,
  maximumBytes: 8 * 1024 * 1024,
  compactionEveryMs: 24 * 60 * 60 * 1000,
});

const unitPattern = /^[A-Za-z0-9_.@:-]{1,128}$/;
const threadPattern = /^[A-Za-z0-9:_-]{1,128}$/;

function systemctlEnvironment(parent) {
  const env = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
  if (typeof parent.HOME === "string" && isAbsolute(parent.HOME)) env.HOME = parent.HOME;
  if (typeof parent.XDG_RUNTIME_DIR === "string" && isAbsolute(parent.XDG_RUNTIME_DIR))
    env.XDG_RUNTIME_DIR = parent.XDG_RUNTIME_DIR;
  if (typeof parent.DBUS_SESSION_BUS_ADDRESS === "string" && parent.DBUS_SESSION_BUS_ADDRESS.length <= 4096 &&
      /^(unix:(path|abstract)=|systemd:)/.test(parent.DBUS_SESSION_BUS_ADDRESS))
    env.DBUS_SESSION_BUS_ADDRESS = parent.DBUS_SESSION_BUS_ADDRESS;
  return env;
}

export function systemMainPid(unit, { run = execFile, parentEnv = process.env } = {}) {
  return new Promise(resolve => run("/usr/bin/systemctl",
    ["--user", "show", unit, "--property=MainPID", "--value"],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 4096, killSignal: "SIGKILL",
      env: systemctlEnvironment(parentEnv) },
    (error, stdout) => {
      const pid = !error && /^\d+\s*$/.test(stdout ?? "") ? Number(stdout) : 0;
      resolve(Number.isSafeInteger(pid) && pid > 0 ? pid : null);
    }));
}

function statusMemory(text) {
  const rss = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(text);
  const swap = /^VmSwap:\s+(\d+)\s+kB\s*$/m.exec(text);
  if (!rss || !swap) return null;
  const rssKib = Number(rss[1]), swapKib = Number(swap[1]);
  if (![rssKib, swapKib].every(Number.isSafeInteger)) return null;
  return { rssBytes: rssKib * 1024, swapBytes: swapKib * 1024 };
}

function processStartTicks(text) {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const fields = text.slice(close + 2).trim().split(/\s+/);
  const ticks = Number(fields[19]);
  return Number.isFinite(ticks) && ticks >= 0 ? ticks : null;
}

function uptimeSeconds(procUptime, startTicks, clockTicks) {
  const host = Number(String(procUptime).trim().split(/\s+/)[0]);
  if (!Number.isFinite(host) || !Number.isFinite(startTicks) || !(clockTicks > 0)) return null;
  return Math.max(0, host - startTicks / clockTicks);
}

function childPids(text) {
  const value = String(text).trim();
  if (!value) return [];
  const children = value.split(/\s+/);
  return children.every(pid => /^\d+$/.test(pid)) ? children : null;
}

async function directChildCount(pid, readDirectory, readText) {
  const tasks = (await readDirectory(`/proc/${pid}/task`)).filter(name => /^\d+$/.test(name));
  if (!tasks.length) return null;
  const children = new Set();
  for (const task of tasks) {
    const pids = childPids(await readText(`/proc/${pid}/task/${task}/children`));
    if (!pids) return null;
    for (const child of pids) children.add(child);
  }
  return children.size;
}

function parseJournal(text) {
  const source = String(text), parts = source.split("\n"), lines = [];
  const finalIsTerminated = source.endsWith("\n");
  for (let index = 0; index < parts.length; index++) {
    const raw = parts[index];
    if (!raw) continue;
    const incompleteTail = index === parts.length - 1 && !finalIsTerminated;
    try {
      const line = JSON.parse(raw);
      if (!line || (line.type !== "sample" && line.type !== "delivery") ||
          !Number.isFinite(Date.parse(line.at))) {
        if (incompleteTail) continue;
        return { lines: [], corrupt: true };
      }
      lines.push(line);
    } catch {
      if (!incompleteTail) return { lines: [], corrupt: true };
    }
  }
  return { lines, corrupt: false };
}

function replay(lines, policy) {
  const state = { pid: null, consecutive: 0, delivered: false, lastAt: null };
  let latchedPid = null;
  for (const line of lines) {
    if (line.type === "delivery") {
      if (line.delivered && line.latched && Number.isSafeInteger(line.pid)) {
        latchedPid = line.pid;
        if (state.pid === line.pid) state.delivered = true;
      }
      continue;
    }
    const at = Date.parse(line.at), sameProcess = line.pid === state.pid;
    const continuous = sameProcess && state.lastAt !== null && at > state.lastAt &&
      at - state.lastAt <= policy.sampleEveryMs * 1.5;
    if (!sameProcess) {
      state.pid = line.pid;
      state.consecutive = 0;
      state.delivered = latchedPid === line.pid;
      if (!state.delivered) latchedPid = null;
    } else if (!continuous) state.consecutive = 0;
    const combined = line.rssBytes + line.swapBytes;
    if (combined > policy.alertBytes) state.consecutive++;
    else state.consecutive = 0;
    if (combined < policy.rearmBytes) {
      state.delivered = false;
      latchedPid = null;
    }
    state.lastAt = at;
  }
  return state;
}

function compactLines(lines, now, policy) {
  const cutoff = now - policy.retentionMs;
  const kept = lines.filter(line => Date.parse(line.at) >= cutoff);
  let body = kept.map(line => JSON.stringify(line) + "\n").join("");
  while (kept.length > 1 && Buffer.byteLength(body) > policy.maximumBytes) {
    kept.shift();
    body = kept.map(line => JSON.stringify(line) + "\n").join("");
  }
  return { lines: kept, body };
}

function message(row, policy) {
  const combined = row.rssBytes + row.swapBytes;
  return "T3 memory emergency (#576): main process RSS + swap is " + (combined / 1024 ** 3).toFixed(2) +
    " GiB (RSS " + (row.rssBytes / 1024 ** 3).toFixed(2) + " GiB, swap " +
    (row.swapBytes / 1024 ** 3).toFixed(2) + " GiB), strictly above 7 GiB for " +
    policy.consecutiveSamples + " consecutive one-minute samples. PID " + row.pid + ", uptime " +
    row.uptimeSeconds + " s, direct children " + row.directChildren + ", sampled " + row.at +
    ". Alert only; no restart or heap change was attempted.";
}

export async function createT3MemoryMonitor({ env, now = Date.now, policy = t3MemoryPolicy,
  readMainPid, readText = path => readFile(path, "utf8"), readDirectory = path => readdir(path),
  send = sendThreadMessage, log = console.error, storage = {} } = {}) {
  const fs = { appendFile, link, mkdir, readFile, rename, unlink, writeFile, ...storage };
  const alarmState = env?.PROVIDER_PACING_ALARM_STATE;
  const historyPath = alarmState && isAbsolute(alarmState) ? join(dirname(alarmState), "t3-memory-history.ndjson") : null;
  const quarantinePath = historyPath ? historyPath + ".quarantine" : null;
  const unit = env?.T3_MEMORY_MONITOR_UNIT || "t3shepard-t3.service";
  const thread = env?.PROVIDER_PACING_ALARM_THREAD, cli = env?.PROVIDER_PACING_T3_CLI, home = env?.PROVIDER_PACING_T3_HOME;
  const configured = Boolean(historyPath && unitPattern.test(unit) && threadPattern.test(thread ?? "") &&
    isAbsolute(cli ?? "") && (!home || isAbsolute(home)));
  let enabled = configured;
  let lines = [], state = replay([], policy), running = false, delivery = null, lastBucket = null;
  let io = Promise.resolve(), lastCompactionAt = null, alertSerial = 0, rearmGeneration = 0;
  const serialize = operation => {
    io = io.catch(() => {}).then(operation);
    return io;
  };
  const append = line => serialize(() => fs.appendFile(historyPath, JSON.stringify(line) + "\n", { mode: 0o600 }));
  const compact = at => serialize(async () => {
    const result = compactLines(lines, at, policy);
    const temporary = historyPath + ".tmp-" + process.pid;
    await fs.writeFile(temporary, result.body, { mode: 0o600 });
    await fs.rename(temporary, historyPath);
    lines = result.lines;
    lastCompactionAt = at;
  });
  if (configured) {
    let quarantined = false;
    try {
      await fs.mkdir(dirname(historyPath), { recursive: true, mode: 0o700 });
      try {
        const parsed = parseJournal(await fs.readFile(historyPath, "utf8"));
        if (parsed.corrupt) {
          await fs.link(historyPath, quarantinePath);
          await fs.unlink(historyPath);
          quarantined = true;
          lines = [];
        } else lines = parsed.lines;
      } catch (error) {
        if (error?.code === "ENOENT") lines = [];
        else {
          await fs.link(historyPath, quarantinePath);
          await fs.unlink(historyPath);
          quarantined = true;
          lines = [];
        }
      }
      await compact(now());
      state = replay(lines, policy);
      if (lines.length) {
        const samples = lines.filter(line => line.type === "sample");
        if (samples.length) lastBucket = Math.floor(Date.parse(samples.at(-1).at) / policy.sampleEveryMs);
        alertSerial = lines.reduce((maximum, line) => Math.max(maximum,
          Number(/^a(\d+)$/.exec(line.alertId ?? "")?.[1] ?? 0)), 0);
      }
      if (quarantined) log("T3 memory monitor: private state quarantined; monitoring restarted.");
    } catch {
      enabled = false;
      lines = [];
      state = replay([], policy);
      log("T3 memory monitor: private state unavailable; monitoring disabled.");
    }
  }
  function beginDelivery(row) {
    if (delivery || state.delivered) return;
    const generation = rearmGeneration;
    delivery = (async () => {
      const delivered = await send({ cli, home, thread, message: message(row, policy) });
      const latched = Boolean(delivered && state.pid === row.pid && rearmGeneration === generation);
      const result = { type: "delivery", at: new Date(now()).toISOString(), alertId: row.alertId,
        pid: row.pid, delivered: Boolean(delivered), latched };
      try {
        await append(result);
        lines.push(result);
      } catch {
        if (delivered && state.pid === row.pid && rearmGeneration === generation) state.delivered = true;
        log("T3 memory monitor: delivery succeeded but result persistence failed.");
        return;
      }
      if (latched && state.pid === row.pid && rearmGeneration === generation) state.delivered = true;
    })().catch(() => {}).finally(() => { delivery = null; });
  }
  async function sample() {
    if (!enabled || running) return false;
    const at = now(), bucket = Math.floor(at / policy.sampleEveryMs);
    if (bucket === lastBucket) return false;
    lastBucket = bucket;
    running = true;
    try {
      const pid = await (readMainPid ? readMainPid(unit) : systemMainPid(unit));
      if (!pid) throw new Error("main pid unavailable");
      const [status, stat, procUptime, directChildren] = await Promise.all([
        readText(`/proc/${pid}/status`), readText(`/proc/${pid}/stat`), readText("/proc/uptime"),
        directChildCount(pid, readDirectory, readText),
      ]);
      const memory = statusMemory(status), startTicks = processStartTicks(stat);
      const uptime = uptimeSeconds(procUptime, startTicks, Number(env?.T3_MEMORY_MONITOR_CLK_TCK || 100));
      if (!memory || ![uptime, directChildren].every(Number.isFinite)) throw new Error("process sample unavailable");
      const sameProcess = pid === state.pid;
      const continuous = sameProcess && state.lastAt !== null && at > state.lastAt &&
        at - state.lastAt <= policy.sampleEveryMs * 1.5;
      if (!sameProcess) {
        if (state.pid !== null) rearmGeneration++;
        state = { pid, consecutive: 0, delivered: false, lastAt: null };
      } else if (!continuous) state.consecutive = 0;
      const combined = memory.rssBytes + memory.swapBytes;
      if (combined > policy.alertBytes) state.consecutive++;
      else state.consecutive = 0;
      if (combined < policy.rearmBytes) { state.delivered = false; rearmGeneration++; }
      const shouldAlert = state.consecutive >= policy.consecutiveSamples && !state.delivered && !delivery;
      const row = { type: "sample", at: new Date(at).toISOString(), pid, ...memory,
        uptimeSeconds: Math.floor(uptime), directChildren,
        ...(shouldAlert ? { alertId: "a" + (++alertSerial) } : {}) };
      state.pid = pid;
      state.lastAt = at;
      await append(row);
      lines.push(row);
      if (lastCompactionAt === null || at - lastCompactionAt >= policy.compactionEveryMs) await compact(at);
      if (shouldAlert) beginDelivery(row);
      return true;
    } catch {
      state.consecutive = 0;
      state.lastAt = null;
      log("T3 memory monitor: sample unavailable.");
      return false;
    } finally {
      running = false;
    }
  }
  return {
    configured: enabled, historyPath, quarantinePath, sample,
    idle: async () => { while (running || delivery) await new Promise(resolve => setImmediate(resolve)); await io.catch(() => {}); },
  };
}
