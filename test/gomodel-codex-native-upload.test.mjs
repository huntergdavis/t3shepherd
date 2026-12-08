import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { openAcknowledgementDirectory } from "../lib/gomodel-codex-operator.mjs";
import { stageNativeCodexUpload } from "../scripts/gomodel-codex-native-upload.mjs";

test("native upload validates split JSON and only normalizes the scoped members", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-upload-"));
  const directory = await openAcknowledgementDirectory(root);
  t.after(async () => { await directory.close(); await rm(root, { recursive: true, force: true }); });
  const model = "gpt-6.2-sol";
  const input = '{"\\u006dodel":{"old":null},"stream":false,"store":true,' +
    '"input":[{"conversation":"quoted ]}, 🐑","escaped":"a\\"b\\\\c","n":-0.25e+12}],"marker":false,' +
    JSON.stringify("long-key".repeat(50)) + ':null,"store":false,"stream":true,"model":"gpt-6.2-sol"}';
  const stage = json => {
    const bytes = Buffer.from(json);
    return stageNativeCodexUpload(Readable.from(Array.from(bytes, byte => Buffer.from([byte]))),
      directory, model, new AbortController().signal);
  };
  const upload = await stage(input);
  try {
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(JSON.parse((await upload.read(0)).toString()), JSON.parse(input));
  } finally { await upload.close(); }
  for (const bad of [
    '{"model":"gpt-6.2-sol","stream":true,"store":true}',
    '{"model":"gpt-6.2-sol","stream":true,"store":false,"\\u0063onversation":null}',
    '{"model":"gpt-6.2-sol","stream":true,"store":false,"previous_response_id":null}',
    '{"model":"gpt-6.2-sol","stream":true,"store":false,"input":[1,]}',
    '{"model":"gpt-6.2-sol","stream":true,"store":false,"input":1e}',
    input + "{}",
  ]) {
    await assert.rejects(stage(bad), /Native Codex request refused/);
    assert.deepEqual(await readdir(root), []);
  }
});
