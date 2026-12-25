import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

// The read-only slash commands were first verified on 1.5.18. The CLI updates itself, so later
// 1.x releases are accepted (minor up to 4 digits, patch up to 6); commandData still requires SUCCESS, zero turns and the exact command,
// and every bucket is checked. A new major version needs a fresh look.
function isQualifiedVersion(version) {
  const match = version.match(/^1\.([1-9]\d{0,3})\.(0|[1-9]\d{0,5})$/);
  return Boolean(match) && (Number(match[1]) > 5 || (Number(match[1]) === 5 && Number(match[2]) >= 18));
}
const unavailable = { state: "unavailable" };
const checking = { state: "checking" };
const nativeCommandTimeoutMs = 50_000;
const cacheTtlMs = 60_000;
const buckets = new Map([["weekly", "gemini-weekly"], ["5h", "gemini-5h"]]);
const poolBuckets = new Map([["weekly", "3p-weekly"], ["5h", "3p-5h"]]);

function nativeEnvironment(env) {
  const nativeEnv = { HOME: env.HOME, PATH: "/usr/bin:/bin", BROWSER: "/bin/false", LANG: "C" };
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"])
    if (env[key]) nativeEnv[key] = env[key];
  return nativeEnv;
}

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

function groupWindows(data, groupName, ids) {
  const groups = data?.groups?.filter(group => group.name === groupName);
  if (groups?.length !== 1 || !Array.isArray(groups[0].buckets)) return unavailable;
  const windows = [];
  for (const [window, id] of ids) {
    const matches = groups[0].buckets.filter(bucket => bucket.id === id && bucket.window === window);
    if (matches.length !== 1) continue;
    const bucket = matches[0];
    const reported = bucket.remaining_fraction;
    if (bucket.disabled || !Number.isFinite(reported) || reported < 0 || reported > 2) continue;
    // agy 1.6.4 reports a fully-remaining bucket slightly above 1 (1.000739,
    // 1.004674) with a reset_time set. A finite fraction above 1 and up to 2
    // is clamped to 1 (nothing used); above 2, negative or not a number stays
    // unreadable.
    const fraction = Math.min(reported, 1);
    // A null/absent reset_time on a fully-remaining bucket (agy renders this as
    // "disabled" in the text /usage view) means no reset is scheduled; treat it
    // as no window for that bucket rather than misreporting an active window.
    // An exhausted or partial bucket with a null reset still reports its
    // remaining fraction with an unknown reset. Invalid (non-null) reset
    // strings also become an unknown reset (resetsAt: null) so a parse failure
    // never discards the bucket. See #441. The rule applies after the clamp,
    // so a clamped bucket with a null reset is no window either, and one with
    // a reset is a window with everything remaining.
    if (bucket.reset_time == null && fraction === 1) continue;
    windows.push({ window, remainingFraction: fraction, resetsAt: resetTime(bucket.reset_time) });
  }
  // A bucket whose remaining_fraction is unreadable or whose pool is disabled
  // contributes no usable window, but the group itself was checked. Return the
  // group as reported with its usable windows (possibly none) rather than
  // unavailable, so the pacing report treats a fully-disabled pool as unknown
  // (distinct from zero) instead of rejecting the whole Antigravity reading.
  return { state: "reported", windows };
}

function quota(data) {
  return groupWindows(data, "Gemini Models", buckets);
}

function credits(data) {
  return Number.isSafeInteger(data?.remaining_credits) && data.remaining_credits >= 0
    ? { state: "reported", balance: data.remaining_credits } : unavailable;
}

// One-shot read-only /usage observation for the pacing report: the Gemini
// windows plus the separate shared Claude/GPT pool (3p-* buckets). Same
// version and scope checks as the cached desk reader; no cache, no credits.
export async function readAntigravityUsage({ env = process.env, cwd, signal, now = Date.now } = {}) {
  const binary = env.DESK_ANTIGRAVITY_CLI;
  const nativeEnv = nativeEnvironment(env);
  if (!binary || !isAbsolute(binary) || !isAbsolute(nativeEnv.HOME || "") || !isAbsolute(cwd || ""))
    return { state: "not-configured" };
  try {
    const version = (await run(binary, ["--version"], nativeEnv, cwd, 5000, signal)).trim();
    if (!isQualifiedVersion(version)) return { state: "unsupported-version" };
  } catch {
    return unavailable;
  }
  try {
    const stdout = await run(binary, ["--print", "/usage", "--output-format", "json", "--print-timeout", "45s"],
      nativeEnv, cwd, nativeCommandTimeoutMs, signal);
    const data = commandData(stdout, "usage");
    return {
      state: "checked", checkedAt: new Date(now()).toISOString(),
      gemini: quota(data), claudeGpt: groupWindows(data, "Claude and GPT models", poolBuckets),
    };
  } catch {
    return unavailable;
  }
}

export function cachedAntigravityQuota({ env = process.env, cwd, now = Date.now, signal } = {}) {
  const binary = env.DESK_ANTIGRAVITY_CLI, environment = env.DESK_ANTIGRAVITY_ENVIRONMENT_ID;
  const nativeEnv = nativeEnvironment(env);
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
        const stdout = await run(binary, ["--print", "/" + name, "--output-format", "json", "--print-timeout", "45s"],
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
