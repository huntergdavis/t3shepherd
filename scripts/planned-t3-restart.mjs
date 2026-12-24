#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeThreads, exitCodes, runPlannedRestart } from "../lib/planned-t3-restart.mjs";
import {
  readDescriptorVersion, readHelperStates, readRunningTurns, restartT3, resolveVpThread, runSwitchCheck,
  saveRunRecord, sendToThread, t3UnitFailed,
} from "../lib/planned-t3-restart-host.mjs";

// Planned T3 restart (#594, part of #576). Runs OUTSIDE T3, from the systemd user timer.
//   node scripts/planned-t3-restart.mjs          restart (timer path)
//   node scripts/planned-t3-restart.mjs --check  read-only: print running turns and the Switch state
// Silent on success. On failure it prints one line to stderr and exits non-zero:
//   1 restart failed, 2 not configured, 3 health failed, 4 helper did not reconnect,
//   5 VP message failed, 6 VP thread not resolved.
// It sends exactly one message to the VP thread per run. Settings come from the unit's
// environment file; only the keys below are read, and the environment is never printed.

const here = dirname(fileURLToPath(import.meta.url));

export function plannedRestartConfig(env) {
  const home = env.HOME || homedir();
  const config = {
    switchCheck: env.T3_RESTART_SWITCH_CHECK,
    t3Home: env.T3_RESTART_T3_HOME || join(home, ".local/share/t3shepard/t3"),
    deskData: env.T3_RESTART_DESK_DATA || join(home, ".local/share/t3shepard/desk"),
    descriptorUrl: env.T3_RESTART_DESCRIPTOR_URL || "http://127.0.0.1:3773/.well-known/t3/environment",
    cli: env.T3_RESTART_CLI || join(home, ".local/bin/t3"),
    cliHome: env.T3_RESTART_CLI_HOME || undefined,
    stateDir: env.T3_RESTART_STATE_DIR || join(home, ".local/state/t3shepherd/planned-restart"),
    teamScript: join(here, "team-mcp.mjs"),
  };
  const missing = [];
  if (!config.switchCheck || !isAbsolute(config.switchCheck)) missing.push("T3_RESTART_SWITCH_CHECK (absolute path of the read-only Switch probe)");
  for (const key of ["t3Home", "deskData", "cli", "stateDir"]) if (!isAbsolute(config[key])) missing.push(key + " must be absolute");
  if (config.cliHome && !isAbsolute(config.cliHome)) missing.push("T3_RESTART_CLI_HOME must be absolute");
  return { config, missing };
}

export async function main(args, env = process.env, dependencies = {}) {
  if (args.includes("--help") || args.some(arg => arg !== "--check")) {
    console.log("Usage: node scripts/planned-t3-restart.mjs [--check]");
    return args.includes("--help") ? 0 : 2;
  }
  const { config, missing } = plannedRestartConfig(env);
  if (missing.length) {
    console.error("planned-t3-restart: not configured: " + missing.join("; "));
    return exitCodes.notConfigured;
  }
  const host = {
    readRunning: () => readRunningTurns(config.t3Home),
    readSwitch: () => runSwitchCheck(config.switchCheck),
    ...dependencies,
  };
  if (args.includes("--check")) {
    const turns = await Promise.resolve().then(host.readRunning).then(value => ({ value }), () => ({ value: null }));
    const switchState = await Promise.resolve().then(host.readSwitch).catch(() => "unknown");
    console.log("Running turns: " + (turns.value ? (turns.value.length ? turns.value.length + ": " + describeThreads(turns.value) : "none") : "unknown"));
    console.log("Switch: " + switchState);
    return turns.value && !turns.value.length && switchState === "detached" ? 0 : 1;
  }
  const outcome = await runPlannedRestart({
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    readVersion: () => readDescriptorVersion(config.descriptorUrl),
    restart: () => restartT3(),
    unitFailed: () => t3UnitFailed(),
    helperStates: since => readHelperStates(config.deskData, since),
    resolveVp: () => resolveVpThread({ script: config.teamScript, deskData: config.deskData }),
    send: (thread, message) => sendToThread({ cli: config.cli, home: config.cliHome }, thread, message),
    saveRecord: record => saveRunRecord(config.stateDir, record),
    ...host,
  });
  if (outcome.code !== exitCodes.ok) console.error("planned-t3-restart: " + outcome.result.outcome);
  return outcome.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2));
