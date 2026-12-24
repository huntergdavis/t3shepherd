import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createFilteredUserBashOperations, omitT3McpBearer } from "../../lib/t3-mcp-child-env.mjs";

const [root, piPackage] = process.argv.slice(2);
const { createBashTool, createLocalBashOperations } = await import(pathToFileURL(piPackage).href);
const probe = `const {spawnSync}=require("node:child_process");const child=spawnSync(process.execPath,["-e","process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP,override:process.env.COMMAND_OVERRIDE||null}))"],{encoding:"utf8"});process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP,descendant:JSON.parse(child.stdout)}));`;

const tool = createBashTool(root, { spawnHook: context => ({ ...context, env: omitT3McpBearer(context.env) }) });
const command = `COMMAND_OVERRIDE=local ${JSON.stringify(process.execPath)} -e ${JSON.stringify(probe)}`;
const bash = await tool.execute("fixture", { command, timeout: 5 }, undefined, undefined, {
  cwd: root,
  model: undefined,
  thinkingLevel: undefined,
  sessionManager: { getSessionId: () => "synthetic", getSessionFile: () => undefined },
});
assert.equal(bash.structuredContent.exit_code, 0, bash.structuredContent.output);
assert.deepEqual(JSON.parse(bash.structuredContent.output), {
  token: false, keep: "kept", descendant: { token: false, keep: "kept", override: "local" },
});
assert.equal(process.env.T3_MCP_BEARER_TOKEN, "made-up-t3-bearer-sentinel-574");

const operations = createFilteredUserBashOperations(createLocalBashOperations());
let output = "";
const user = await operations.exec(`${JSON.stringify(process.execPath)} -e ${JSON.stringify(probe)}`, root, {
  env: process.env,
  timeout: 5,
  onData: chunk => { output += chunk.toString("utf8"); },
});
assert.equal(user.exitCode, 0);
assert.deepEqual(JSON.parse(output), {
  token: false, keep: "kept", descendant: { token: false, keep: "kept", override: null },
});
process.stdout.write(JSON.stringify({ bash: true, userBash: true, parent: true }) + "\n");
