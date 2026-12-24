import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const [root, agentDir, piPackage] = process.argv.slice(2);
const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} = await import(pathToFileURL(piPackage).href);

const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir });
await resourceLoader.reload();
const settingsManager = SettingsManager.create(root, agentDir);
settingsManager.applyOverrides({ defaultTools: ["bash"] });
const { session } = await createAgentSession({
  resourceLoader,
  settingsManager,
  sessionManager: SessionManager.inMemory(root),
});
await session.bindExtensions({});

try {
  const probe = `const {spawnSync}=require("node:child_process");const child=spawnSync(process.execPath,["-e","process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP,override:process.env.COMMAND_OVERRIDE||null}))"],{encoding:"utf8"});process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP,descendant:JSON.parse(child.stdout)}));`;
  const bash = session.getToolDefinition("bash");
  assert.ok(bash);
  const result = await bash.execute("fixture", {
    command: `COMMAND_OVERRIDE=local ${JSON.stringify(process.execPath)} -e ${JSON.stringify(probe)}`,
    timeout: 5,
  }, undefined, undefined, {
    cwd: root,
    model: undefined,
    thinkingLevel: undefined,
    sessionManager: session.sessionManager,
  });
  assert.equal(result.structuredContent.exit_code, 0, result.structuredContent.output);
  assert.deepEqual(JSON.parse(result.structuredContent.output), {
    token: false, keep: "kept", descendant: { token: false, keep: "kept", override: "local" },
  });

  const userBash = await session.extensionRunner.emitUserBash({
    type: "user_bash", command: "fixture", excludeFromContext: false, cwd: root,
  });
  assert.ok(userBash?.operations);
  let output = "";
  const userResult = await userBash.operations.exec(
    `${JSON.stringify(process.execPath)} -e ${JSON.stringify(probe)}`,
    root,
    { onData: chunk => { output += chunk.toString("utf8"); } },
  );
  assert.equal(userResult.exitCode, 0);
  assert.deepEqual(JSON.parse(output), {
    token: false, keep: "kept", descendant: { token: false, keep: "kept", override: null },
  });
  assert.equal(process.env.T3_MCP_BEARER_TOKEN, "made-up-t3-bearer-sentinel-574");
  process.stdout.write(JSON.stringify({ bash: true, userBash: true, parent: true }) + "\n");
} finally {
  session.dispose();
}
