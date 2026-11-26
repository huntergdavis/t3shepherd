import test from "node:test";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The real desk server and route, a fixture T3 for sessions and environments, and synthetic CLI
// logs. No key file is configured, so no request leaves the host.
test("Gemini status requires current owner access in the same environment", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "gemini-route-"));
  const cliHome = join(scratch, "gemini-home");
  await mkdir(join(cliHome, "tmp", "project", "chats"), { recursive: true });
  await writeFile(join(cliHome, "tmp", "project", "chats", "session.jsonl"), JSON.stringify({
    id: "r1", type: "gemini", timestamp: new Date().toISOString(), model: "gemini-test-flash",
    tokens: { input: 70, output: 1, cached: 2, thoughts: 2, tool: 0, total: 7025 } }) + "\n");
  let environment = "B", auths = [], afterAuth, revoked = false;
  const upstream = createServer((req, res) => {
    let result = {};
    if (req.url === "/api/auth/session") {
      auths.push(environment);
      const cookie = req.headers.cookie;
      const owner = !revoked && cookie === "fixture=owner-" + environment;
      const reader = !revoked && cookie === "fixture=reader-" + environment;
      result = { authenticated: owner || reader, permissions: owner ? ["access:write"] : [] };
      afterAuth?.();
    } else if (req.url === "/.well-known/t3/environment") result = { environmentId: environment };
    else res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const portFinder = createServer().listen(0, "127.0.0.1");
  await once(portFinder, "listening");
  const port = portFinder.address().port;
  await new Promise(resolve => portFinder.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: { PATH: process.env.PATH, HOME: scratch, PORT: String(port), T3_URL: "http://127.0.0.1:" + upstream.address().port,
      DESK_DATA: join(scratch, "desk"), DESK_GEMINI_CLI_HOME: cliHome },
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(origin + "/"); break; } catch { await delay(50); }
    }
    const get = (cookie, method = "GET") => fetch(origin + "/desk/api/gemini-status", { method, headers: cookie ? { cookie } : {} });
    const owner = scope => get("fixture=owner-" + scope);
    const positive = await owner("B");
    assert.equal(positive.status, 200);
    assert.equal(positive.headers.get("cache-control"), "no-store");
    const body = await positive.json();
    assert.equal(body.environmentId, "B");
    assert.deepEqual(body.usage.key, { state: "not-configured" });
    assert.deepEqual([body.usage.cli.state, body.usage.cli.all.total, body.usage.cli.partial], ["recorded", 7025, false]);
    // Anonymous and signed-in-but-read-only callers get nothing.
    for (const [cookie, status] of [[undefined, 401], ["fixture=owner-A", 401], ["fixture=reader-B", 403]]) {
      const denied = await get(cookie);
      assert.equal(denied.status, status);
      assert.doesNotMatch(await denied.text(), /7025|recorded/);
    }
    assert.notEqual((await get("fixture=owner-B", "POST")).status, 200);
    // The environment changes right after the owner check: the read is refused.
    environment = "A";
    auths = [];
    afterAuth = () => { environment = "B"; };
    const switched = await owner("A");
    assert.equal(switched.status, 503);
    assert.doesNotMatch(await switched.text(), /7025|recorded/);
    assert.deepEqual(auths, ["A"]);
    // The environment changes at the closing owner check: still refused.
    afterAuth = () => { if (auths.length === 2) environment = "A"; };
    auths = [];
    const deferredSwitch = await owner("B");
    assert.equal(deferredSwitch.status, 503);
    assert.doesNotMatch(await deferredSwitch.text(), /7025|recorded/);
    // Access is revoked while the read runs: the closing owner check denies it.
    environment = "B";
    auths = [];
    afterAuth = () => { revoked = true; };
    const denied = await owner("B");
    assert.equal(denied.status, 401);
    assert.doesNotMatch(await denied.text(), /7025|recorded/);
    assert.deepEqual(auths, ["B", "B"]);
    afterAuth = undefined;
    revoked = false;
    assert.equal((await owner("B")).status, 200);
  } finally {
    const exited = once(desk, "exit");
    desk.kill();
    await exited;
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
});
