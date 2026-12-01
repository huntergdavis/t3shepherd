import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

function isQualifiedVersion(version) {
  const match = version.match(/^1\.5\.([1-9]\d{1,5})$/);
  return Boolean(match && Number(match[1]) >= 18);
}
const unavailable = { state: "unavailable" };
const checking = { state: "checking" };
const nativeCommandTimeoutMs = 17_000;
const cacheTtlMs = 60_000;
const buckets = new Map([["weekly", "gemini-weekly"], ["5h", "gemini-5h"]]);

function run(binary, args, env, cwd, timeout, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { env, cwd, timeout, signal, maxBuffer: 32 * 1024, killSignal: "SIGKILL" },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

function commandData(stdout, name) {
  const result = JSON.parse(stdout);
  if (result?.status !== "SUCCESS" || result.num_turns !== 0 || result.command?.name !== name)
    throw new Error("Antigravity did not return a read-only command result.");
  return result.command.data;
}

function resetTime(value) {
  const match = typeof value === "string" &&
    value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/);
  if (!match) return null;
  const local = match[1];
  // Check the calendar fields before applying the offset, which can legitimately change the date.
  const wallTime = Date.parse(local + "Z");
  if (!Number.isFinite(wallTime) || new Date(wallTime).toISOString().slice(0, 19) !== local) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

function quota(data) {
  const groups = data?.groups?.filter(group => group.name === "Gemini Models");
  if (groups?.length !== 1 || !Array.isArray(groups[0].buckets)) return unavailable;
  const windows = [];
  for (const [window, id] of buckets) {
    const matches = groups[0].buckets.filter(bucket => bucket.id === id && bucket.window === window);
    if (matches.length !== 1) continue;
    const bucket = matches[0];
    const fraction = bucket.remaining_fraction;
    if (bucket.disabled || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
    windows.push({ window, remainingFraction: fraction, resetsAt: resetTime(bucket.reset_time) });
  }
  return windows.length ? { state: "reported", windows } : unavailable;
}

function credits(data) {
  return Number.isSafeInteger(data?.remaining_credits) && data.remaining_credits >= 0
    ? { state: "reported", balance: data.remaining_credits } : unavailable;
}

export function cachedAntigravityQuota({ env = process.env, cwd, now = Date.now, signal } = {}) {
  const binary = env.DESK_ANTIGRAVITY_CLI, environment = env.DESK_ANTIGRAVITY_ENVIRONMENT_ID;
  const nativeEnv = { HOME: env.HOME, PATH: "/usr/bin:/bin", BROWSER: "/bin/false", LANG: "C" };
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"])
    if (env[key]) nativeEnv[key] = env[key];
  let cached, pending, expiresAt;
  async function read() {
    try {
      const version = (await run(binary, ["--version"], nativeEnv, cwd, 5000, signal)).trim();
      if (!isQualifiedVersion(version))
        return { state: "unsupported-version" };
    } catch {
      return unavailable;
    }
    async function observe(name, parse) {
      try {
        const stdout = await run(binary, ["--print", "/" + name, "--output-format", "json", "--print-timeout", "15s"],
          nativeEnv, cwd, nativeCommandTimeoutMs, signal);
        const result = parse(commandData(stdout, name));
        return result.state === "reported" ? { ...result, checkedAt: new Date(now()).toISOString() } : result;
      } catch {
        return unavailable;
      }
    }
    const [usage, aiCredits] = await Promise.all([observe("usage", quota), observe("credits", credits)]);
    return { state: "checked", quota: usage, aiCredits };
  }
  return async environmentId => {
    if (!binary || !environment) return { state: "not-configured" };
    if (environmentId !== environment || !isAbsolute(binary) || !isAbsolute(nativeEnv.HOME || "") || !isAbsolute(cwd || ""))
      return { state: "scope-unverified" };
    // This signal belongs to the reader, not to an individual browser request.
    if (signal?.aborted) return unavailable;
    if (!pending && (!cached || now() >= expiresAt)) {
      pending = read().then(result => {
        if (signal?.aborted) return;
        cached = result;
        expiresAt = now() + cacheTtlMs;
      }).finally(() => { pending = undefined; });
    }
    if (pending) return cached ? { ...cached, refreshing: true } : checking;
    return cached;
  };
}
