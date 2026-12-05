import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFixtureT3 } from "./fixtures/t3-pi-fixture-server.mjs";

async function seedOptions(t, serve) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-seed-readiness-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = join(cwd, "fake-t3.mjs");
  await writeFile(bin, `#!${process.execPath}
import { createServer } from "node:http";
if (process.argv[2] === "auth") {
  console.log("synthetic-token");
} else {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  ${serve}
}
`, { mode: 0o700 });
  return { bin, base: cwd, cwd, env: {}, discoveryTimeout: 10_000 };
}

test("Pi seed timeout records the last HTTP outcome and process state before shutdown", async t => {
  const options = await seedOptions(t, `
    createServer((_req, res) => {
      res.writeHead(503, { "x-fixture": "synthetic-header" });
      res.end("synthetic-body");
    }).listen(port, "127.0.0.1");
  `);
  const fetchEnvironment = globalThis.fetch;
  const now = performance.now.bind(performance);
  let deadlineOffset = 0;
  t.mock.method(performance, "now", () => now() + deadlineOffset);
  t.mock.method(globalThis, "fetch", async (...args) => {
    const response = await fetchEnvironment(...args);
    // Expire the fixture clock only after the real loopback response arrives.
    if (response.status === 503) deadlineOffset = options.discoveryTimeout;
    return response;
  });
  await assert.rejects(startFixtureT3({ ...options, discoveryDiagnostics: true }), {
    message: /^Disposable T3 environment discovery failed \(elapsedMs=\d+, readiness=http-error, httpStatus=503, exitCode=null, signal=null\)$/,
  });
});

test("Pi seed reports a child exit using only bounded fields", async t => {
  const options = await seedOptions(t, 'console.error("synthetic-stderr"); process.exit(17);');
  await assert.rejects(startFixtureT3({ ...options, discoveryDiagnostics: true }), {
    message: /^Disposable T3 environment discovery failed \(elapsedMs=\d+, readiness=(unprobed|no-response), httpStatus=null, exitCode=17, signal=null\)$/,
  });
  await assert.rejects(startFixtureT3(options), { message: /^Disposable T3 environment discovery: Disposable T3 is running\n/ });
});
