import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlayRuntime, playRuntimeIdentity } from "../lib/play-runtime.mjs";

test("browser Play is off without explicit provisioning", () => {
  assert.equal(createPlayRuntime({}), null);
  assert.throws(() => createPlayRuntime({ mediaPath: "relative" }), /absolute provisioning paths/);
});

test("private media and codewheel must match the runtime identity and verified runtime files", t => {
  const folder = mkdtempSync(join(tmpdir(), "play-runtime-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const mediaPath = join(folder, "synthetic.dosz");
  const codewheelPath = join(folder, "synthetic.png");
  const dataDirectory = join(folder, "runtime");
  const media = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]);
  writeFileSync(mediaPath, media, { mode: 0o600 });
  writeFileSync(codewheelPath, Buffer.from("89504e470d0a1a0a", "hex"), { mode: 0o600 });
  mkdirSync(dataDirectory);
  writeFileSync(join(dataDirectory, "loader.js"), "wrong loader");
  const config = { mediaPath, codewheelPath, dataDirectory, saveIdentity: playRuntimeIdentity(media) };
  assert.throws(() => createPlayRuntime({ ...config, saveIdentity: "0".repeat(64) }), /does not match/);
  assert.throws(() => createPlayRuntime(config), /asset digest mismatch/);
  chmodSync(mediaPath, 0o644);
  assert.throws(() => createPlayRuntime(config), /Invalid Play runtime file/);
});
