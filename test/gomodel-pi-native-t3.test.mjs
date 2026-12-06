import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startNativePiT3, until } from "../scripts/gomodel-pi-native-t3.mjs";

test("disposable T3 reacquires scoped rollback RPC on the same server after launch-session disconnect", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-native-rpc-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = join(cwd, "native-fixture.mjs");
  const webSocketFixture = new URL("./fixtures/bound-websocket.mjs", import.meta.url).href;
  await writeFile(bin, `#!${process.execPath}
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { installBoundWebSocket } from ${JSON.stringify(webSocketFixture)};
const environmentId = "synthetic-env";
const ticket = "synthetic+ticket/?=&";
if (process.argv[2] === "auth") {
  const rollback = !process.argv.includes("providers:manage");
  appendFileSync("sessions.log", rollback ? "rollback\\n" : "launch\\n");
  console.log(rollback ? "rollback-session" : "launch-session");
} else {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  let tickets = 0, connections = 0;
  let initial;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId }));
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/auth/websocket-ticket/rpc");
    tickets++;
    assert.equal(req.headers.authorization, tickets === 1 ? "Bearer launch-session" : "Bearer rollback-session");
    assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
    res.end(JSON.stringify({ ticket }));
  });
  server.on("upgrade", (req, socket) => {
    if (++connections === 1) initial = socket;
    const url = new URL(req.url, "http://127.0.0.1:" + port);
    assert.equal(req.headers.host, "127.0.0.1:" + port);
    assert.equal(url.pathname, "/ws");
    assert.equal(url.searchParams.get("wsTicket"), ticket);
    assert.equal(url.searchParams.get("orchestrationProtocol"), "2");
  });
  installBoundWebSocket(server, () => ({
    environment: { environmentId },
    onConfig() {
      if (connections === 1) setTimeout(() => {
        initial.destroy();
        appendFileSync("disconnected", "yes");
      }, 50);
    },
  }));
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
  await until(() => readFile(join(cwd, "disconnected"), "utf8").catch(() => undefined), "synthetic disconnect", 3000);
  await assert.rejects(native.rpc("server.getConfig", {}, 100));
  assert.deepEqual(await native.withRollbackRpc(rpc => rpc("server.getConfig", {}, 3000)), {
    environment: { environmentId: "synthetic-env" },
  });
  assert.equal(await readFile(join(cwd, "sessions.log"), "utf8"), "launch\nrollback\n");
  await native.stop();
  assert.equal(native.processState(), "exited");
});
