// Fixture-only import redirection. The production launcher bytes, worker,
// approval checks and binding are executed unchanged.
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const cli = new URL("../../scripts/gomodel-claude-stage.mjs", import.meta.url).href;
const relay = new URL("../../lib/gomodel-egress-relay.mjs", import.meta.url).href;
const runtime = new URL("../../scripts/gomodel-claude-runtime.mjs", import.meta.url).href;
const home = process.env.CLAUDE_SITE_FIXTURE_HOME;
const cert = process.env.CLAUDE_SITE_FIXTURE_CERT;
const port = Number(process.env.CLAUDE_SITE_FIXTURE_PORT);
if (!home || !cert || !Number.isInteger(port) || fileURLToPath(cli) !== process.argv[1]) throw Error("fixture-only hook");

const data = source => ({ url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === cli && specifier === "node:os") return data(
      `export const hostname = () => "cell";
       export const userInfo = () => ({ username: "hunter", uid: process.getuid(), homedir: ${JSON.stringify(home)} });`);
    if (context.parentURL === cli && specifier === "../lib/gomodel-egress-relay.mjs") return data(
      `import { readFileSync } from "node:fs";
       import { createFixtureClaudeStageEgress } from ${JSON.stringify(relay)};
       export const createClaudeStageEgress = (credential, model, authMode) =>
         createFixtureClaudeStageEgress({ credential, model, authMode, port: ${port},
           ca: readFileSync(${JSON.stringify(cert)}), idleMs: 15000 });`);
    if (context.parentURL === cli && specifier === "./gomodel-claude-runtime.mjs") return data(
      `import { appendFile } from "node:fs/promises";
       import { createClaudeRuntime as nativeRuntime } from ${JSON.stringify(runtime)};
       export { readClaudeCredential } from ${JSON.stringify(runtime)};
       export function createClaudeRuntime(...args) {
         const operations = nativeRuntime(...args);
         return Object.fromEntries(Object.entries(operations).map(([phase, operation]) => [phase, async (...inputs) => {
           try { return await operation(...inputs); }
           catch (error) {
             await appendFile(${JSON.stringify(home + "/supervisor-failures.jsonl")}, JSON.stringify({
               phase, code: error.code, signal: error.signal, frames: String(error.stack).split("\\n")
                 .filter(line => line.includes("gomodel-claude-runtime.mjs")),
             }) + "\\n", { mode: 0o600 });
             throw error;
           }
         }]));
       }`);
    return next(specifier, context);
  },
});
