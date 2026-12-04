// Fixture-only import redirection. The production launcher bytes, worker,
// approval checks and binding are executed unchanged.
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const cli = new URL("../../scripts/gomodel-claude-stage.mjs", import.meta.url).href;
const relay = new URL("../../lib/gomodel-egress-relay.mjs", import.meta.url).href;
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
       export const createClaudeStageEgress = (credential, model) =>
         createFixtureClaudeStageEgress({ credential, model, port: ${port},
           ca: readFileSync(${JSON.stringify(cert)}), idleMs: 15000 });`);
    return next(specifier, context);
  },
});
