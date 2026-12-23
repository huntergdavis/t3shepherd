import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const defaultRepo = path.join(os.homedir(), "workspace", "poolrad-decomp");
const DEFAULT_REFRESH_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

export function parseProgress(text) {
  let manifest;
  try { manifest = JSON.parse(text); }
  catch { return null; }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
      !Object.hasOwn(manifest, "merged_c_callables") || !Object.hasOwn(manifest, "locked_denominator")) return null;

  // JSON.parse collapses duplicate names, including names written with escapes.
  // Count member tokens in the validated JSON before trusting the parsed values.
  const members = [...text.matchAll(/"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?/g)].filter(match => match[1]);
  if (members.length !== 2) return null;

  const { merged_c_callables: merged, locked_denominator: total } = manifest;
  return Number.isInteger(total) && total >= 1 && total <= 10_000 &&
    Number.isInteger(merged) && merged >= 0 && merged <= total
    ? manifest : null;
}

function runGit(args, { timeoutMs, env = process.env, maxBuffer = 4096, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("git cancelled"));
    const child = spawn("git", args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    let size = 0, settled = false;
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    const cancel = () => { kill(); finish(new Error("git cancelled")); };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      error ? reject(error) : resolve(value);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const collect = target => chunk => {
      size += chunk.length;
      if (size > maxBuffer) {
        kill();
        finish(new Error("git output exceeded limit"));
      } else target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", error => finish(error));
    child.on("close", code => code === 0
      ? finish(null, { stdout: Buffer.concat(stdout).toString("utf8") })
      : finish(new Error(Buffer.concat(stderr).toString("utf8") || `git exited ${code}`)));
    const timer = setTimeout(() => {
      kill();
      finish(new Error("git timed out"));
    }, timeoutMs);
    timer.unref?.();
  });
}

async function readPercent(repo, timeoutMs, signal) {
  const { stdout } = await runGit(["-C", repo, "show", "refs/remotes/origin/main:docs/re/progress.json"], {
    timeoutMs,
    maxBuffer: 4096,
    signal,
  });
  const progress = parseProgress(stdout);
  return progress ? 100 * progress.merged_c_callables / progress.locked_denominator : null;
}

export function createPoolradProgress({
  repo = defaultRepo,
  refreshMs = DEFAULT_REFRESH_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  refreshMs = Number.isFinite(refreshMs) && refreshMs > 0 ? refreshMs : DEFAULT_REFRESH_MS;
  timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  let percent = null;
  let refreshedAt = null;
  let inFlight = null;
  let timer = null;
  let stopped = false;
  let refreshController = null;
  let startupController = null;

  function refresh() {
    if (inFlight) return inFlight;
    if (stopped) return Promise.resolve(false);
    const controller = new AbortController();
    refreshController = controller;
    inFlight = (async () => {
      try {
        await runGit(["-C", repo, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin",
          "+refs/heads/main:refs/remotes/origin/main"], {
          timeoutMs,
          maxBuffer: 4096,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false" },
          signal: controller.signal,
        });
        const next = await readPercent(repo, timeoutMs, controller.signal);
        if (next === null || stopped || controller.signal.aborted) return false;
        percent = next;
        refreshedAt = now();
        return true;
      } catch {
        return false;
      } finally {
        if (refreshController === controller) refreshController = null;
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function start() {
    if (timer) return;
    stopped = false;
    const controller = new AbortController();
    startupController = controller;
    void readPercent(repo, timeoutMs, controller.signal)
      .then(value => { if (value !== null && percent === null && !stopped) percent = value; })
      .catch(() => {})
      .finally(() => {
        if (startupController === controller) startupController = null;
        if (!stopped) void refresh();
      });
    timer = setInterval(() => void refresh(), refreshMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    clearInterval(timer);
    timer = null;
    startupController?.abort();
    refreshController?.abort();
  }

  return {
    start,
    stop,
    refresh,
    snapshot: () => ({ percent, refreshedAt }),
    refreshing: () => inFlight !== null,
  };
}

// Compatibility for callers that need one local ref read without starting refresh state.
export async function readPoolradPercent(repo = defaultRepo) {
  try { return await readPercent(repo, 1000); }
  catch { return null; }
}
