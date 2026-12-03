#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runCodexExpiryMonitor } from "../lib/gomodel-codex-sync.mjs";

function usage() {
  process.stderr.write("Usage: gomodel-codex-sync --auth-file ABSOLUTE_PATH --status-dir ABSOLUTE_PATH [--force]\n");
  return 2;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { "auth-file": { type: "string" }, "status-dir": { type: "string" }, force: { type: "boolean" } },
    }));
  } catch {
    return usage();
  }

  try {
    const status = await runCodexExpiryMonitor({
      authFile: values["auth-file"], statusDir: values["status-dir"], force: values.force,
    });
    return status.status === "error" || status.status === "expired" ? 1 : 0;
  } catch (error) {
    if (error.message === "invalid_arguments") return usage();
    process.stderr.write("gomodel-codex-sync: status_write_failed\n");
    return 1;
  }
}

process.exitCode = await main();
