import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, open, readFile, readdir, readlink, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setImmediate as immediate, setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createFixtureCodexEgress } from "../lib/gomodel-egress-relay.mjs";
import { canaryRequest, codexCanary as canary, observeCanaryStream } from "../lib/gomodel-codex-canary.mjs";
import { withCodexCanaryLaunch } from "../lib/gomodel-codex-canary-launch.mjs";
import {
  createCodexCanaryRelaySlot, createFixtureCodexRelaySlot, relayAcknowledgementFilename,
} from "../lib/gomodel-codex-relay-slot.mjs";
import { createFixtureCodexRelaySync, statusFilename } from "../lib/gomodel-codex-sync.mjs";
import { codexFixture, codexFixtureBearer as bearer, codexFixtureEvents } from "../scripts/gomodel-codex-qualification-fixture.mjs";
import { createQualificationPeer } from "../scripts/gomodel-qualification-ipc.mjs";
import { runCodexCanary } from "../scripts/gomodel-codex-canary.mjs";
import { prepareCanaryLaunch, sha256 } from "./fixtures/gomodel-codex-canary-launch.mjs";
import {
  openLoopback, qualifyThenRemoveScratch, readFixtureJson, startQualification, stopQualification,
} from "../scripts/gomodel-qualification-runtime.mjs";

const hostname = "fixture-upstream.invalid";
const wirePath = "/backend-api/codex/responses";
const { model, provider, userPath, placeholderAccount } = codexFixture;
const relayAccount = "fixture-relay-account";
const rotatedAccount = "fixture-rotated-account";
const config = { name: provider, model };
const synthetic = () => randomBytes(32).toString("hex");
const sse = (type, fields) => "event: " + type + "\r\ndata: " +
  JSON.stringify({ type, ...fields }).replace('"type":', '"type": ') + "\r\n\r\n";

function writeSyntheticAuth(path, token) {
  return writeFile(path, JSON.stringify({ tokens: { access_token: token } }), { mode: 0o600 });
}

async function checkStatusFile(dir, expected, secrets = []) {
  const path = join(dir, statusFilename);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const text = await readFile(path, "utf8");
  assert.equal(secrets.every(secret => !text.includes(secret)), true, "monitor status omits credential material");
  assert.equal(isDeepStrictEqual(JSON.parse(text), expected), true, "persisted monitor status");
}

async function certificate(dir, name) {
  const crt = join(dir, name + ".crt"), key = join(dir, name + ".key");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=" + name, "-addext", "subjectAltName=DNS:" + name,
    "-keyout", key, "-out", crt], { stdio: "ignore" });
  return { cert: await readFile(crt), key: await readFile(key) };
}

async function listen(tls, handler) {
  const server = createServer({ ...tls, minVersion: "TLSv1.2" }, (req, res) => {
    void handler(req, res).catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function close(server) {
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function upstreamHeadersMatch(req, credential, expectedAccount = relayAccount) {
  const { authorization, "chatgpt-account-id": account, "content-type": type } = req.headersDistinct;
  return req.method === "POST" && req.url === wirePath &&
    req.socket.encrypted === true && req.socket.servername === hostname &&
    authorization?.length === 1 && authorization[0] === "Bearer " + credential &&
    account?.length === 1 && account[0] === expectedAccount && type?.length === 1 && type[0] === "application/json";
}

test("Codex fixture relay pins its TLS destination, sends the bearer-bound account and rejects alternate requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-relay-"));
  await qualifyThenRemoveScratch(dir, async () => {
    const tls = await certificate(dir, hostname);
    const untrusted = await certificate(dir, "other-fixture.invalid");
    const credential = bearer(relayAccount);
    const body = { model, input: [], stream: true, store: false };
    let calls = 0;
    let valid = false;
    const server = await listen(tls, async (req, res) => {
      calls++;
      valid = upstreamHeadersMatch(req, credential) && req.headers["session-id"] === "fixture-session" &&
        isDeepStrictEqual(await readFixtureJson(req), body);
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end("data: [DONE]\n\n");
    });
    try {
      const port = server.address().port;
      const options = { port, credential, ca: tls.cert };
      assert.throws(() => createFixtureCodexEgress({ ...options, credential: bearer(undefined) }), /unavailable/);
      const relay = createFixtureCodexEgress(options);
      const input = { body, sessionId: "fixture-session" };
      for (const [method, path, request] of [
        ["GET", wirePath, input], ["POST", wirePath + "?query", input],
        ["POST", "https://other-fixture.invalid" + wirePath, input],
        ["POST", wirePath, { ...input, sessionId: "invalid\r\nHeader: value" }],
        ["POST", wirePath, { ...input, body: { ...body, stream: false } }],
        ["POST", wirePath, { ...input, body: { ...body, store: true } }],
        ["POST", wirePath, { ...input, body: { ...body, input: "x".repeat(65536) } }],
      ]) {
        await assert.rejects(relay(method, path, request), /unavailable/);
      }
      await assert.rejects(createFixtureCodexEgress({ ...options, ca: untrusted.cert })("POST", wirePath, input),
        /unavailable/);
      assert.equal(calls, 0);
      const result = await relay("POST", wirePath, input);
      let data = "";
      for await (const part of result.body) data += part;
      assert.equal(data === "data: [DONE]\n\n" && valid && calls === 1, true, "exact trusted HTTPS request");
    } finally {
      await close(server);
    }
  });
});

test("durable Codex egress requires complete HTTPS EOF and rejects data after DONE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-durable-egress-"));
  await qualifyThenRemoveScratch(dir, async () => {
    const tls = await certificate(dir, hostname);
    const credential = bearer(relayAccount);
    const completed = sse("response.completed", { response: { id: "ordinary", status: "completed" } });
    const done = "data: [DONE]\n\n";
    const server = await listen(tls, async (req, res) => {
      assert.ok(upstreamHeadersMatch(req, credential));
      const { input } = await readFixtureJson(req);
      if (input === "truncated") {
        res.writeHead(200, { "content-type": "text/event-stream", "content-length": 8192 }).end(completed);
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" }).end(
          input === "trailing" ? completed + done + ": late\n\n" : completed);
      }
    });
    try {
      const relay = createFixtureCodexEgress({ port: server.address().port, credential, ca: tls.cert, cleanEof: true });
      const read = async input => {
        const response = await relay("POST", wirePath, { body: { model, input, stream: true, store: false } });
        try {
          let data = "";
          for await (const part of response.body) data += part;
          return data;
        } finally { await response.closed; }
      };
      assert.match(await read("ordinary"), /response\.completed/);
      await assert.rejects(() => read("trailing"), /unavailable/);
      await assert.rejects(() => read("truncated"), /unavailable/);
    } finally { await close(server); }
  });
});

test("Codex relay emits only canonical SSE and rejects ambiguous input before publishing a frame", async t => {
  const dir = await mkdtemp(join(tmpdir(), "codex-sse-"));
  await qualifyThenRemoveScratch(dir, async () => {
    const tls = await certificate(dir, hostname);
    const credential = bearer(relayAccount);
    const formatted = ': heartbeat\r\n\r\nevent: response.completed\r\n' +
      'data:{ "type" : "response.completed", "text": "café", "count":9007199254740993 }\r\n\r\ndata:[DONE]\r\n\r\n';
    const acceptedTypes = [
      ["absent media type", null],
      ["formatted media type", "Text/Event-Stream ; charset=utf-8"],
      ["quoted parameters", ' \tText/Event-Stream \t; CHARSET="UTF-8"; note="a,b; \\"quoted\\"" ; \t'],
    ];
    const refusedTypes = [
      ["empty content type", ""],
      ["non-SSE media type", "application/json"],
      ["multiple content types", ["text/event-stream", "text/event-stream"]],
      ["combined media types", "text/event-stream; charset=utf-8, application/json"],
      ["combined media types after a quoted parameter", 'text/event-stream; charset="utf-8", application/json'],
      ["incomplete quoted parameter", 'text/event-stream; charset="utf-8'],
    ];
    const invalid = new Map([
      ["repeated data", 'data: {"ok":true}\ndata: {"ok":false}\n\n'],
      ["repeated event", 'event: first\nevent: second\ndata: {}\n\n'],
      ["indented field", ' data: {"ok":true}\n\n'],
      ["mismatched event", 'event: first\ndata: {"type":"second"}\n\n'],
      ["unsupported field", 'id: next\ndata: {}\n\n'],
      ["bare carriage return", 'event: message\rdata: {}\n\n'],
      ["incomplete delimiter", 'data: {}\n'],
      ["duplicate JSON key", 'data: {"ready":true,"ready":false}\n\n'],
      ["non-object data", 'data: ["ready"]\n\n'],
      ["malformed JSON", 'data: {"ready":}\n\n'],
      ["unpaired surrogate", 'data: {"label":"\\ud800"}\n\n'],
      ["malformed UTF-8", Buffer.concat([Buffer.from('data: {"label":"'), Buffer.from([0xff]), Buffer.from('"}\n\n')])],
    ]);
    const headerlessRefusals = new Map([
      ["non-SSE body", { body: '{"label":"fixture-private-body"}' }],
      ["truncated first data frame", { body: 'data: {"type":"response.created"}\n' }],
      ["untyped data frame", { body: 'data: {}\n\n' }],
      ["premature DONE", { body: "data: [DONE]\n\n" }],
      ["only comments", { body: ": fixture heartbeat\n\n", first: "missing" }],
      ["first data frame reports an error", { body: ": fixture heartbeat\n\n" +
        sse("error", { message: "fixture-private-body" }) }],
      ["escaped bearer in the first frame", { body: sse("response.created", { credential })
        .replace(credential, credential.replaceAll(".", "\\u002e")) }],
      ["account in the first frame", { body: sse("response.created", { account: relayAccount }) }],
    ]);
    const server = await listen(tls, async (req, res) => {
      const { input: { label, type, status } } = await readFixtureJson(req);
      const headers = type === null ? {} : { "Content-Type": type };
      res.writeHead(status, headers).end(headerlessRefusals.get(label)?.body ?? invalid.get(label) ?? formatted);
    });
    try {
      const relay = createFixtureCodexEgress({ port: server.address().port, ca: tls.cert, credential });
      const firstFrame = [];
      const stream = (label, type = "text/event-stream", status = 200) => {
        firstFrame.length = 0;
        const body = { model, input: { label, type, status }, stream: true, store: false };
        return relay("POST", wirePath, { body }, undefined,
          (phase, value) => { if (phase === "first_frame") firstFrame.push(value); });
      };
      for (const [label, type] of acceptedTypes) {
        await t.test(label, async () => {
          const result = await stream(label, type);
          assert.equal(result.type, "text/event-stream");
          let data = "";
          for await (const chunk of result.body) data += chunk;
          assert.equal(data, ':\n\nevent: response.completed\n' +
            'data: {"type":"response.completed","text":"café","count":9007199254740993}\n\ndata: [DONE]\n\n');
          assert.deepEqual(firstFrame, ["accepted"]);
        });
      }
      for (const [label, type] of refusedTypes) {
        await t.test(label, async () => {
          await assert.rejects(stream(label, type), { message: "Provider relay unavailable" });
          assert.deepEqual(firstFrame, []);
        });
      }
      await t.test("absent media type with a non-200 status", async () => {
        await assert.rejects(stream("non-200", null, 201), { message: "Provider relay unavailable" });
        assert.deepEqual(firstFrame, []);
      });
      for (const label of [...invalid.keys(), ...headerlessRefusals.keys()]) {
        await t.test(label, async () => {
          const headerless = headerlessRefusals.get(label);
          let received = 0;
          await assert.rejects(async () => {
            for await (const _ of (await stream(label, headerless ? null : undefined)).body) received++;
          }, { message: "Provider relay unavailable" });
          assert.equal(received, 0);
          assert.deepEqual(firstFrame, [headerless?.first ?? "refused"]);
        });
      }
    } finally {
      await close(server);
    }
  });
});

test("private relay slot fences concurrent owners, interrupted saves and stale restart scopes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-relay-slot-"));
  await qualifyThenRemoveScratch(dir, async () => {
    const tls = await certificate(dir, hostname);
    const first = bearer(relayAccount), second = bearer(rotatedAccount);
    const journal = join(dir, relayAcknowledgementFilename);
    const digest = value => createHash("sha256").update(value).digest("hex");
    const wire = [];
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    const server = await listen(tls, async (req, res) => {
      const generation = upstreamHeadersMatch(req, first, relayAccount) ? 1 :
        upstreamHeadersMatch(req, second, rotatedAccount) ? 2 : 0;
      wire.push(generation);
      const { input } = await readFixtureJson(req);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (input === "held") {
        res.flushHeaders();
        held.resolve();
        await release.promise;
      }
      res.end("data: [DONE]\n\n");
    });

    let failOnClockCheck = 0;
    const options = {
      config, acknowledgementDir: dir, relay: randomUUID(), state: randomUUID(),
      port: server.address().port, ca: tls.cert, idleMs: 8000,
      now() {
        if (failOnClockCheck && --failOnClockCheck === 0) throw new Error("synthetic interruption");
        return 5_000;
      },
    };
    const body = { model, stream: true, store: false };
    const noSlot = { message: "Relay slot unavailable" };
    const check = (reply, status, result) => assert.equal(
      isDeepStrictEqual(reply, { status, result }), true, "sanitized rotation result " + result,
    );
    let slot, oldStream;
    try {
      slot = await createFixtureCodexRelaySlot(options);
      const firstScope = slot.scope;
      await assert.rejects(createFixtureCodexRelaySlot(options), noSlot);
      await assert.rejects(slot.forward({ body }), noSlot);
      for (const wrong of [
        { ...firstScope, destination: { ...firstScope.destination, model: "other-model" } },
        { ...firstScope, destination: { ...firstScope.destination, origin: "https://other-fixture.invalid" } },
        { ...firstScope, relay: randomUUID() }, { ...firstScope, state: randomUUID() },
        { ...firstScope, epoch: randomUUID() },
      ]) {
        check(await slot.rotate(wrong, first), 403, "denied");
      }
      check(await slot.rotate(firstScope, "not-a-jwt"), 400, "invalid_token");
      check(await slot.rotate(firstScope, bearer(undefined)), 400, "invalid_token");
      check(await slot.rotate(firstScope, bearer(relayAccount, 4)), 400, "expired_token");
      await assert.rejects(stat(journal), { code: "ENOENT" });

      const applying = slot.rotate(firstScope, first);
      check(await slot.rotate(firstScope, second), 409, "update_in_progress");
      await assert.rejects(slot.forward({ body }), noSlot);
      check(await applying, 200, "applied");
      check(await slot.rotate(firstScope, first), 200, "unchanged");
      const raw = await readFile(journal, "utf8");
      assert.equal(!raw.includes(first) && !raw.includes(relayAccount), true, "private journal carries no bearer or account");
      assert.equal(JSON.parse(raw).digest === digest(first), true);
      assert.equal((await stat(journal)).mode & 0o777, 0o600);
      await assert.rejects(slot.forward({ body: { ...body, model: "other-model" } }), noSlot);

      const opened = slot.forward({ body: { ...body, input: "held" } });
      await held.promise;
      oldStream = await opened;
      await assert.rejects(slot.close(), noSlot);
      check(await slot.rotate(firstScope, second), 200, "applied");
      const latest = await slot.forward({ body });
      for await (const _ of latest.body) {}
      await latest.closed;
      release.resolve();
      for await (const _ of oldStream.body) {}
      await oldStream.closed;
      assert.deepEqual(wire, [1, 2], "each request uses the same bearer and claim snapshot");

      failOnClockCheck = 3; // Interrupt after the pending record is synced.
      check(await slot.rotate(firstScope, first), 502, "save_unconfirmed");
      assert.equal(JSON.parse(await readFile(journal, "utf8")).status, "pending");
      check(await slot.rotate(firstScope, first), 409, "reconciliation_required");
      await assert.rejects(slot.forward({ body }), noSlot);
      await slot.close();

      check(await slot.rotate(firstScope, first), 403, "denied");
      await assert.rejects(slot.forward({ body }), noSlot);

      const restoredDir = join(dir, "restored");
      await mkdir(restoredDir, { mode: 0o700 });
      await copyFile(journal, join(restoredDir, relayAcknowledgementFilename));
      const restored = await createFixtureCodexRelaySlot({ ...options, acknowledgementDir: restoredDir });
      try {
        check(await restored.rotate(restored.scope, first), 409, "reconciliation_required");
      } finally {
        await restored.close();
      }

      for (const replacement of [{ state: randomUUID() }, { config: { ...config, model: "other-model" } }]) {
        const mismatched = await createFixtureCodexRelaySlot({ ...options, ...replacement });
        try {
          check(await mismatched.rotate(mismatched.scope, first), 409, "reconciliation_required");
        } finally {
          await mismatched.close();
        }
      }
      slot = await createFixtureCodexRelaySlot(options);
      check(await slot.rotate(firstScope, first), 403, "denied");
      await assert.rejects(slot.forward({ body }), noSlot);
      check(await slot.rotate(slot.scope, first), 200, "applied");
      const applied = JSON.parse(await readFile(journal, "utf8"));
      assert.equal(applied.digest === digest(first) && applied.epoch === slot.scope.epoch, true);
      await slot.close();
      slot = await createFixtureCodexRelaySlot(options);
      await assert.rejects(slot.forward({ body }), noSlot);
      check(await slot.rotate(slot.scope, first), 200, "applied");
      await slot.close();
      await writeFile(join(dir, ".codex-relay-owner"), "", { flag: "wx", mode: 0o600 });
      await assert.rejects(createFixtureCodexRelaySlot(options), noSlot);
    } finally {
      release.resolve();
      oldStream?.cancel();
      await oldStream?.closed;
      await close(server);
      await slot?.close();
    }
  });
});

test("one-shot monitor refuses bad input and fences a lost apply acknowledgement until a new relay epoch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-monitor-"));
  await qualifyThenRemoveScratch(dir, async () => {
    const tls = await certificate(dir, hostname);
    const authFile = join(dir, "synthetic-auth.json");
    const acknowledgementDir = join(dir, "slot");
    await mkdir(acknowledgementDir, { mode: 0o700 });
    const monitor = { authFile, statusDir: dir };
    const journal = join(acknowledgementDir, relayAcknowledgementFilename);
    const lease = join(acknowledgementDir, ".codex-relay-owner");
    const first = bearer(relayAccount), second = bearer(rotatedAccount);
    const secrets = [first, second, relayAccount, rotatedAccount];
    const secondDigest = createHash("sha256").update(second).digest("hex");
    const privateMaterial = [...secrets, createHash("sha256").update(first).digest("hex"), secondDigest];
    const noSlot = { message: "Relay slot unavailable" };
    const input = { body: { model, input: [], stream: true, store: false } };
    let clock = Date.now();
    let calls = 0;
    const upstream = await listen(tls, async (_req, res) => {
      calls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end("data: [DONE]\n\n");
    });
    const options = { config, acknowledgementDir, relay: randomUUID(), state: randomUUID(),
      port: upstream.address().port, ca: tls.cert, now: () => clock };
    let slot;
    try {
      await assert.rejects(createFixtureCodexRelaySlot({ ...options, monitor: { statusDir: dir } }), noSlot);
      slot = await createFixtureCodexRelaySlot({ ...options, monitor });
      const deniedStatus = async (status, error) => {
        assert.equal(status.status, "error");
        assert.equal(status.error === error && status.lastSyncedAt === null, true, "sanitized refusal");
        await checkStatusFile(dir, status, privateMaterial);
      };
      await deniedStatus(await slot.sync(), "auth_unreadable");
      await writeFile(authFile, "{" + first, { mode: 0o600 });
      await deniedStatus(await slot.sync({ force: true }), "invalid_auth");
      await writeSyntheticAuth(authFile, first);
      await chmod(authFile, 0o640);
      await deniedStatus(await slot.sync(), "auth_unreadable");
      await chmod(authFile, 0o600);
      await writeSyntheticAuth(authFile, bearer(relayAccount, 1));
      const expired = await slot.sync({ force: true });
      assert.equal(expired.status === "expired" && expired.lastSyncedAt === null, true, "expired input refused");
      await checkStatusFile(dir, expired, privateMaterial);
      await writeSyntheticAuth(authFile, bearer(undefined));
      await deniedStatus(await slot.sync(), "invalid_token");
      await writeSyntheticAuth(authFile, first);
      await deniedStatus(await slot.sync({ scope: { ...slot.scope, relay: randomUUID() }, force: true }), "denied");
      await assert.rejects(stat(journal), { code: "ENOENT" });
      await assert.rejects(slot.forward(input), noSlot);
      await slot.close();

      slot = await createFixtureCodexRelaySlot(options);
      const previousScope = slot.scope;
      let dropReply = false, published = false;
      // Lose the actual reply after the real slot has committed and published.
      const faultedSlot = {
        ...slot,
        async rotate(...args) {
          const reply = await slot.rotate(...args);
          if (!dropReply) return reply;
          published = isDeepStrictEqual(reply, { status: 200, result: "applied" });
          throw new Error(second + rotatedAccount);
        },
      };
      const sync = createFixtureCodexRelaySync({ slot: faultedSlot, ...monitor, now: options.now });
      const firstTime = new Date(clock).toISOString();
      const confirmed = await sync();
      assert.equal(confirmed.lastSyncedAt, firstTime);
      const initialRequest = await slot.forward(input);
      for await (const _ of initialRequest.body) {}
      await initialRequest.closed;
      assert.equal(calls, 1, "confirmed apply admits the request");
      clock += 1000;
      await writeSyntheticAuth(authFile, second);
      dropReply = true;
      const unconfirmed = await sync();
      assert.equal(published, true, "the slot applied before the acknowledgement was lost");
      assert.equal(unconfirmed.status === "error" && unconfirmed.error === "save_unconfirmed" &&
        unconfirmed.lastSyncedAt === firstTime, true, "unknown outcome does not advance lastSyncedAt");
      await checkStatusFile(dir, unconfirmed, privateMaterial);
      const savedText = await readFile(journal, "utf8");
      assert.equal(secrets.every(secret => !savedText.includes(secret)), true, "journal omits raw credentials");
      const saved = JSON.parse(savedText);
      assert.equal(saved.status === "saved" && saved.digest === secondDigest && saved.epoch === previousScope.epoch, true);
      dropReply = false;
      const refused = await sync({ force: true });
      assert.equal(refused.error === "reconciliation_required" && refused.lastSyncedAt === firstTime, true);
      await checkStatusFile(dir, refused, privateMaterial);
      await assert.rejects(slot.forward(input), noSlot);
      await slot.close();

      slot = await createFixtureCodexRelaySlot({ ...options, monitor });
      await assert.rejects(slot.forward(input), noSlot);
      await deniedStatus(await slot.sync({ scope: previousScope }), "denied");
      clock += 1000;
      const reopened = await slot.sync();
      assert.equal(reopened.status === "expiring_soon" && reopened.lastSyncedAt === new Date(clock).toISOString(), true);
      await checkStatusFile(dir, reopened, privateMaterial);
      const savedAgain = await readFile(journal, "utf8");
      assert.equal(JSON.parse(savedAgain).epoch === slot.scope.epoch && slot.scope.epoch !== previousScope.epoch, true);
      await slot.close();

      // Leave the same sentinel as an abruptly exited supervisor.
      await writeFile(lease, "", { flag: "wx", mode: 0o600 });
      await assert.rejects(createFixtureCodexRelaySlot({ ...options, monitor }), noSlot);
      assert.equal((await stat(lease)).isFile(), true);
      assert.equal(await readFile(journal, "utf8") === savedAgain, true, "abandoned lease leaves journal untouched");
      await checkStatusFile(dir, reopened, privateMaterial);
      assert.equal(calls, 1, "the refused requests never reached the loopback upstream");
    } finally {
      await close(upstream);
      await slot?.close();
    }
  });
});

const binary = process.env.GOMODEL_QUALIFICATION_BINARY;

function assertContentTypeReceipt(receipt, expected) {
  assert.deepEqual([
    receipt.upstreamContentTypeFields, receipt.upstreamContentTypeBase, receipt.upstreamContentTypeSyntax,
  ], expected);
}

test("canary slot binds the fixed public origin and requires an owned private auth file before local apply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-protected-"));
  await qualifyThenRemoveScratch(dir, async () => {
    const authFile = join(dir, "auth.json"), copy = join(dir, "hard-link.json");
    const auth = bearer(relayAccount);
    await writeSyntheticAuth(authFile, auth);
    const slot = await createCodexCanaryRelaySlot({
      config: { name: canary.provider, model: canary.model }, acknowledgementDir: dir,
      relay: randomUUID(), state: randomUUID(), authFile,
    });
    try {
      assert.equal(slot.scope.destination.origin, "https://chatgpt.com");
      assert.equal(slot.scope.destination.path, wirePath);
      assert.equal(slot.scope.destination.trustSha256.length, 64);
      assert.equal(slot.rotate, undefined);
      await assert.rejects(slot.forward({ body: canaryRequest() }), /Relay slot unavailable/);
      await chmod(authFile, 0o640);
      assert.equal((await slot.sync()).error, "auth_unreadable");
      await chmod(authFile, 0o400);
      await link(authFile, copy);
      assert.equal((await slot.sync()).error, "auth_unreadable");
      await unlink(copy);
      const applied = await slot.sync();
      assert.ok(applied.lastSyncedAt && applied.status === "expiring_soon");
      // No upstream connection. The wrong model fails before the public relay is entered.
      await assert.rejects(slot.forward({ body: { ...canaryRequest(), model } }), /Relay slot unavailable/);
    } finally {
      await slot.close();
    }
  });
});

test("canary receipt rejects missing, duplicate or premature terminals and validates usage before publishing completion", async () => {
  const { created, delta, complete } = codexFixtureEvents(undefined, canary.model);
  const done = "data: [DONE]\n\n";
  for (const reply of [created + complete + done, created + delta + complete, delta + complete + done + done,
    delta + done, delta + complete.replace('"total_tokens":10', '"total_tokens":11') + done]) {
    const receipt = { firstDeltaMs: null, doneEvents: 0, cleanEof: false };
    let published = "";
    await assert.rejects(async () => {
      for await (const chunk of observeCanaryStream([Buffer.from(reply)], receipt, performance.now())) published += chunk;
    }, /Codex canary refused/);
    assert.ok(!published.includes("response.completed") && !published.includes(done) && !receipt.cleanEof);
  }
});

async function boundCanaryFixture({ root, authFile, port, ca, signal, onReady }) {
  const { inputs, runPath } = await prepareCanaryLaunch(root, {
    binary, authFile, deadline: Date.now() + 40_000,
    destination: { name: canary.provider, model: canary.model, origin: "https://" + hostname + ":" + port,
      path: wirePath, trustSha256: sha256(ca) },
  });
  const run = withCodexCanaryLaunch(inputs, launch => runCodexCanary({
    launch, signal, onReady,
    openSlot: opts => createFixtureCodexRelaySlot({
      ...opts, port, ca, idleMs: 4500,
      monitor: { authFile, statusDir: opts.acknowledgementDir, protectedSource: true },
    }),
  }));
  return { run, runPath };
}

for (const [name, type, contentTypeReceipt] of [
  ["isolated canary admits only one sanitized Codex POST, streams through pinned GoModel and reconciles usage",
    "text/event-stream", ["single", "sse", "valid"]],
  ["isolated canary streams without an upstream Content-Type and reconciles usage after one attempt",
    null, ["missing", "not_checked", "not_checked"]],
]) test(name,
  { skip: !binary, timeout: 45_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "codex-canary-"));
    await qualifyThenRemoveScratch(dir, async () => {
      const credential = bearer(relayAccount);
      const authFile = join(dir, "synthetic-auth.json");
      await writeSyntheticAuth(authFile, credential);
      const { created, delta, complete } = codexFixtureEvents(sse, canary.model);
      const tail = Promise.withResolvers();
      let calls = 0, exactWire = false;
      const tls = await certificate(dir, hostname);
      const upstream = await listen(tls, async (req, res) => {
        calls++;
        exactWire = upstreamHeadersMatch(req, credential) && !req.headers["session-id"] &&
          isDeepStrictEqual(await readFixtureJson(req), canaryRequest());
        res.writeHead(200, type === null ? {} : { "Content-Type": type }).write(created + delta);
        await tail.promise;
        res.end(complete);
      });
      const ready = Promise.withResolvers(), abort = new AbortController();
      const { run, runPath } = await boundCanaryFixture({
        root: dir, authFile, port: upstream.address().port, ca: tls.cert,
        signal: AbortSignal.any([abort.signal, t.signal]), onReady: ready.resolve,
      });
      let key;
      try {
        const started = await Promise.race([ready.promise, run]);
        if (!started.port) {
          t.diagnostic(JSON.stringify(started));
          throw new Error("Canary did not start");
        }
        assert.equal(started.upstreamMedia, "not_checked");
        assertContentTypeReceipt(started, ["not_checked", "not_checked", "not_checked"]);
        assert.equal(started.upstreamFirstFrame, "not_checked");
        assert.equal(started.adapterOutcome, "not_observed");
        const claim = JSON.parse(await readFile(join(runPath, ".claimed"), "utf8"));
        const journal = JSON.parse(await readFile(join(runPath, "relay", relayAcknowledgementFilename), "utf8"));
        assert.equal(started.launchEpoch, claim.launchEpoch);
        assert.equal(journal.binding.state, claim.launchEpoch);
        assert.equal(journal.epoch, started.epoch);
        const { port } = started;
        const origin = "http://127.0.0.1:" + port;
        key = (await readFile(join(runPath, "ingress.key"), "utf8")).trim();
        const headers = { "Content-Type": "application/json", Authorization: "Bearer " + key };
        const request = (path = canary.route, body = canaryRequest(), custom = {}) => fetch(origin + path,
          { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000), ...custom });
        assert.equal((await request(canary.route + "?extra")).status, 404);
        assert.equal((await request(wirePath)).status, 404);
        assert.equal((await request(canary.route, canaryRequest(), { headers: { Authorization: "Bearer wrong" } })).status, 403);
        assert.equal((await request(canary.route, { ...canaryRequest(), model })).status, 400);
        assert.equal((await request(canary.route, { ...canaryRequest(), input: "arbitrary" })).status, 400);
        const prior = { type: "message", role: "user", content: [{ type: "input_text", text: "Previous turn" }] };
        assert.equal((await request(canary.route, { ...canaryRequest(), input: [prior, ...canaryRequest().input] })).status, 400);
        const oversized = { ...canaryRequest(), instructions: "x".repeat(128 * 1024) };
        assert.equal((await request(canary.route, oversized)).status, 400);
        assert.equal(calls, 0, "refused requests cannot reach the fixture");
        const body = canaryRequest();
        body.input.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: "must stay local" }] });
        body.input.splice(1, 0, {
          ...prior, content: [{ type: "input_text", text: "<environment_context>\nmust stay local\n</environment_context>\n" }],
        });
        body.instructions = "must stay local".repeat(5_000);
        body.tools = [{ type: "function", name: "private_tool" }];
        assert.ok(Buffer.byteLength(JSON.stringify(body)) > 65_536);
        const response = await request(canary.route, body);
        if (response.status !== 200) assert.fail(JSON.stringify(await run));
        assert.match(response.headers.get("content-type"), /^text\/event-stream(?:;|$)/);
        let text = "", firstDelta = false;
        for await (const chunk of response.body) {
          text += Buffer.from(chunk).toString();
          if (!firstDelta && text.includes("first-fixture-delta")) {
            firstDelta = true;
            assert.ok(!text.includes("response.completed"));
            assert.equal((await request()).status, 409, "a second valid concurrent request is denied");
            tail.resolve();
          }
        }
        assert.ok(firstDelta && text.includes("response.completed") && text.match(/data: \[DONE\]/g)?.length === 1);
        assert.ok(exactWire && calls === 1);
        const outcome = await run;
        assert.equal(outcome.result, "pass", JSON.stringify(outcome));
        assert.equal(outcome.admitted, 1);
        assert.equal(outcome.attempts, 1);
        assert.equal(outcome.retries, 0);
        assert.equal(outcome.upstreamMedia, "accepted");
        assertContentTypeReceipt(outcome, contentTypeReceipt);
        assert.equal(outcome.upstreamFirstFrame, "accepted");
        assert.equal(outcome.adapterOutcome, "http_200");
        assert.deepEqual(outcome.nativeUsage, { requests: 1, input_tokens: 7, output_tokens: 3, total_tokens: 10 });
        await assert.rejects(stat(join(runPath, "ingress.key")), { code: "ENOENT" });
        await assert.rejects(stat(join(runPath, "relay", ".codex-relay-owner")), { code: "ENOENT" });
        assert.ok(await stat(join(runPath, ".claimed")));
        assert.equal(outcome.workerExit, "clean");
        await assert.rejects(request(), TypeError);
        const files = await readdir(dir, { recursive: true, withFileTypes: true });
        const digest = createHash("sha256").update(credential).digest("hex");
        const redacted = (bytes, privateJournal = false) =>
          [credential, relayAccount, key].every(secret => !bytes.includes(secret)) &&
          (privateJournal || !bytes.includes(digest));
        assert.equal(redacted(text) && redacted(JSON.stringify(outcome)), true);
        for (const file of files.filter(item => item.isFile() && item.name !== "synthetic-auth.json")) {
          assert.equal(redacted(await readFile(join(file.parentPath, file.name)),
            file.name === relayAcknowledgementFilename), true, "canary files omit protected material");
        }
      } finally {
        tail.resolve();
        abort.abort();
        try { await run; }
        finally { await close(upstream); }
      }
    });
  });

test("canary receipt distinguishes upstream 200 failures that surface as gateway 502",
  { skip: !binary }, async t => {
    const root = await mkdtemp(join(tmpdir(), "codex-canary-diagnostics-"));
    await qualifyThenRemoveScratch(root, async () => {
      const tls = await certificate(root, hostname);
      const credential = bearer(relayAccount);
      const headerMarker = "fixture-private-header";
      const bodyMarker = "fixture-private-body";
      const refusedBody = JSON.stringify({ credential, account: relayAccount, bodyMarker });
      const mediaRefusals = [
        ["empty media field", "", ["single", "not_checked", "malformed"]],
        ["multiple media fields", ["text/event-stream", "application/" + headerMarker],
          ["multiple", "not_checked", "not_checked"]],
        ["single non-SSE media", "application/" + headerMarker + "; charset=utf-8", ["single", "other", "valid"]],
        ["single SSE media with malformed parameters", 'Text/Event-Stream; note="' + headerMarker,
          ["single", "sse", "malformed"]],
        ["single malformed base media", headerMarker, ["single", "not_checked", "malformed"]],
      ].map(([name, type, contentType]) => ({
        name, type, contentType, body: refusedBody, media: "refused", first: "not_checked", adapter: "http_502",
      }));
      const scenarios = [
        ...mediaRefusals,
        { name: "missing media field with non-SSE body", type: null, contentType: ["missing", "not_checked", "not_checked"],
          body: refusedBody, media: "accepted", first: "refused", adapter: "transport_close" },
        { name: "empty stream", body: "", media: "accepted", first: "missing", adapter: "http_200" },
        { name: "truncated first frame", body: 'data: {"label":"' + bodyMarker + '"}\n',
          media: "accepted", first: "refused", adapter: "transport_close" },
        { name: "credential in first frame", body: sse("response.created", { credential, account: relayAccount }),
          media: "accepted", first: "refused", adapter: "transport_close" },
        { name: "checked first frame carries an in-band error",
          body: sse("error", { error: { code: "fixture_error", message: bodyMarker } }),
          media: "accepted", first: "accepted", adapter: "http_200" },
      ];
      for (const { name, type = "text/event-stream", contentType = ["single", "sse", "valid"],
        body, media, first, adapter } of scenarios) {
        await t.test(name, { timeout: 45_000 }, async subtest => {
          const state = await mkdtemp(join(root, "case-"));
          const authFile = join(state, "synthetic-auth.json");
          await writeSyntheticAuth(authFile, credential);
          let calls = 0, exactWire = false;
          const upstream = await listen(tls, async (req, res) => {
            calls++;
            exactWire = upstreamHeadersMatch(req, credential) && isDeepStrictEqual(await readFixtureJson(req), canaryRequest());
            const headers = { "X-Fixture-Private": headerMarker };
            if (type !== null) headers["Content-Type"] = type;
            res.writeHead(200, headers).end(body);
          });
          const ready = Promise.withResolvers(), abort = new AbortController();
          const { run, runPath } = await boundCanaryFixture({
            root: state, authFile, port: upstream.address().port, ca: tls.cert,
            signal: AbortSignal.any([abort.signal, subtest.signal]), onReady: ready.resolve,
          });
          try {
            const started = await Promise.race([ready.promise, run]);
            assert.ok(started.port, "disposable canary started");
            const key = (await readFile(join(runPath, "ingress.key"), "utf8")).trim();
            const reply = await openLoopback("http://127.0.0.1:" + started.port + canary.route, {
              method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
              body: canaryRequest(), signal: AbortSignal.timeout(8000),
            });
            assert.equal(reply.statusCode, 502);
            for await (const _ of reply) assert.fail("ingress refusal must have an empty body");
            const outcome = await run;
            const serialized = JSON.stringify(outcome);
            assert.ok([headerMarker, bodyMarker, credential, relayAccount, key].every(secret => !serialized.includes(secret)),
              "receipt omits synthetic headers, payload and credentials");
            assert.equal(outcome.result, "request_failed");
            assert.deepEqual([outcome.upstreamStatus, outcome.gatewayStatus, outcome.ingressStatus], [200, 502, 502]);
            assert.deepEqual([calls, outcome.admitted, outcome.attempts, outcome.adapterCalls, outcome.adapterMatches],
              [1, 1, 1, 1, 1]);
            assert.equal(outcome.retries, 0);
            assert.ok(exactWire && outcome.tls && outcome.slotClosed && outcome.ingressRevoked);
            assert.deepEqual([outcome.doneEvents, outcome.cleanEof, outcome.responseUsage, outcome.nativeUsage],
              [0, false, null, null]);
            assert.equal(outcome.workerExit, "clean");
            assert.deepEqual([outcome.upstreamMedia, outcome.upstreamFirstFrame, outcome.adapterOutcome],
              [media, first, adapter]);
            assertContentTypeReceipt(outcome, contentType);
          } finally {
            abort.abort();
            try { await run; }
            finally { await close(upstream); }
          }
        });
      }
    });
  });

test("pinned GoModel ChatGPT Responses through the private adapter and fixed HTTPS relay",
  { skip: !binary, timeout: 50_000 }, async t => {
    assert.equal(isAbsolute(binary), true);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    assert.equal(hash.digest("hex"), "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c");
    const dir = await mkdtemp(join(tmpdir(), "codex-egress-"));
    try {
      await qualifyThenRemoveScratch(dir, () => qualify(dir, binary));
    } catch (error) {
      t.diagnostic("Private synthetic fixture retained at " + dir);
      throw error;
    }
  });

async function qualify(dir, binary) {
  const tls = await certificate(dir, hostname);
  const master = synthetic(), placeholder = bearer(placeholderAccount), credential = bearer(relayAccount);
  const rotated = bearer(rotatedAccount);
  const escapedBearer = rotated.replaceAll(".", "\\u002e");
  const scopedSession = "scoped-" + createHash("sha256").update(userPath + "\0fixture-session")
    .digest("hex").slice(0, 32);
  const secrets = [master, placeholder, credential, rotated, escapedBearer, relayAccount, rotatedAccount];
  const digests = [credential, rotated].map(token => createHash("sha256").update(token).digest("hex"));
  const redacted = (value, privateJournal = false) =>
    secrets.every(secret => !value.includes(secret)) && (privateJournal || digests.every(digest => !value.includes(digest)));
  const { created, deltaEvent, delta, complete } = codexFixtureEvents(sse);
  const gates = { incremental: Promise.withResolvers(), echo: Promise.withResolvers() };
  const closed = { cancel: Promise.withResolvers(), idle: Promise.withResolvers() };
  const scenarios = ["buffered", "incremental", "after-rotation", "http-error", "redirect", "wrong-type",
    "oversized-frame", "over-budget", "truncated", "headerless-truncated", "echo", "cancel", "idle"];
  const calls = [];
  let badRequests = 0, echoed = false, idleTimeouts = 0;
  const upstream = await listen(tls, async (req, res) => {
    const body = await readFixtureJson(req);
    const scenario = body?.input?.[0]?.content?.[0]?.text;
    const withSession = scenario === "buffered";
    const expected = {
      model, instructions: "Synthetic instructions.", stream: true, store: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: scenario }] }],
      ...(withSession && { prompt_cache_key: "fixture-cache" }),
    };
    const beforeRotation = withSession || scenario === "incremental";
    const key = beforeRotation ? credential : rotated;
    const account = beforeRotation ? relayAccount : rotatedAccount;
    if (!scenarios.includes(scenario) || !upstreamHeadersMatch(req, key, account) || !isDeepStrictEqual(body, expected) ||
        req.headers["session-id"] !== (withSession ? scopedSession : undefined) ||
        req.headers["idempotency-key"] || !redacted(JSON.stringify(body))) {
      badRequests++;
      res.writeHead(403).end();
      return;
    }
    calls.push(scenario);
    if (scenario === "http-error") return res.writeHead(429, { "X-Reflected": key }).end(key);
    if (scenario === "redirect") return res.writeHead(307, { Location: "/redirect-target" }).end(key);
    if (scenario === "wrong-type") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ error: key }));
    }
    if (scenario === "headerless-truncated") return res.writeHead(200).end(created + delta);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (scenario === "oversized-frame") return res.end(created + deltaEvent("x".repeat(65536)) + complete);
    if (scenario === "over-budget") return res.end(created + deltaEvent("x".repeat(60 * 1024)).repeat(18) + complete);
    if (scenario === "truncated") return res.end(created + delta);
    if (closed[scenario]) {
      res.once("close", closed[scenario].resolve);
      return res.write(created + delta);
    }
    if (gates[scenario]) {
      res.write(created + delta);
      await gates[scenario].promise;
    }
    if (scenario === "echo") {
      const reflected = deltaEvent(key).replace(key, escapedBearer);
      const split = reflected.indexOf(escapedBearer) + 12;
      res.write(reflected.slice(0, split));
      await immediate();
      echoed = true;
      return res.end(reflected.slice(split) + complete);
    }
    return res.end((scenario === "buffered" || scenario === "after-rotation" ? created : "") + complete);
  });

  const acknowledgementDir = join(dir, "relay-operator");
  const journal = join(acknowledgementDir, relayAcknowledgementFilename);
  const authFile = join(acknowledgementDir, "synthetic-auth.json");
  const gatewayDir = join(dir, "gateway");
  let clock = Date.now();
  let child, slot, exercised = false;
  try {
    await mkdir(acknowledgementDir, { mode: 0o700 });
    await mkdir(gatewayDir, { mode: 0o700 });
    await writeSyntheticAuth(authFile, credential);
    slot = await createFixtureCodexRelaySlot({
      config, acknowledgementDir, relay: randomUUID(), state: randomUUID(),
      port: upstream.address().port, ca: tls.cert, idleMs: 2200, onIdle: () => idleTimeouts++,
      monitor: { authFile, statusDir: acknowledgementDir }, now: () => clock,
    });
    const applying = slot.sync();
    await assert.rejects(slot.sync({ force: true }), { message: "Relay slot unavailable" });
    await assert.rejects(slot.close(), { message: "Relay slot unavailable" });
    const first = await applying;
    assert.equal(first.status === "expiring_soon" && first.lastSyncedAt === new Date(clock).toISOString(), true,
      "first monitor run publishes the relay snapshot");
    await checkStatusFile(acknowledgementDir, first);

    const saved = await open(journal, "r");
    try {
      const { ino } = await saved.stat();
      clock += 1000;
      const unchanged = await slot.sync();
      assert.equal(isDeepStrictEqual(unchanged, first) && (await stat(journal)).ino === ino, true,
        "same epoch and digest skip the journal write and keep the confirmed time");
      const forced = await slot.sync({ force: true });
      assert.equal(forced.status === "expiring_soon" && forced.lastSyncedAt === new Date(clock).toISOString() &&
        (await stat(journal)).ino !== ino, true, "force commits again and advances the confirmed time");
      await checkStatusFile(acknowledgementDir, forced);
    } finally {
      await saved.close();
    }

    const worker = fileURLToPath(new URL("./fixtures/gomodel-codex-egress-worker.mjs", import.meta.url));
    child = startQualification(["--fork", process.execPath, worker, gatewayDir, binary], {
      env: { PATH: "/usr/bin:/bin", HOME: gatewayDir, TMPDIR: gatewayDir,
        FIXTURE_MASTER: master, FIXTURE_PLACEHOLDER: placeholder },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const ended = once(child, "exit");
    const peer = createQualificationPeer(child, () => ({ status: 403, body: null }), (op, input, signal) => {
      if (op !== "codex-upstream") throw new Error("Invalid fixture operation");
      return slot.forward(input, signal);
    });
    const [ready] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(18_000) }), ended,
    ]);
    assert.equal(ready?.type, "ready", "private GoModel startup: " + (ready?.phase ?? "launcher"));
    assert.notEqual(ready.namespace, await readlink("/proc/self/ns/net"), "private network namespace");
    assert.equal((await peer.call("rotate-codex", null)).status, 403, "rotation is absent from worker IPC");

    async function buffered(scenario) {
      const result = await peer.call("responses", scenario);
      assert.equal(redacted(JSON.stringify(result)), true, "buffered reply credential separation");
      return result;
    }

    async function stream(scenario, signal, onDelta) {
      const result = await peer.stream("responses", scenario, signal);
      let body = "";
      for await (const chunk of result.body) {
        body += chunk;
        if (body.includes("first-fixture-delta")) onDelta?.();
      }
      assert.equal(redacted(body), true, "stream reply credential separation");
      return body;
    }

    const answer = await buffered("buffered");
    assert.equal(answer.status, 200, "native buffered Responses");
    assert.ok(answer.body?.status === "completed" && answer.body?.output?.[0]?.content?.[0]?.text === "synthetic answer" &&
      answer.body?.usage?.total_tokens === 10, "native collapse uses completed envelope and output item");
    const earlyDelta = Promise.withResolvers();
    const draining = stream("incremental", AbortSignal.timeout(9000), earlyDelta.resolve);
    await Promise.race([
      earlyDelta.promise,
      draining.then(() => { throw new Error("Native stream ended before the held delta"); }),
    ]);
    clock += 1000;
    await writeSyntheticAuth(authFile, rotated);
    const updated = await slot.sync();
    assert.equal(updated.status === "expiring_soon" && updated.lastSyncedAt === new Date(clock).toISOString() &&
      updated.tokenSha256Prefix !== first.tokenSha256Prefix, true, "monitor applies rotation while the old stream is held");
    await checkStatusFile(acknowledgementDir, updated);
    assert.equal((await buffered("after-rotation")).status, 200, "new request uses the new pair before the old stream ends");
    gates.incremental.resolve();
    const incremental = await draining;
    assert.ok(!incremental.includes("\r") && incremental.includes("first-fixture-delta") && incremental.includes('"type":"response.completed"') &&
      incremental.match(/data: \[DONE\]/g)?.length === 1, "held old request drains with one synthesized DONE");

    for (const scenario of ["http-error", "redirect", "wrong-type", "oversized-frame", "over-budget", "truncated",
      "headerless-truncated"]) {
      const before = calls.length;
      const result = await buffered(scenario);
      assert.ok(result.status >= 400 && result.body?.error, "native rejected " + scenario);
      assert.equal(calls.length, before + 1, "no redirect or replay for " + scenario);
    }

    const echo = await stream("echo", AbortSignal.timeout(9000), gates.echo.resolve);
    assert.ok(echoed && echo.includes("first-fixture-delta") && echo.includes("stream_incomplete") &&
      !echo.includes("response.completed"), "reflected bearer withheld before native stream completion");

    const controller = new AbortController();
    await assert.rejects(stream("cancel", controller.signal, () => controller.abort()), { name: "AbortError" });
    const waitForClose = (scenario) => Promise.race([
      closed[scenario].promise,
      pause(6000, undefined, { ref: false }).then(() => { throw new Error("HTTPS stream did not close"); }),
    ]);
    await waitForClose("cancel");
    assert.equal(idleTimeouts, 0, "caller cancellation reached HTTPS before the idle timer");
    const idle = await stream("idle", AbortSignal.timeout(9000));
    await waitForClose("idle");
    assert.ok(idle.includes("stream_incomplete") && idleTimeouts === 1, "idle timeout closes a stalled stream");
    assert.equal(badRequests, 0, "native requests matched the fixed TLS method, path, headers and body");
    assert.deepEqual(calls, scenarios);
    exercised = true;
  } finally {
    for (const gate of Object.values(gates)) gate.resolve();
    await close(upstream);
    if (child?.pid) {
      const forced = await stopQualification(child, { graceMs: 6000 });
      if (exercised) {
        assert.equal(forced, false, "clean namespace teardown");
        assert.equal(child.exitCode, 0, "private GoModel exited cleanly");
      }
    }
    await slot?.close();
  }
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path === authFile) continue;
    const bytes = await readFile(path);
    assert.equal(redacted(bytes, path === journal), true,
      "fixture status, gateway files and logs contain no raw credentials or misplaced digests");
  }
}
