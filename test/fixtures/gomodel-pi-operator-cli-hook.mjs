import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const cli = new URL("../../scripts/gomodel-pi-stage.mjs", import.meta.url);
const relay = new URL("../../lib/gomodel-egress-relay.mjs", import.meta.url);
const runtime = new URL("../../scripts/gomodel-pi-runtime.mjs", import.meta.url);
const gate = new URL("../../lib/gomodel-pi-stage-relay.mjs", import.meta.url);
const trace = process.env.PI_OPERATOR_GATE_TRACE;
const port = Number(process.env.PI_OPERATOR_TLS_PORT);
const ca = process.env.PI_OPERATOR_TLS_CERT;
if (process.argv[1] !== fileURLToPath(cli) || !Number.isInteger(port) || !ca) throw new Error("fixture-only hook");
registerHooks({
  resolve(specifier, context, next) {
    if (trace && context.parentURL === runtime.href && specifier === "../lib/gomodel-pi-stage-relay.mjs") {
      const source = `
        import { appendFileSync } from "node:fs";
        import { isDeepStrictEqual } from "node:util";
        import { createPiStageRelay as create } from ${JSON.stringify(gate.href)};
        export function createPiStageRelay(options) {
          const runtime = create(options);
          let original;
          return { ...runtime,
            grant(wire, permit) { original = JSON.parse(wire); runtime.grant(wire, permit); },
            async forward(op, input, signal) {
              try { return await runtime.forward(op, input, signal); }
              catch (error) {
                const received = JSON.parse(input.body);
                const diff = Object.keys({ ...original, ...received }).filter(key => !isDeepStrictEqual(original?.[key], received[key]));
                appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ diff, gate: runtime.evidence() }) + "\\n", { mode: 0o600 });
                throw error;
              }
            },
          };
        }`;
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }
    if (context.parentURL !== cli.href || specifier !== "../lib/gomodel-egress-relay.mjs") return next(specifier, context);
    const source = `
      import { readFileSync } from "node:fs";
      import { createFixturePiStageEgress, validatePiStageTarget } from ${JSON.stringify(relay.href)};
      export { validatePiStageTarget };
      export function createPiStageEgress(credential, target, uploadBytes) {
        validatePiStageTarget(target);
        return createFixturePiStageEgress({ credential, port: ${port}, ca: readFileSync(${JSON.stringify(ca)}),
          idleMs: 20000, uploadBytes }, target.model);
      }`;
    return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
  },
});
