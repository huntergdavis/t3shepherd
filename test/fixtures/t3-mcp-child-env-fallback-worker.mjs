import assert from "node:assert/strict";
import { createFilteredUserBashOperations } from "../../lib/t3-mcp-child-env.mjs";

let observed;
const operations = createFilteredUserBashOperations({
  async exec(command, cwd, options) {
    observed = {
      command,
      cwd,
      targetPresent: Object.hasOwn(options.env, "T3_MCP_BEARER_TOKEN"),
      keep: options.env.T3_MCP_FILTER_FIXTURE_KEEP,
      hasOnData: typeof options.onData === "function",
    };
    return { exitCode: 0 };
  },
});
await operations.exec("command", "/cwd", { onData() {}, signal: undefined });
assert.deepEqual(observed, {
  command: "command",
  cwd: "/cwd",
  targetPresent: false,
  keep: "kept",
  hasOnData: true,
});
process.stdout.write(JSON.stringify({ passed: true }) + "\n");
