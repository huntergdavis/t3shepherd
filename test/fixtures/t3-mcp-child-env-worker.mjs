import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const [root, agentDir, piPackage, shellPath, mode = "active"] = process.argv.slice(2);
const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} = await import(pathToFileURL(piPackage).href);

const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir });
await resourceLoader.reload();
const settingsManager = SettingsManager.create(root, agentDir);
settingsManager.applyOverrides({
  defaultTools: mode === "active" ? ["bash"] : ["read"],
  shellPath,
  shellCommandPrefix: "export PI_FILTER_PREFIX_MARKER=prefix",
});
const { session } = await createAgentSession({
  resourceLoader,
  settingsManager,
  sessionManager: SessionManager.inMemory(root),
});
await session.bindExtensions({});

try {
  if (mode === "reduced") {
    assert.equal(session.getActiveToolNames().includes("bash"), false);
    process.stdout.write(JSON.stringify({ reduced: true }) + "\n");
  } else {
  const probe = `const {spawnSync}=require("node:child_process");const child=spawnSync(process.execPath,["-e","process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP,override:process.env.COMMAND_OVERRIDE||null,shell:process.env.PI_FILTER_SHELL_MARKER,prefix:process.env.PI_FILTER_PREFIX_MARKER,path:(process.env.PATH||'').split(':').filter(Boolean).length}))"],{encoding:"utf8"});process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP,shell:process.env.PI_FILTER_SHELL_MARKER,prefix:process.env.PI_FILTER_PREFIX_MARKER,path:(process.env.PATH||'').split(':').filter(Boolean).length,descendant:JSON.parse(child.stdout)}));`;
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
    token: false, keep: "kept", shell: "custom", prefix: "prefix", path: 3,
    descendant: { token: false, keep: "kept", override: "local", shell: "custom", prefix: "prefix", path: 3 },
  });

  const userBash = await session.extensionRunner.emitUserBash({
    type: "user_bash", command: "fixture", excludeFromContext: false, cwd: root,
  });
  assert.ok(userBash?.operations);
  const userResult = await session.executeBash(
    `${JSON.stringify(process.execPath)} -e ${JSON.stringify(probe)}`,
    undefined,
    { operations: userBash.operations, excludeFromContext: false },
  );
  assert.equal(userResult.exitCode, 0);
  assert.deepEqual(JSON.parse(userResult.output), {
    token: false, keep: "kept", shell: "custom", prefix: "prefix", path: 3,
    descendant: { token: false, keep: "kept", override: null, shell: "custom", prefix: "prefix", path: 3 },
  });
  assert.equal(process.env.T3_MCP_BEARER_TOKEN, "made-up-t3-bearer-sentinel-574");
  process.stdout.write(JSON.stringify({ bash: true, userBash: true, parent: true }) + "\n");
  }
} finally {
  session.dispose();
}
