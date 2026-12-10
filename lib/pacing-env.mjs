import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Shared pacing environment (#420). The pacing CLI, route-task (the #400
// recommender used at dispatch), the alarm and the desk route all read
// provider usage; before #420 only the desk service had Antigravity set, so the
// CLI and coordinators never saw either Antigravity pool. One operator file now
// supplies the same settings to every reader:
//
//   ~/.config/t3shepherd/provider-pacing.env   (or PROVIDER_PACING_ENV_FILE)
//
// Only the keys below are read, as plain KEY=VALUE lines. Values already in the
// process environment win. The file holds paths and IDs, never credentials.

export const pacingEnvKeys = Object.freeze([
  "DESK_ANTIGRAVITY_CLI",
  "DESK_ANTIGRAVITY_ENVIRONMENT_ID",
  "PACING_CLAUDE_CLI",
  "PI_CODING_AGENT_DIR",
  "CODEX_HOME",
  "PROVIDER_PACING_ALARM_THREAD",
  "PROVIDER_PACING_ALARM_STATE",
  "PROVIDER_PACING_T3_CLI",
  "PROVIDER_PACING_T3_HOME",
  "PROVIDER_PACING_GATEWAY_UNIT",
  "PROVIDER_PACING_REFUSALS",
]);

export function pacingEnvFile(env = process.env) {
  if (env.PROVIDER_PACING_ENV_FILE) return env.PROVIDER_PACING_ENV_FILE;
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "t3shepherd", "provider-pacing.env");
}

export function parsePacingEnv(text) {
  const values = {};
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match || !pacingEnvKeys.includes(match[1])) continue;
    let value = match[2].trim();
    if (/^"[^"]*"$|^'[^']*'$/.test(value)) value = value.slice(1, -1);
    if (value) values[match[1]] = value;
  }
  return values;
}

// Returns a new environment: the file's allowed keys under the process values.
export function loadPacingEnv(env = process.env, { read = readFileSync } = {}) {
  const file = pacingEnvFile(env);
  if (!isAbsolute(file)) return { ...env };
  let values = {};
  try {
    values = parsePacingEnv(read(file, "utf8"));
  } catch {
    // A missing file leaves the process environment unchanged.
  }
  const merged = { ...env };
  for (const [key, value] of Object.entries(values)) if (!merged[key]) merged[key] = value;
  return merged;
}
