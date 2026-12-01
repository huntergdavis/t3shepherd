import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatRoute, createFixtureEgress, selectDialAddress } from "../lib/gomodel-egress-relay.mjs";

const credential = "synthetic-egress-provider-secret";
const address = (value, family) => ({ address: value, family });

test("DNS validates every result and selects only one checked IPv4 or IPv6 address", () => {
  const v4 = address("8.8.8.8", 4), v6 = address("2606:4700:4700::1111", 6);
  assert.deepEqual(selectDialAddress([v4, v6]), v4);
  assert.deepEqual(selectDialAddress([v6, v4]), v6);
  for (const denied of [
    address("127.0.0.1", 4), address("10.1.0.2", 4), address("172.16.0.2", 4),
    address("192.168.0.2", 4), address("100.64.0.2", 4), address("169.254.169.254", 4),
    address("224.0.0.1", 4), address("::1", 6), address("fc00::1", 6), address("fe80::1", 6),
    address("::ffff:127.0.0.1", 6), address("::ffff:8.8.8.8", 6), address("64:ff9b::808:808", 6),
    address("2001:db8::1", 6), address("2002:7f00:1::", 6), address("2606:4700::1", 4),
  ]) {
    assert.throws(() => selectDialAddress([v4, denied]), /unavailable/);
    assert.throws(() => selectDialAddress([denied, v6]), /unavailable/);
  }
  assert.throws(() => selectDialAddress([]), /unavailable/);
});

async function fixture(t, ip) {
  const dir = await mkdtemp(join(tmpdir(), "gomodel-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, "key"), certPath = join(dir, "cert");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=Synthetic", "-addext", "subjectAltName=DNS:fixture-upstream.invalid",
    "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  const cert = await readFile(certPath), key = await readFile(keyPath);
  const calls = [];
  const server = createServer({ cert, key }, async (req, res) => {
    calls.push({ path: req.url, authorization: req.headers.authorization, ip: req.socket.localAddress });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { scenario } = JSON.parse(Buffer.concat(chunks));
    if (scenario === "redirect") {
      res.writeHead(302, { Location: "/somewhere-else" }).end(credential);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(scenario === "echo" ? JSON.stringify({ output: credential }) : '{"ok":true}');
  });
  server.listen(0, ip);
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { cert, port: server.address().port, calls };
}

async function consume(stream) {
  let data = "";
  for await (const chunk of stream.body) data += chunk;
  return data;
}

test("fixed route and hostname, credential injection, no redirect and no address fallback", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const connect = createFixtureEgress({ ca: cert, port, credential });
  await assert.rejects(connect("GET", chatRoute, {}), /unavailable/);
  await assert.rejects(connect("POST", chatRoute + "?extra=1", {}), /unavailable/);
  await assert.rejects(connect("POST", "https://other.invalid" + chatRoute, {}), /unavailable/);
  await assert.rejects(createFixtureEgress({ ca: cert, port, credential, family: 6 })("POST", chatRoute, {}), /unavailable/);
  assert.deepEqual(calls, []);
  assert.equal(await consume(await connect("POST", chatRoute, {})), '{"ok":true}');
  await assert.rejects(connect("POST", chatRoute, { scenario: "redirect" }), /unavailable/);
  await assert.rejects(consume(await connect("POST", chatRoute, { scenario: "echo" })), /unavailable/);
  assert.deepEqual(calls, Array.from({ length: 3 }, () =>
    ({ path: chatRoute, authorization: "Bearer " + credential, ip: "127.0.0.1" })));
});

test("explicit IPv6 fixture dials IPv6 while verifying the fixed TLS name", async t => {
  let endpoint;
  try { endpoint = await fixture(t, "::1"); }
  catch (error) {
    if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") return t.skip("IPv6 loopback unavailable");
    throw error;
  }
  const open = createFixtureEgress({ ca: endpoint.cert, port: endpoint.port, credential, family: 6 });
  assert.equal(await consume(await open("POST", chatRoute, {})), '{"ok":true}');
  assert.equal(endpoint.calls[0].ip, "::1");
});
