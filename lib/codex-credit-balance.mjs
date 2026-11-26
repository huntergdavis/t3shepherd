import { spawn } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const instanceId = "pilot-codex-recall";
const freshnessMs = 60_000;

function fromRateLimits(result) {
  const credits = result?.rateLimits?.credits;
  if (credits == null) return { state: "absent" };
  if (credits.unlimited === true) return { state: "unlimited" };
  if (credits.balance == null) return { state: "absent" };
  if (typeof credits.balance !== "string" || !/^-?\d{1,24}(\.\d{1,24})?$/.test(credits.balance))
    throw new Error("Unexpected Codex credit balance.");
  return { state: "balance", balance: credits.balance };
}

export function readCodexCreditBalance(binary, codexHome, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const home = homedir();
    const child = spawn(binary, ["app-server", "--listen", "stdio://", "--disable", "plugins", "-c", 'cli_auth_credentials_store="file"'], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, CODEX_HOME: codexHome,
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "T3 Code" },
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    let stage = 1, bytes = 0, buffer = "", settled = false;
    const fail = () => finish(null);
    const timer = setTimeout(fail, timeoutMs);
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      // Own this probe's process group, including any helper it started.
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
      if (result) resolve(result);
      else reject(new Error("Could not read Codex credit balance."));
    }

    const send = (method, params, id) =>
      child.stdin.write(JSON.stringify({ method, ...(params === undefined ? {} : { params }), ...(id ? { id } : {}) }) + "\n");
    child.on("error", fail);
    child.on("close", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 128 * 1024) return fail();
      buffer += chunk;
      let newline;
      while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const packet = JSON.parse(line);
          if (packet.id !== stage) continue;
          if (packet.error || !packet.result) return fail();
          if (stage === 1) {
            stage = 2;
            send("initialized");
            send("account/read", { refreshToken: false }, stage);
          } else if (stage === 2) {
            if (packet.result.account?.type !== "chatgpt") return finish({ state: "unavailable-account" });
            stage = 3;
            send("account/rateLimits/read", null, stage);
          } else {
            finish(fromRateLimits(packet.result));
          }
        } catch {
          fail();
        }
      }
    });
    send("initialize", { clientInfo: { name: "T3 Code", title: "Desk Codex balance", version: "1" },
      capabilities: { experimentalApi: true } }, stage);
  });
}

/**
 * True only when T3's own effective configuration shows the built-in Codex provider running with
 * defaults: this environment, no managed policy at all, no effective `codex` instance entry (a
 * policy pin materialises one), the pilot instance absent or disabled, and the built-in offered
 * and affirmatively enabled.
 */
async function builtinUnmanaged(effective, environmentId) {
  if (typeof effective !== "function") return false;
  let config;
  try { config = await effective(); } catch { return false; }
  const instances = config?.settings?.providerInstances;
  if (!config || config.environment?.environmentId !== environmentId || config.managedPolicy !== undefined ||
      !instances || typeof instances !== "object" || Array.isArray(instances) || instances.codex !== undefined) return false;
  const pilot = instances[instanceId];
  if (pilot !== undefined && pilot?.enabled !== false) return false;
  if (!Array.isArray(config.providers)) return false;
  const builtin = config.providers.filter(provider => provider?.instanceId === "codex");
  // T3's provider contract makes `enabled` a boolean; anything but an affirmative true refuses.
  return builtin.length === 1 && builtin[0].driver === "codex" && builtin[0].enabled === true;
}

async function localProvider(data, home, environmentId, builtinBinary, effective) {
  const userdata = join(data, "userdata");
  if ((await readFile(join(userdata, "environment-id"), "utf8")).trim() !== environmentId) return null;
  const settings = JSON.parse(await readFile(join(userdata, "settings.json"), "utf8"));
  const provider = settings.providerInstances?.[instanceId];
  let binaryPath;
  if (provider && provider.enabled !== false) {
    const config = provider.config;
    // Match the installed pilot's native binary and authentication context.
    // Launch arguments, environment overrides and alternate homes need separate qualification.
    if (provider.driver !== "codex" || provider.environment ||
        !config || Object.keys(config).some(key => key !== "binaryPath") ||
        typeof config.binaryPath !== "string" || !isAbsolute(config.binaryPath)) return null;
    binaryPath = config.binaryPath;
  } else {
    // The pilot instance is absent or retired: read the built-in Codex provider's account.
    // T3 resolves that binary from its own PATH, so the operator names it (DESK_CODEX_CREDITS_BINARY).
    // A settings override of the built-in provider needs separate qualification.
    if (typeof builtinBinary !== "string" || !isAbsolute(builtinBinary) ||
        settings.providerInstances?.codex !== undefined || settings.providers?.codex !== undefined) return null;
    // The settings file never holds an administrator's managed policy, which T3 lays over its
    // effective settings and which can pin the built-in provider to another profile. Qualify
    // against what T3 itself reports, and refuse whenever that cannot be shown to match.
    if (!await builtinUnmanaged(effective, environmentId)) return null;
    binaryPath = builtinBinary;
  }
  const config = { binaryPath };
  const profile = await realpath(home);
  const auth = await realpath(join(profile, "auth.json"));
  // The probe uses file-backed auth. Stat only, with no credential or account-id reads.
  const identity = await stat(auth, { bigint: true });
  if (!identity.isFile()) return null;
  const generation = [identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.ctimeNs].map(String);
  return { binary: config.binaryPath, profile,
    key: JSON.stringify([environmentId, config.binaryPath, profile, auth, ...generation]) };
}

export function cachedCodexCreditBalance({ env = process.env, read = readCodexCreditBalance, now = Date.now } = {}) {
  const data = env.DESK_CODEX_CREDITS_T3_DATA, home = env.DESK_CODEX_CREDITS_HOME;
  const builtinBinary = env.DESK_CODEX_CREDITS_BINARY;
  let cache;
  return async (environmentId, verifyOwner, effective) => {
    if (!data || !home) return { state: "not-configured" };
    if (!isAbsolute(data) || !isAbsolute(home)) return { state: "scope-unverified" };
    const provider = await localProvider(data, home, environmentId, builtinBinary, effective).catch(() => null);
    if (!provider) {
      cache = undefined;
      return { state: "scope-unverified" };
    }
    if (cache?.key !== provider.key) cache = { key: provider.key };
    const entry = cache;
    if (!entry.pending && !(entry.result && now() < entry.expiresAt)) {
      entry.pending = (async () => {
        let result;
        try {
          result = await read(provider.binary, provider.profile);
          const observedAt = new Date(now()).toISOString();
          entry.lastObserved = ["balance", "unlimited"].includes(result.state) ? observedAt : null;
          result = { ...result, observedAt };
        } catch {
          result = entry.lastObserved ? { state: "stale", observedAt: entry.lastObserved } : { state: "error" };
        }
        entry.expiresAt = now() + freshnessMs;
        entry.result = { ...result, validUntil: new Date(entry.expiresAt).toISOString() };
        return entry.result;
      })().finally(() => { entry.pending = null; });
    }
    const result = await (entry.pending ?? entry.result);
    await verifyOwner?.();
    const current = await localProvider(data, home, environmentId, builtinBinary, effective).catch(() => null);
    if (current?.key !== entry.key) {
      if (cache === entry) cache = undefined;
      return { state: "scope-unverified" };
    }
    return result;
  };
}
