import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { createFixtureCodexNativeEgress } from "../../lib/gomodel-egress-relay.mjs";

const target = new URL("../../scripts/gomodel-codex-native-enrollment.mjs", import.meta.url);
const port = Number(process.env.CODEX_FIXTURE_TLS_PORT);
const ca = process.env.CODEX_FIXTURE_TLS_CA;
assert.ok(process.argv[1] === fileURLToPath(target) && process.argv[2] === "start" && port > 0 && ca);

export { chatgptCodexOrigin, codexResponsesPath } from "../../lib/gomodel-egress-relay.mjs";
export function createCodexNativeEgress(model) {
  return createFixtureCodexNativeEgress({ port, ca: readFileSync(ca) }, model);
}

const loader = `
  export function resolve(specifier, context, next) {
    if (context.parentURL === ${JSON.stringify(target.href)} && specifier === "../lib/gomodel-egress-relay.mjs") {
      return { url: ${JSON.stringify(import.meta.url)}, shortCircuit: true };
    }
    return next(specifier, context);
  }
`;
register("data:text/javascript," + encodeURIComponent(loader), import.meta.url);
