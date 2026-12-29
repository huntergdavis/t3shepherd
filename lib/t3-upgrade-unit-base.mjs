import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

// Parse the quoted words systemctl prints for these effective properties, not a shell.
// They are captured locally; neither the raw ExecStart nor environment is ever logged.
function words(value) {
  const result = [];
  let word = "", quote = "", escaped = false;
  for (const c of value) {
    if (escaped) { word += c; escaped = false; }
    else if (c === "\\" && quote !== "'") escaped = true;
    else if (quote) { if (c === quote) quote = ""; else word += c; }
    else if (c === '"' || c === "'") quote = c;
    else if (/\s/.test(c)) { if (word) result.push(word); word = ""; }
    else word += c;
  }
  if (escaped || quote) throw new Error("cannot parse effective T3 unit arguments");
  if (word) result.push(word);
  return result;
}

function flag(args, key) {
  const hits = [];
  for (const [i, arg] of args.entries()) {
    if (arg === key) hits.push(args[i + 1]);
    else if (arg.startsWith(key + "=")) hits.push(arg.slice(key.length + 1));
  }
  if (hits.length > 1 || (hits.length && (!hits[0] || hits[0].startsWith("--"))))
    throw new Error("ambiguous effective T3 " + key + " argument");
  return hits[0];
}

export function readUnitBinding(systemctl, { unit, home, link, descriptor, rehearsalDriver, guardScript }) {
  const keys = ["Id", "ExecStart", "Environment", "EnvironmentFiles", "PassEnvironment", "UnsetEnvironment"];
  if (guardScript) keys.push("ExecCondition");
  const r = systemctl("show", "--all", unit, ...keys.flatMap(key => ["-p", key]));
  if (r.status !== 0) throw new Error("could not read effective T3 unit properties");
  const properties = Object.fromEntries(r.stdout.trimEnd().split("\n").map(line => {
    const i = line.indexOf("=");
    return [line.slice(0, i), line.slice(i + 1)];
  }));
  // systemctl omits the structured EnvironmentFiles property when its list is empty.
  // A guard is required on strict activation paths: an omitted ExecCondition means
  // the guard is not installed, not a generic incomplete unit.
  if (properties.Id !== unit || keys.some(key => key !== "EnvironmentFiles" && !(guardScript && key === "ExecCondition") && !Object.hasOwn(properties, key)))
    throw new Error("incomplete or wrong effective T3 unit");
  const guarded = new Set(["T3CODE_HOME", "T3CODE_HOST", "T3CODE_PORT", "T3CODE_MODE", "T3CODE_BOOTSTRAP_FD"]);
  const name = assignment => assignment.split("=", 1)[0];
  if (properties.EnvironmentFiles?.trim() || [properties.PassEnvironment, properties.UnsetEnvironment].some(value => words(value).some(v => guarded.has(name(v)))))
    throw new Error("T3 unit must not load or override its startup path from a secondary environment source");
  const selected = new Map();
  for (const assignment of words(properties.Environment)) {
    const key = name(assignment);
    if (!guarded.has(key)) continue;
    if (!assignment.includes("=") || selected.has(key)) throw new Error("ambiguous effective T3 startup configuration");
    selected.set(key, assignment.slice(key.length + 1));
  }
  const commands = [...properties.ExecStart.matchAll(/\{\s*path=([^;]+);\s*argv\[\]=([^;]+);/g)];
  if (commands.length !== 1) throw new Error("cannot identify exactly one effective T3 ExecStart");
  const [, rawPath, rawArgv] = commands[0];
  const path = rawPath.trim(), argv = words(rawArgv.trim());
  let args;
  if (rehearsalDriver) {
    if (path !== "/usr/bin/python3" || argv[0] !== path || argv[1] !== rehearsalDriver || argv[2] !== "serve" || argv[3] !== dirname(home))
      throw new Error("unexpected disposable T3 ExecStart");
    args = argv.slice(4);
  } else {
    if (path !== link || argv[0] !== path || argv[1] !== "serve") throw new Error("T3 ExecStart must use the configured binary link with serve");
    args = argv.slice(2);
  }
  if (args.includes("--") || args.some(a => a === "--bootstrap-fd" || a.startsWith("--bootstrap-fd=") || a === "--dev-url" || a.startsWith("--dev-url=")) || selected.has("T3CODE_BOOTSTRAP_FD"))
    throw new Error("bootstrap or dev overrides prevent verifying the userdata pathname");
  const baseArg = flag(args, "--base-dir"), baseEnv = selected.get("T3CODE_HOME");
  // Compare bytes, not realpaths: both versions derive the loopback-web cookie name
  // from the configured stateDir string. Never accept a physical slot pathname here.
  if ((baseArg ?? baseEnv) !== home || (baseEnv !== undefined && baseEnv !== home) || home !== join(home))
    throw new Error("T3 unit must preserve the exact configured base directory and logical userdata path");
  const url = new URL(descriptor);
  const host = flag(args, "--host") ?? selected.get("T3CODE_HOST");
  const port = flag(args, "--port") ?? selected.get("T3CODE_PORT");
  const mode = flag(args, "--mode") ?? selected.get("T3CODE_MODE") ?? "default";
  if (host !== url.hostname || port !== url.port) throw new Error("T3 unit must preserve the configured loopback origin");
  if (guardScript) {
    const raw = properties.ExecCondition;
    if (raw === undefined || raw.trim() === "") throw new Error("T3 unit is missing the required 0.1.18 trial startup guard; install the 0.1.18 ExecCondition guard before strict activation");
    const expected = realpathSync(guardScript);
    const commands = [...raw.matchAll(/\{\s*path=([^;]+);\s*argv\[\]=([^;]+);\s*ignore_errors=(no|yes)/g)];
    const suffix = rehearsalDriver ? "--rehearsal --guard-start" : "--guard-start";
    if (!commands.some(([, executable, rawArgv, ignore]) => {
      const [node, script, ...flags] = words(rawArgv);
      if (ignore !== "no" || executable.trim() !== "/usr/bin/node" || node !== "/usr/bin/node" || !script || flags.join(" ") !== suffix) return false;
      try { return realpathSync(script) === expected; } catch { return false; }
    })) throw new Error("T3 unit ExecCondition does not match the required 0.1.18 trial startup guard");
  }
  return { home, userdata: join(home, "userdata"), baseArg, baseEnv, host, port, mode };
}
