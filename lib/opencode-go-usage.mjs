import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const endpoint = "https://opencode.ai/inference/go/v1/usage";
const windowNames = ["rolling", "weekly", "monthly"];

async function storedKey(file) {
  try {
    const entry = JSON.parse(await readFile(file, "utf8"))["opencode-go"];
    return ["api", "api_key"].includes(entry?.type) ? entry.key?.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function goKey(env) {
  const envKey = env.OPENCODE_GO_API_KEY?.trim();
  if (envKey) return { key: envKey };
  if (env.OPENCODE_GO_API_KEY_FILE) {
    return { key: (await readFile(env.OPENCODE_GO_API_KEY_FILE, "utf8")).trim() };
  }
  const openCodeKey = await storedKey(join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json"));
  if (openCodeKey) return { key: openCodeKey };
  return { key: await storedKey(join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auth.json")), fromPi: true };
}

function usesPiConfigSyntax(key) {
  // Inspect whole braced expressions so an invalid name is treated as literal, as in Pi.
  for (const [, bracedName] of key.matchAll(/\$\{([^}]*)\}|\$[$!A-Za-z_]/g)) {
    if (bracedName === undefined || /^[A-Za-z_][A-Za-z0-9_]*$/.test(bracedName)) return true;
  }
  return false;
}

export async function readOpenCodeGoUsage({ env = process.env, fetcher = fetch, now = Date.now } = {}) {
  let credential;
  try {
    credential = await goKey(env);
  } catch {
    return { unavailable: "Could not read the configured OpenCode Go key." };
  }
  const { key, fromPi } = credential;
  if (!key) return { unavailable: "No OpenCode Go API key configured." };
  if (key.startsWith("!")) return { unavailable: "Command-backed OpenCode Go keys are not supported." };
  if (fromPi && usesPiConfigSyntax(key))
    return { unavailable: "OpenCode Go needs a resolved API key rather than a Pi config reference." };

  let response, result;
  try {
    response = await fetcher(endpoint, {
      headers: { Authorization: "Bearer " + key, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403)
        return { unavailable: "OpenCode did not authorize Go usage for this key." };
      return { unavailable: "OpenCode Go usage request failed (HTTP " + response.status + ")." };
    }
    result = await response.json();
  } catch {
    return { unavailable: "OpenCode Go usage could not be read." };
  }
  const windows = {};
  for (const name of windowNames) {
    const item = result?.usage?.[name];
    if (!Number.isFinite(item?.percent) || item.percent < 0) continue;
    const zoned = typeof item.resetsAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(item.resetsAt);
    const reset = zoned ? Date.parse(item.resetsAt) : NaN;
    windows[name] = {
      usedPercent: item.percent,
      remainingPercent: Math.max(0, 100 - item.percent),
      resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
    };
  }
  if (!Object.keys(windows).length) return { unavailable: "OpenCode returned no usable Go usage windows." };
  return { checkedAt: new Date(now()).toISOString(), windows };
}

export function cachedOpenCodeGoUsage(read = readOpenCodeGoUsage, now = Date.now) {
  let last, expiresAt = 0, pending;
  return () => {
    if (pending) return pending;
    if (now() < expiresAt) return Promise.resolve(last);
    pending = read().then(result => {
      last = result;
      expiresAt = now() + 60_000;
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
