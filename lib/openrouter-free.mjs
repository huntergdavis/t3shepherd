import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const openRouterFreeEndpoint = "https://openrouter.ai/api/v1/key";

const defaultCacheTtlMs = 15_000;
const maximumCacheTtlMs = 30_000;
const defaultTimeoutMs = 3_000;
const maximumTimeoutMs = 5_000;
const maximumBodyBytes = 16 * 1024;
const caches = new WeakMap();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function authPath(env) {
  const configured = env.PI_CODING_AGENT_DIR;
  const directory = configured || join(env.HOME || homedir(), ".pi", "agent");
  return typeof directory === "string" && isAbsolute(directory) ? join(directory, "auth.json") : null;
}

function privateFile(info) {
  return Number.isInteger(info?.mode) && (info.mode & 0o777) === 0o600 &&
    (typeof info.isFile !== "function" || info.isFile());
}

function fileRevision(info) {
  return ["dev", "ino", "size", "mtimeMs", "ctimeMs", "mode"]
    .map(name => String(info?.[name] ?? ""))
    .join(":");
}

function usesPiConfigSyntax(value) {
  for (const [, bracedName] of value.matchAll(/\$\{([^}]*)\}|\$[$!A-Za-z_]/g)) {
    if (bracedName === undefined || /^[A-Za-z_][A-Za-z0-9_]*$/.test(bracedName)) return true;
  }
  return false;
}

function literalKey(entry) {
  if (!isRecord(entry) || entry.type !== "api_key" ||
      Object.keys(entry).sort().join(",") !== "key,type" ||
      typeof entry.key !== "string" || !/^[!-~]{1,4096}$/.test(entry.key) ||
      entry.key === "OPENROUTER_API_KEY" || entry.key.startsWith("!") || usesPiConfigSyntax(entry.key)) return null;
  return entry.key;
}

async function readCredential(path, inspect, read) {
  try {
    const before = await inspect(path);
    if (!privateFile(before)) return null;
    const document = JSON.parse(await read(path, "utf8"));
    const key = literalKey(isRecord(document) ? document.openrouter : null);
    if (!key) return null;
    const after = await inspect(path);
    if (!privateFile(after) || fileRevision(before) !== fileRevision(after)) return null;
    return { key, revision: fileRevision(after) };
  } catch {
    return null;
  }
}

function cacheState(source, path) {
  if ((typeof source !== "object" || source === null) && typeof source !== "function") return null;
  let paths = caches.get(source);
  if (!paths) {
    paths = new Map();
    caches.set(source, paths);
  }
  let state = paths.get(path);
  if (!state) {
    state = { revision: null, cached: null, expiresAt: 0, pending: null };
    paths.set(path, state);
  }
  return state;
}

function invalidate(state) {
  state.pending?.cancel();
  state.revision = null;
  state.cached = null;
  state.expiresAt = 0;
  state.pending = null;
}

function bounded(value, fallback, maximum, allowZero = false) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < (allowZero ? 0 : 1)) return fallback;
  return Math.min(Math.floor(number), maximum);
}

function utcDay(time) {
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function nextUtcMidnight(time) {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function quota(payload, observedAt) {
  const value = payload?.data?.free_model_daily_requests;
  const used = value?.used, limit = value?.limit, remaining = value?.remaining;
  if (![used, limit, remaining].every(item => Number.isSafeInteger(item) && item >= 0) ||
      limit <= 0 || used > limit || remaining !== limit - used) return null;
  return { used, limit, remaining, observedAt: new Date(observedAt).toISOString() };
}

async function cancelBody(body) {
  try {
    await body?.cancel?.();
  } catch {}
}

async function boundedPayload(response) {
  if (!response?.ok || response.status !== 200 || response.redirected === true || !response.body) {
    await cancelBody(response?.body);
    return null;
  }
  const reader = response.body.getReader?.();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || (bytes += value.byteLength) > maximumBodyBytes) {
        await reader.cancel?.();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch {
    await cancelBody(reader);
    return null;
  }
}

async function observe(key, fetcher, now, signal, timeoutMs, controller, startedAt, startedDay) {
  const abort = () => controller.abort();
  if (signal?.aborted) return null;
  signal?.addEventListener?.("abort", abort, { once: true });
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  const request = (async () => {
    try {
      const response = await fetcher(openRouterFreeEndpoint, {
        method: "GET",
        headers: { Authorization: "Bearer " + key, Accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      const payload = await boundedPayload(response);
      const observedAt = Number(now());
      return payload && Number.isFinite(observedAt) && observedAt >= startedAt && utcDay(observedAt) === startedDay
        ? quota(payload, observedAt) : null;
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", abort);
  }
}

export async function readOpenRouterFree({
  env = process.env,
  fetcher = fetch,
  now = Date.now,
  read = readFile,
  inspect = lstat,
  source = read,
  signal,
  cacheTtlMs = defaultCacheTtlMs,
  timeoutMs = defaultTimeoutMs,
} = {}) {
  const path = authPath(env);
  const state = path && cacheState(source, path);
  if (!state || typeof fetcher !== "function" || typeof now !== "function" ||
      typeof read !== "function" || typeof inspect !== "function") return null;

  const credential = await readCredential(path, inspect, read);
  if (!credential) {
    invalidate(state);
    return null;
  }

  const current = Number(now());
  if (!Number.isFinite(current)) {
    invalidate(state);
    return null;
  }
  if (state.revision !== credential.revision) {
    invalidate(state);
    state.revision = credential.revision;
  }
  if (state.cached) {
    const observed = Date.parse(state.cached.observedAt);
    if (Number.isFinite(observed) && current >= observed && current < state.expiresAt &&
        utcDay(current) === utcDay(observed)) return { ...state.cached };
    state.cached = null;
    state.expiresAt = 0;
  }
  const requestDay = utcDay(current);
  if (state.pending) {
    if (state.pending.revision === credential.revision && state.pending.matches(credential.key) &&
        state.pending.day === requestDay && current >= state.pending.startedAt) return state.pending.promise;
    state.pending.cancel();
    state.pending = null;
  }

  const ttl = bounded(cacheTtlMs, defaultCacheTtlMs, maximumCacheTtlMs, true);
  const deadline = bounded(timeoutMs, defaultTimeoutMs, maximumTimeoutMs);
  const controller = new AbortController();
  const pending = {
    revision: credential.revision,
    startedAt: current,
    day: requestDay,
    matches: candidate => candidate === credential.key,
    cancel: () => controller.abort(),
  };
  pending.promise = observe(credential.key, fetcher, now, signal, deadline, controller, current, requestDay)
    .then(async result => {
      if (!result) return null;
      const currentCredential = await readCredential(path, inspect, read);
      if (!currentCredential || currentCredential.revision !== pending.revision ||
          !pending.matches(currentCredential.key) || state.pending !== pending) return null;
      const finished = Number(now()), observed = Date.parse(result.observedAt);
      if (!Number.isFinite(finished) || !Number.isFinite(observed) || observed < pending.startedAt ||
          finished < observed || utcDay(observed) !== pending.day || utcDay(finished) !== pending.day) return null;
      state.cached = Object.freeze({ ...result });
      state.expiresAt = Math.min(finished + ttl, nextUtcMidnight(finished));
      return { ...result };
    }).catch(() => null).finally(() => {
      if (state.pending === pending) state.pending = null;
      pending.matches = () => false;
      pending.cancel = () => {};
    });
  state.pending = pending;
  return pending.promise;
}
