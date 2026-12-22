import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openrouterFreeQualifiedRoster } from "./openrouter-free-roster.mjs";

// Read-only projection of the optional Pi extension's private coordinator DB.
// The daily account reading remains the sole budget authority. These rows only
// provide an advisory per-Pi-session proxy for request demand: each non-NULL
// response row counts (including retries), reservation rows do not, sessions
// are never combined, and no task/run success is inferred.

export const OPENROUTER_OBSERVATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const OPENROUTER_OBSERVATION_SAMPLE_LIMIT = 50;

const maxCooldownMs = 26 * 60 * 60 * 1_000;
const workerTimeoutMs = 10_000;
const maxWorkerOutputBytes = 128 * 1_024;
const qualifiedPattern = /^openrouter\/[A-Za-z0-9][A-Za-z0-9._~:+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~:+-]*)+:free$/;
const workerPath = fileURLToPath(new URL("./openrouter-free-observations-worker.mjs", import.meta.url));
const unavailable = () => ({ available: false, history: [], cooldowns: {} });

function statePath(env) {
  const root = env?.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  if (!isAbsolute(root)) throw new Error("unavailable");
  return join(resolve(root), "state", "openrouter-free-coordinator", "state.sqlite");
}

function qualifiedModels(roster) {
  return [...new Set((Array.isArray(roster) ? roster : [])
    .filter(model => typeof model === "string" && qualifiedPattern.test(model)))];
}

function tempRoot() {
  const root = isAbsolute(process.env.TMPDIR ?? "") ? process.env.TMPDIR : "/dev/shm";
  const info = lstatSync(root);
  const mode = info.mode & 0o7777;
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(root) !== resolve(root) ||
      !((info.uid === process.getuid() && mode === 0o700) || mode === 0o1777)) throw new Error("unavailable");
  return root;
}

function validateResult(result, models, now, sampleLimit) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return unavailable();
  if (result.available === false && Array.isArray(result.history) && result.history.length === 0 &&
      result.cooldowns && typeof result.cooldowns === "object" && !Array.isArray(result.cooldowns) &&
      Object.keys(result.cooldowns).length === 0) return unavailable();
  if (result.available !== true || !Array.isArray(result.history) || result.history.length > models.length * sampleLimit ||
      !result.cooldowns || typeof result.cooldowns !== "object" || Array.isArray(result.cooldowns)) return unavailable();
  const allowed = new Set(models);
  const history = [];
  for (const row of result.history) {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 2 ||
        !allowed.has(row.model) || !Number.isSafeInteger(row.requests) || row.requests <= 0 || row.requests > 100_000) {
      return unavailable();
    }
    history.push({ model: row.model, requests: row.requests });
  }
  const cooldowns = {};
  for (const [model, until] of Object.entries(result.cooldowns)) {
    if (!allowed.has(model) || !Number.isSafeInteger(until) || until <= now || until > now + maxCooldownMs) {
      return unavailable();
    }
    cooldowns[model] = until;
  }
  return { available: true, history, cooldowns };
}

function runWorker(payload) {
  return new Promise(resolveResult => {
    let child;
    try {
      child = spawn(process.execPath, [workerPath], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_NO_WARNINGS: "1" },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolveResult(null);
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      child.kill("SIGKILL");
    }, workerTimeoutMs);
    child.stdin.on("error", () => { failed = true; });
    child.stdout.on("data", chunk => {
      size += chunk.length;
      if (size > maxWorkerOutputBytes) {
        failed = true;
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.once("error", () => { failed = true; });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (failed || code !== 0 || signal) {
        resolveResult(null);
        return;
      }
      try { resolveResult(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { resolveResult(null); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function readOpenRouterFreeObservationContext({
  env = process.env,
  now = Date.now(),
  roster = openrouterFreeQualifiedRoster,
  retentionMs = OPENROUTER_OBSERVATION_RETENTION_MS,
  sampleLimit = OPENROUTER_OBSERVATION_SAMPLE_LIMIT,
  path,
} = {}) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(retentionMs) || retentionMs < 1 ||
      retentionMs > 31 * 24 * 60 * 60 * 1_000 || !Number.isSafeInteger(sampleLimit) ||
      sampleLimit < 1 || sampleLimit > OPENROUTER_OBSERVATION_SAMPLE_LIMIT) return unavailable();
  const models = qualifiedModels(roster);
  if (models.length === 0) return unavailable();

  let scratch;
  try {
    const source = path ?? statePath(env);
    if (!isAbsolute(source)) return unavailable();
    scratch = mkdtempSync(join(tempRoot(), "t3-openrouter-observations-"));
    chmodSync(scratch, 0o700);
    // Raw source descriptors and SQLite's POSIX locks live only in this bounded
    // helper. It validates and copies one consistent rollback-mode image into
    // the private scratch directory; only aggregate counts cross stdout.
    const result = await runWorker({ source, scratch, now, models, retentionMs, sampleLimit });
    return validateResult(result, models, now, sampleLimit);
  } catch {
    return unavailable();
  } finally {
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true }); } catch {}
    }
  }
}
