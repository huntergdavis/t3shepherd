import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startNativePiT3 } from "../scripts/gomodel-pi-native-t3.mjs";

test("disposable T3 opens RPC on the same loopback origin that issued its ticket", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-native-rpc-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = join(cwd, "native-fixture.mjs");
  const webSocketFixture = new URL("./fixtures/bound-websocket.mjs", import.meta.url).href;
  await writeFile(bin, `#!${process.execPath}
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { installBoundWebSocket } from ${JSON.stringify(webSocketFixture)};
const environmentId = "synthetic-env";
const ticket = "synthetic+ticket/?=&";
if (process.argv[2] === "auth") {
  console.log("synthetic-session");
} else {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId }));
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/auth/websocket-ticket/rpc");
    assert.equal(req.headers.authorization, "Bearer synthetic-session");
    assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
    res.end(JSON.stringify({ ticket }));
  });
  server.on("upgrade", req => {
    const url = new URL(req.url, "http://127.0.0.1:" + port);
    assert.equal(req.headers.host, "127.0.0.1:" + port);
    assert.equal(url.pathname, "/ws");
    assert.equal(url.searchParams.get("wsTicket"), ticket);
    assert.equal(url.searchParams.get("orchestrationProtocol"), "2");
  });
  installBoundWebSocket(server, () => ({ environment: { environmentId } }));
  server.listen(port, "127.0.0.1");
}
`, { mode: 0o700 });
  const native = await startNativePiT3({
    bin, base: cwd, cwd,
    env: { PATH: "/usr/bin:/bin", HOME: cwd }, discoveryTimeout: 3000,
  });
  t.after(native.stop);
  assert.equal(native.environmentId, "synthetic-env");
  assert.deepEqual(await native.rpc("server.getConfig", {}, 3000), {
    environment: { environmentId: "synthetic-env" },
  });
  await native.stop();
  assert.equal(native.processState(), "exited");
});
