import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { codexDurablePurpose } from "../../scripts/gomodel-codex-custody.mjs";
import { serveDurableCodexAccount } from "../../scripts/gomodel-codex-durable-account.mjs";
import { readIsolatedCodexPlan } from "../../scripts/gomodel-codex-isolated-operator.mjs";
import { until } from "../../scripts/gomodel-pi-native-t3.mjs";

const [base, pin, variant] = process.argv.slice(2);
const plan = await readIsolatedCodexPlan(base, pin, codexDurablePurpose);
const exists = path => access(path).then(() => true, () => false);
try {
  let opens = 0;
  await serveDurableCodexAccount(process, plan, pin, {
    async readEgress(root) {
      return async (body, signal) => {
        const turn = ++opens;
        assert.equal(body.input, "Ordinary fixture turn " + turn);
        assert.equal(body.store, false);
        assert.equal(body.max_output_tokens, 32);
        const closed = Promise.withResolvers();
        await writeFile(join(root, "opened-" + turn), "");
        return {
          type: "text/event-stream",
          closed: closed.promise,
          cancel() {
            void exists(join(base, "codex-operator/restored.json")).then(async restored => {
              await writeFile(join(root, "transport-close-" + turn), JSON.stringify({ restored }));
              if (variant === "uncertain-close") closed.reject(new Error("fixture lacks transport exit proof"));
              else closed.resolve();
            }).catch(closed.reject);
          },
          body: (async function* () {
            yield Buffer.from('data: {"type":"response.output_text.delta","delta":"ordinary"}\n\n');
            if (variant === "uncertain-close") await delay(30_000, undefined, { signal });
            await until(async () => {
              signal.throwIfAborted();
              return exists(join(root, "release-" + turn));
            }, "synthetic release");
            const response = { id: "response-" + turn, status: "completed",
              usage: { input_tokens: 7 + turn, output_tokens: 3, total_tokens: 10 + turn },
            };
            yield Buffer.from("data: " + JSON.stringify({ type: "response.completed", response }) + "\n\n");
          })(),
        };
      };
    },
  });
} catch {
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
