import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

// Live Gemini facts the desk can read without a Google sign-in:
//  - whether the configured API key is accepted, out of prepaid credit or rate limited
//    (one minimal generateContent request; Google publishes no balance or usage API for a key);
//  - token usage the Gemini CLI recorded in its own session logs on this host.
// The prepaid balance itself is shown only in Google AI Studio and is never guessed here.

const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent";
const probeFreshMs = 15 * 60_000, probeRetryMs = 2 * 60_000, usageFreshMs = 60_000;
const DAY = 24 * 60 * 60_000;
const defaults = Object.freeze({ files: 2000, entries: 20_000, fileBytes: 32 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024, depth: 4, keyBytes: 64 * 1024, errorBytes: 16 * 1024 });
const fields = ["input", "output", "cached", "thoughts", "total"];
// Only these documented tiers are passed on, so a response header can never carry other text out.
const serviceTiers = new Set(["standard", "flex", "priority", "batch"]);

/** GEMINI_API_KEY from an owner-only env file (`[export ]GEMINI_API_KEY=value`). Never logged. */
export function parseGeminiKey(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?GEMINI_API_KEY=(.*)$/.exec(line);
    if (!match) continue;
    const value = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
    if (/^[\x21-\x7e]{16,256}$/.test(value)) return value;
  }
  return null;
}

/**
 * Reads at most `limit` bytes of a regular file. O_NONBLOCK keeps a FIFO or device from blocking the
 * open, the type is checked on the open descriptor, and the read stops at the limit even if the file
 * grows. Returns { text, truncated } or null when the target is not a readable regular file.
 */
async function readRegular(path, limit, { ownerOnly = false } = {}) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (ownerOnly && process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) return null;
    const buffer = Buffer.allocUnsafe(Math.min(limit + 1, Math.max(Number(info.size) + 1, 4096)));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const truncated = length > limit || (length === buffer.length && buffer.length <= limit);
    return { text: buffer.subarray(0, Math.min(length, limit)).toString("utf8"), bytes: Math.min(length, limit), truncated };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The response text if it fits in `limit` bytes, else null. Never buffers more than the limit. */
async function boundedBody(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString("utf8");
      length += value.byteLength;
      if (length > limit) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** One minimal request. Resolves a state; the key and response text never leave this function. */
export async function probeGeminiKey(key, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ parts: [{ text: "ok" }] }], generationConfig: { maxOutputTokens: 1 } }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    return { state: "unreachable" };
  }
  const tier = response.headers?.get?.("x-gemini-service-tier");
  const serviceTier = serviceTiers.has(tier) ? tier : undefined;
  let invalidKey = false;
  try {
    // The body is read only for a 400, and only up to a fixed size; every other body is discarded
    // unread. Only a yes/no is taken from it: whether Google named the key as the problem.
    if (response.status === 400) {
      const body = await boundedBody(response, defaults.errorBytes);
      const error = body === null ? null : JSON.parse(body)?.error;
      invalidKey = (error?.details || []).some(detail => detail?.reason === "API_KEY_INVALID");
    } else {
      await response.body?.cancel();
    }
  } catch { /* body is not otherwise used */ }
  if (response.status === 200) return { state: "working", ...(serviceTier ? { serviceTier } : {}) };
  if (response.status === 402) return { state: "out-of-credit" };
  if (response.status === 429) return { state: "rate-limited" };
  if ([401, 403].includes(response.status) || invalidKey) return { state: "rejected" };
  return { state: "error" };
}

async function isDirectory(path) {
  try {
    const directory = await opendir(path);
    await directory.close();
    return true;
  } catch {
    return false;
  }
}

/** Bounded walk of `<home>/tmp/<project>/chats`. `partial` is set whenever a bound or an error cut it short. */
async function sessionFiles(home, scan, limits) {
  const files = [];
  // Visits a directory's entries within the shared entry budget. A missing directory is not an
  // error (nothing was recorded there); any other failure marks the scan partial.
  async function list(directory, visit) {
    let handle;
    try {
      handle = await opendir(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") scan.partial = true;
      return;
    }
    try {
      for await (const entry of handle) {
        if (++scan.entries > limits.entries) { scan.partial = true; break; }
        if (await visit(entry) === false) break;
      }
    } catch {
      scan.partial = true;
    }
  }
  async function walk(directory, depth) {
    await list(directory, async entry => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth >= limits.depth) scan.partial = true;
        else await walk(path, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (files.length >= limits.files) { scan.partial = true; return false; }
        files.push(path);
      }
      return scan.entries <= limits.entries && files.length <= limits.files;
    });
  }
  const projects = [];
  await list(join(home, "tmp"), entry => { if (entry.isDirectory()) projects.push(entry.name); });
  for (const project of projects) {
    if (scan.entries > limits.entries) { scan.partial = true; break; }
    await walk(join(home, "tmp", project, "chats"), 0);
  }
  return files;
}

const empty = () => ({ requests: 0, input: 0, output: 0, cached: 0, thoughts: 0, total: 0 });
function add(target, tokens) {
  target.requests++;
  for (const field of fields) target[field] += tokens[field];
}

/**
 * Token usage from the Gemini CLI's session logs. Throws when the home itself is not a readable
 * directory. `partial: true` means some logs were skipped or cut at a bound, so totals are a floor.
 */
export async function readGeminiCliUsage(home, { now = Date.now, bounds } = {}) {
  const limits = { ...defaults, ...bounds };
  if (!await isDirectory(home)) throw new Error("Gemini CLI home is not a readable directory.");
  const at = now();
  const scan = { entries: 0, partial: false };
  const windows = { day: empty(), week: empty(), all: empty() };
  const models = new Map(), seen = new Set();
  let lastActivityAt = null, budget = limits.totalBytes;
  for (const path of await sessionFiles(home, scan, limits)) {
    if (budget <= 0) { scan.partial = true; break; }
    const file = await readRegular(path, Math.min(limits.fileBytes, budget));
    if (!file) { scan.partial = true; continue; }
    budget -= file.bytes;
    if (file.truncated) scan.partial = true;
    const lines = file.text.split("\n");
    // A cut file ends mid-record; that last fragment is never parsed.
    if (file.truncated) lines.pop();
    for (const line of lines) {
      if (!line.includes('"tokens"')) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const tokens = record?.tokens, time = Date.parse(record?.timestamp);
      if (record?.type !== "gemini" || typeof record.id !== "string" || seen.has(record.id) ||
          !tokens || !Number.isFinite(time) || time > at + DAY ||
          !fields.every(field => Number.isSafeInteger(tokens[field]) && tokens[field] >= 0)) continue;
      seen.add(record.id);
      add(windows.all, tokens);
      if (at - time <= DAY) add(windows.day, tokens);
      if (at - time <= 7 * DAY) {
        add(windows.week, tokens);
        const model = typeof record.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(record.model)
          ? record.model : "unknown";
        if (!models.has(model)) models.set(model, empty());
        add(models.get(model), tokens);
      }
      if (lastActivityAt === null || time > lastActivityAt) lastActivityAt = time;
    }
  }
  return {
    ...windows,
    models: [...models].map(([model, usage]) => ({ model, ...usage })).sort((a, b) => b.total - a.total).slice(0, 8),
    lastActivityAt: lastActivityAt === null ? null : new Date(lastActivityAt).toISOString(),
    partial: scan.partial,
  };
}

/**
 * Opt-in: DESK_GEMINI_ENV_FILE (owner-only file holding GEMINI_API_KEY) enables the key check;
 * DESK_GEMINI_CLI_HOME (the Gemini CLI's home, usually ~/.gemini) enables recorded usage.
 */
export function cachedGeminiStatus({ env = process.env, now = Date.now, probe = probeGeminiKey,
  usage = readGeminiCliUsage } = {}) {
  const envFile = env.DESK_GEMINI_ENV_FILE, home = env.DESK_GEMINI_CLI_HOME;
  let keyEntry, usageEntry;
  async function keyStatus() {
    if (!envFile) return { state: "not-configured" };
    if (!isAbsolute(envFile)) return { state: "scope-unverified" };
    if (keyEntry?.pending) return keyEntry.pending;
    if (keyEntry?.result && now() < keyEntry.expiresAt) return keyEntry.result;
    const entry = keyEntry = { };
    entry.pending = (async () => {
      let result;
      try {
        const file = await readRegular(envFile, defaults.keyBytes, { ownerOnly: true });
        const key = file && !file.truncated ? parseGeminiKey(file.text) : null;
        const probed = key ? await probe(key) : { state: "scope-unverified" };
        // Pass on only the documented fields, whatever a probe returns.
        result = { state: String(probed.state), ...(serviceTiers.has(probed.serviceTier) ? { serviceTier: probed.serviceTier } : {}) };
      } catch {
        result = { state: "scope-unverified" };
      }
      entry.result = { ...result, checkedAt: new Date(now()).toISOString() };
      entry.expiresAt = now() + (result.state === "working" ? probeFreshMs : probeRetryMs);
      return entry.result;
    })().finally(() => { entry.pending = null; });
    return entry.pending;
  }
  async function cliUsage() {
    if (!home) return { state: "not-configured" };
    if (!isAbsolute(home)) return { state: "scope-unverified" };
    if (usageEntry?.pending) return usageEntry.pending;
    if (usageEntry?.result && now() < usageEntry.expiresAt) return usageEntry.result;
    const entry = usageEntry = { };
    entry.pending = (async () => {
      try {
        entry.result = { state: "recorded", ...(await usage(home, { now })), readAt: new Date(now()).toISOString() };
      } catch {
        entry.result = { state: "unavailable" };
      }
      entry.expiresAt = now() + usageFreshMs;
      return entry.result;
    })().finally(() => { entry.pending = null; });
    return entry.pending;
  }
  return async () => {
    const [key, cli] = await Promise.all([keyStatus(), cliUsage()]);
    return { key, cli };
  };
}
