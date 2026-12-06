// Synthetic CLI seam. Only the outer CLI receives the fixture TLS endpoint.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const entry = new URL("../../scripts/gomodel-codex-canary.mjs", import.meta.url).href;
if (pathToFileURL(process.argv[1]).href !== entry) throw new Error("fixture-only hook");
const fixture = JSON.parse(process.env.CODEX_SHARED_FIXTURE);
const launch = new URL("../../lib/gomodel-codex-canary-launch.mjs", import.meta.url).href;
const slot = new URL("../../lib/gomodel-codex-relay-slot.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== entry) return next(specifier, context);
    let source;
    if (specifier === "node:os") source = `
      export const hostname = () => "cell";
      export const userInfo = () => ({ username: "hunter", uid: 1000, homedir: ${JSON.stringify(fixture.home)} });
    `;
    if (specifier === "../lib/gomodel-codex-canary-launch.mjs") source = `
      import { withCodexCanaryLaunch as launch } from ${JSON.stringify(launch)};
      export { confirmedCanaryApply } from ${JSON.stringify(launch)};
      export function withCodexCanaryLaunch(inputs, exercise) {
        return launch({ ...inputs, destination: ${JSON.stringify(fixture.destination)} }, exercise);
      }
    `;
    if (specifier === "../lib/gomodel-codex-relay-slot.mjs") source = `
      import { readFileSync } from "node:fs";
      import { createFixtureCodexRelaySlot } from ${JSON.stringify(slot)};
      export function createCodexCanaryRelaySlot(args) {
        return createFixtureCodexRelaySlot({ ...args, port: ${fixture.port},
          ca: readFileSync(${JSON.stringify(fixture.cert)}), idleMs: 18000,
          monitor: { authFile: args.authFile, statusDir: args.acknowledgementDir, protectedSource: true },
        });
      }
    `;
    return source ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
  },
});
