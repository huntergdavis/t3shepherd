import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const defaultRepo = path.join(os.homedir(), "workspace", "poolrad-decomp");
const DEFAULT_REFRESH_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

// Parses JSON with exactly the two named members, or returns null.
function exactTwoMembers(text, names) {
  let manifest;
  try { manifest = JSON.parse(text); }
  catch { return null; }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
      !names.every(name => Object.hasOwn(manifest, name))) return null;

  // JSON.parse collapses duplicate names, including names written with escapes.
  // Count member tokens in the validated JSON before trusting the parsed values.
  const members = [...text.matchAll(/"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?/g)].filter(match => match[1]);
  return members.length === 2 ? manifest : null;
}

// docs/re/progress.json: merged C callables (the function report, scripts/reports.mjs).
export function parseProgress(text) {
  const manifest = exactTwoMembers(text, ["merged_c_callables", "locked_denominator"]);
  if (!manifest) return null;
  const { merged_c_callables: merged, locked_denominator: total } = manifest;
  return Number.isInteger(total) && total >= 1 && total <= 10_000 &&
    Number.isInteger(merged) && merged >= 0 && merged <= total
    ? manifest : null;
}

// The Desk counts distinct routine IDs with a proven name on origin/main.
export const NAMED_DENOMINATOR = 771;
const NAMES_PATH = "docs/readable/names.csv";
const MAX_NAMES_BYTES = 1024 * 1024;

export function parseNamedProgress(csv) {
  // Sticky matching consumes exactly one field at the current position.
  const field = /"((?:[^"]|"")*)"|([^",\r\n]*)/y;
  const required = ["name", "kind", "id", "confidence"];
  let header, columns, row = [];
  const ids = new Set();
  let pos = 0;
  while (pos < csv.length || row.length) {
    field.lastIndex = pos;
    const [, quoted, bare] = field.exec(csv);
    row.push(quoted === undefined ? bare : quoted.replaceAll('""', '"'));
    pos = field.lastIndex;
    if (csv[pos] === ",") {
      pos++;
      continue;
    }
    if (csv.startsWith("\r\n", pos)) pos += 2;
    else if (csv[pos] === "\n") pos++;
    else if (pos !== csv.length) return null;

    if (!header) {
      header = row;
      columns = required.map(key => header.indexOf(key));
      if (columns.includes(-1) || new Set(header).size !== header.length) return null;
    } else {
      const [, kind, id, confidence] = columns.map(index => row[index]);
      if (row.length !== header.length || !id.trim()) return null;
      if (kind === "routine" && confidence === "proven") ids.add(id);
      if (ids.size > NAMED_DENOMINATOR) return null;
    }
    row = [];
  }
  return header ? ids.size : null;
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

// A missing or invalid CSV clears the value; other git failures retain it.
async function readNamed(repo, timeoutMs, signal) {
  let stdout;
  try {
    // LC_ALL=C keeps git's "does not exist" message language-independent.
    ({ stdout } = await runGit(["-C", repo, "show", "refs/remotes/origin/main:" + NAMES_PATH],
      { timeoutMs, maxBuffer: MAX_NAMES_BYTES, signal, env: { ...process.env, LC_ALL: "C" } }));
  } catch (error) {
    const message = String(error?.message);
    if (/does not exist in|exists on disk, but not in/.test(message)) return { reason: "missing" };
    if (message === "git output exceeded limit") return { reason: "invalid" };
    throw error;
  }
  const named = parseNamedProgress(stdout);
  if (named === null) return { reason: "invalid" };
  const total = NAMED_DENOMINATOR;
  return { named, total, percent: 100 * named / total };
}

export function createPoolradProgress({
  repo = defaultRepo,
  refreshMs = DEFAULT_REFRESH_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  refreshMs = Number.isFinite(refreshMs) && refreshMs > 0 ? refreshMs : DEFAULT_REFRESH_MS;
  timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const empty = { namedPercent: null, named: null, total: null, reason: null };
  let value = { ...empty };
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
        const next = await readNamed(repo, timeoutMs, controller.signal);
        if (stopped || controller.signal.aborted) return false;
        // A missing or invalid CSV is a definite answer: show it as such,
        // never the last figure (and never the function percentage).
        value = next.reason ? { ...empty, reason: next.reason }
          : { namedPercent: next.percent, named: next.named, total: next.total, reason: null };
        refreshedAt = now();
        return !next.reason;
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
    void readNamed(repo, timeoutMs, controller.signal)
      .then(next => {
        if (stopped || refreshedAt !== null || value.namedPercent !== null || value.reason !== null) return;
        value = next.reason ? { ...empty, reason: next.reason }
          : { namedPercent: next.percent, named: next.named, total: next.total, reason: null };
      })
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
    snapshot: () => ({ ...value, refreshedAt }),
    refreshing: () => inFlight !== null,
  };
}
