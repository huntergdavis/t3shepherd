import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function freePort() {
  return import("node:net").then(({ createServer }) => new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(err => err ? reject(err) : resolve(port));
    });
    s.on("error", reject);
  }));
}

async function httpPost(port, path, headers) {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(port, "127.0.0.1");
    let data = "";
    socket.on("data", chunk => { data += chunk.toString("utf8"); if (data.includes("\r\n\r\n")) socket.end(); });
    socket.on("end", () => {
      const [head, ...rest] = data.split("\r\n\r\n");
      const status = Number(head.split(" ")[1]);
      resolve({ status, body: rest.join("\r\n\r\n") });
    });
    socket.on("error", reject);
    const headerLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n");
    socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headerLines}\r\nContent-Length: 0\r\n\r\n`);
  });
}

function wsUpgrade(port, ticket) {
  return new Promise((resolve) => {
    const socket = createConnection(port, "127.0.0.1");
    const key = Buffer.from("regression-test-key!").toString("base64");
    let data = "";
    let settled = false;
    const finish = value => { if (settled) return; settled = true; try { socket.destroy(); } catch {} resolve(value); };
    socket.on("data", chunk => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n")) {
        const status = Number(data.split("\r\n")[0].split(" ")[1]);
        finish({ status, headers: data });
      }
    });
    socket.on("error", err => finish({ status: 0, error: err.code || err.message, headers: data }));
    socket.on("close", () => {
      if (!settled) {
        const line = data.split("\r\n")[0] || "";
        const status = line.startsWith("HTTP/") ? Number(line.split(" ")[1]) : 0;
        finish({ status, closed: true, headers: data });
      }
    });
    socket.write(
      `GET /ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
  });
}

async function waitForPort(port, child, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("fixture exited early before listening: code=" + child.exitCode);
    try {
      await new Promise((resolve, reject) => {
        const socket = createConnection(port, "127.0.0.1");
        socket.on("connect", () => { socket.destroy(); resolve(); });
        socket.on("error", reject);
      });
      return;
    } catch {
      await new Promise(r => setTimeout(r, 30));
    }
  }
  throw new Error("fixture did not listen on port " + port);
}

test("native process fixture keeps RPC ticket reusable (stock verifies without consuming; DPoP proof jti is single-use)", async t => {
  const base = await mkdtemp(join(tmpdir(), "codex-ticket-replay-"));
  t.after(async () => { await rm(base, { recursive: true, force: true }); });
  const laneCwd = join(base, "project");
  const work = join(base, "work");
  await mkdir(laneCwd, { recursive: true });
  await mkdir(work, { recursive: true });
  await mkdir(join(base, "userdata"), { recursive: true });
  await writeFile(join(base, "plan.json"), JSON.stringify({
    lane: { cwd: laneCwd, environmentId: "env-1", threadId: "thread-1" },
    relayOrigin: "http://127.0.0.1:1",
    mcpArgs: [],
    baselineSha256: "00".repeat(32),
  }));
  await writeFile(join(laneCwd, "fixture.json"), JSON.stringify({ scenario: "serial" }));
  await writeFile(join(base, "userdata/settings.json"), "{}");
  const db = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, seq INTEGER, status TEXT, provider TEXT, provider_thread TEXT, completed_at TEXT); CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT);");
  db.close();
  // Mirror the real test's wrapper layout so basename(process.argv[1]) === "serve".
  const fixtureSrc = new URL("./fixtures/gomodel-codex-native-process.mjs", import.meta.url);
  await copyFile(fixtureSrc, join(laneCwd, "native-fixture.mjs"));
  await copyFile(new URL("./fixtures/bound-websocket.mjs", import.meta.url), join(laneCwd, "bound-websocket.mjs"));
  await writeFile(join(laneCwd, "serve"), 'void import("./native-fixture.mjs");\n', { mode: 0o700 });

  const port = await freePort();
  const child = spawn(process.execPath, [join(laneCwd, "serve"), "--base-dir", base, "--host", "127.0.0.1", "--port", String(port)],
    { cwd: work, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit").catch(() => {});
    }
  });
  await waitForPort(port, child);

  // Stock EnvironmentAuth verifies websocket tickets but does not consume them
  // (pingdotgg/t3code@4b8199987cb63f82912b8f3dbe9de6a96cdb057b, installed
  // v0.1.14-nightly.20261203.5664; SessionStore.ts verifyWebSocketToken
  // 1086-1156; issue #396).
  const ticketRes = await httpPost(port, "/api/auth/websocket-ticket/rpc", {
    authorization: "Bearer fixture-native-session-1000-startup-00000000-0000-0000-0000-000000000000",
    "x-t3-orchestration-protocol": "2",
  });
  assert.equal(ticketRes.status, 200, "fixture should issue a ticket: " + stderr);
  const { ticket } = JSON.parse(ticketRes.body);
  assert.equal(typeof ticket, "string");

  const first = await wsUpgrade(port, ticket);
  assert.equal(first.status, 101, "first use of a valid ticket should upgrade: " + stderr);

  // Stock contract: ticket verification does not consume the ticket; the DPoP
  // proof jti is the single-use replay guard
  // (pingdotgg/t3code@4b8199987cb63f82912b8f3dbe9de6a96cdb057b, installed
  // v0.1.14-nightly.20261203.5664; EnvironmentAuth.ts media-ticket reuse note
  // 1553-1555, authenticateWebSocketUpgrade 1584-1636, jti comment 1602-1604,
  // verifyRequestDpopProof call ~1612; dpop.ts check/consume ~88-139). The
  // fixture has no DPoP proof model, so it must not overstate ticket single-use.
  // Re-read at v0.1.17 (7d83e0cad934e53da313b1e4e410695d9706669d): unchanged;
  // authenticateWebSocketUpgrade 1626-1659 still leaves ticket reuse to the jti.
  const second = await wsUpgrade(port, ticket);
  assert.equal(second.status, 101,
    "same ticket should remain verifiable (stock does not consume tickets); stderr=" + stderr);
});
