import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const cli = new URL("../../scripts/gomodel-pi-stage.mjs", import.meta.url);
const relay = new URL("../../lib/gomodel-egress-relay.mjs", import.meta.url);
const port = Number(process.env.PI_OPERATOR_TLS_PORT);
const ca = process.env.PI_OPERATOR_TLS_CERT;
if (process.argv[1] !== fileURLToPath(cli) || !Number.isInteger(port) || !ca) throw new Error("fixture-only hook");
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== cli.href || specifier !== "../lib/gomodel-egress-relay.mjs") return next(specifier, context);
    const source = `
      import { readFileSync } from "node:fs";
      import { createFixturePiStageEgress, validatePiStageTarget } from ${JSON.stringify(relay.href)};
      export { validatePiStageTarget };
      export function createPiStageEgress(credential, target) {
        validatePiStageTarget(target);
        return createFixturePiStageEgress({ credential, port: ${port}, ca: readFileSync(${JSON.stringify(ca)}),
          idleMs: 20000 }, target.model);
      }`;
    return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
  },
});
