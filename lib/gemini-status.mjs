import { open, readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

// Live Gemini facts the desk can read without a Google sign-in:
//  - whether the configured API key is accepted, out of prepaid credit or rate limited
//    (one minimal generateContent request; Google publishes no balance or usage API for a key);
//  - token usage the Gemini CLI recorded in its own session logs on this host.
// The prepaid balance itself is shown only in Google AI Studio and is never guessed here.

const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent";
const probeFreshMs = 15 * 60_000, probeRetryMs = 2 * 60_000, usageFreshMs = 60_000;
const DAY = 24 * 60 * 60_000;
const MAX_FILES = 2000, MAX_FILE_BYTES = 32 * 1024 * 1024, MAX_TOTAL_BYTES = 256 * 1024 * 1024, MAX_DEPTH = 4;
const fields = ["input", "output", "cached", "thoughts", "total"];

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

async function readPrivate(path, limit) {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) return null;
    if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) return null;
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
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
  const serviceTier = typeof tier === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(tier) ? tier : undefined;
  try { await response.arrayBuffer(); } catch { /* body is not used */ }
  if (response.status === 200) return { state: "working", ...(serviceTier ? { serviceTier } : {}) };
  if (response.status === 402) return { state: "out-of-credit" };
  if (response.status === 429) return { state: "rate-limited" };
  if ([400, 401, 403].includes(response.status)) return { state: "rejected" };
  return { state: "error" };
}

async function sessionFiles(root) {
  const files = [];
  async function walk(directory, depth) {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
    }
  }
  let projects;
  try { projects = await readdir(join(root, "tmp"), { withFileTypes: true }); } catch { return files; }
  for (const project of projects)
    if (project.isDirectory()) await walk(join(root, "tmp", project.name, "chats"), 0);
  return files;
}

const empty = () => ({ requests: 0, input: 0, output: 0, cached: 0, thoughts: 0, total: 0 });
function add(target, tokens) {
  target.requests++;
  for (const field of fields) target[field] += tokens[field];
}

/** Token usage from the Gemini CLI's session logs under `<home>/tmp/<project>/chats`. */
export async function readGeminiCliUsage(home, { now = Date.now } = {}) {
  const at = now();
  const windows = { day: empty(), week: empty(), all: empty() };
  const models = new Map(), seen = new Set();
  let lastActivityAt = null, budget = MAX_TOTAL_BYTES, skipped = 0;
  for (const path of await sessionFiles(home)) {
    let text;
    try {
      const info = await stat(path);
      if (info.size > MAX_FILE_BYTES || info.size > budget) { skipped++; continue; }
      budget -= info.size;
      text = await readFile(path, "utf8");
    } catch { skipped++; continue; }
    for (const line of text.split("\n")) {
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
    ...(skipped ? { skippedFiles: skipped } : {}),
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
        const text = await readPrivate(envFile, 64 * 1024);
        const key = text === null ? null : parseGeminiKey(text);
        result = key ? await probe(key) : { state: "scope-unverified" };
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
        entry.result = { state: "error" };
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
