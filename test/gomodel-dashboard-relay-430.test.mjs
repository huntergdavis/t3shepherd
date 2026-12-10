// #430: follow-ups from the #428 reviews of the GoModel dashboard relay.
// URL masking (items 1, 4, 5, 8, 9, 10, 12), the own-credential check on
// encoded answers (3), the live relay's frame splitting (11) and the Desk
// stream's lifetime cap (2). Synthetic values and loopback fixtures only.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import test, { mock } from "node:test";
import { relayDashboardStream, STREAM_CHECK_MS, STREAM_LIFETIME_MS } from "../lib/gomodel-dashboard-desk.mjs";
import { REDACTED, redactCsv, redactSecrets } from "../lib/gomodel-dashboard-projection.mjs";
import { INLINE_CHARS, redactOffLoop } from "../lib/gomodel-dashboard-redact.mjs";
import { createDashboardSidecar, splitFrames } from "../lib/gomodel-dashboard-sidecar.mjs";

const mask = (text) => redactSecrets({ text }).text;

test("#430 item 1: credentials in a URL query string are masked, names kept", () => {
  assert.equal(mask("base https://api.invalid/v1?api_key=SYNTHQ1&region=us"),
    "base https://api.invalid/v1?api_key=" + REDACTED + "&region=" + REDACTED);
  assert.deepEqual(redactSecrets({ url: "https://mcp.invalid/sse?key=SYNTHQ2" }), { url: "https://mcp.invalid/sse?key=" + REDACTED });
});

test("#430 item 12 and 5: a query or fragment before the last '@' never leaves what follows it", () => {
  for (const [text, masked] of [
    // Go parses the query first: X is query, not host.
    ["https://h.invalid?q=a@SYNTHX", "https://" + REDACTED],
    ["https://h.invalid?q=a@SYNTHX/more end", "https://" + REDACTED + " end"],
    ["https://h.invalid#f@SYNTHX", "https://" + REDACTED],
    ["https://u:p@h.invalid?q=a@SYNTHX", "https://" + REDACTED],
    // A raw "?" or "#" in a password (not RFC userinfo) is masked with it.
    ["https://user:pa?SYNTHPW@host.invalid/p", "https://" + REDACTED],
    ["https://u:pa#SYNTHPW@host.invalid/p", "https://" + REDACTED],
    // Unchanged: an "@" after the path, or a query after the host.
    ["https://u:pw@h.invalid/x?k=v", "https://" + REDACTED + "@h.invalid/x?k=" + REDACTED],
    ["https://h.invalid/?email=a@b.invalid", "https://h.invalid/?email=" + REDACTED],
  ]) {
    assert.equal(mask(text), masked, text);
    assert.ok(!/SYNTH/.test(mask(text)), text);
  }
});

test("#430 item 10: protocol-relative userinfo and an unencoded '/' in a password are masked", () => {
  for (const [text, masked] of [
    ["//svc:SYNTHPW@h.invalid/x", "//" + REDACTED + "@h.invalid/x"],
    ['proxy "//svc:SYNTHPW@h.invalid" set', 'proxy "//' + REDACTED + '@h.invalid" set'],
    ["(//svc:SYNTHPW@h.invalid)", "(//" + REDACTED + "@h.invalid)"],
    ["https://svc:pa/SYNTHPW@h.invalid/x?k=v", "https://" + REDACTED + "@h.invalid/x?k=" + REDACTED],
    ["https://svc:pa/SYNTH/PW@h.invalid", "https://" + REDACTED + "@h.invalid"],
  ]) {
    assert.equal(mask(text), masked, text);
    assert.ok(!/SYNTH/.test(mask(text)), text);
  }
  // An empty userinfo has nothing to mask, in a URL with a query too.
  assert.equal(mask("https://@h.invalid/x?k=SYNTHQ"), "https://@h.invalid/x?k=" + REDACTED);
  assert.equal(mask("//@h.invalid/x"), "//@h.invalid/x");
  // Paths, comments and ports stay as they are.
  for (const text of ["a//b@c", "path/to//dir@2x.png", "// ping bob@example.invalid", "https://h.invalid:8443/@scope/pkg",
    "https://[::1]/@scope", "file:///etc/x@y", "https://registry.invalid/@scope/pkg"])
    assert.equal(mask(text), text, text);
});

test("#430 items 4 and 8: trailing punctuation and an unmatched closing bracket stay outside the URL", () => {
  for (const [text, masked] of [
    ["see https://h.invalid/?k=v.", "see https://h.invalid/?k=" + REDACTED + "."],
    ["(see https://h.invalid/?k=v).", "(see https://h.invalid/?k=" + REDACTED + ")."],
    ["[https://h.invalid/x?k=v]", "[https://h.invalid/x?k=" + REDACTED + "]"],
    ["https://h.invalid/wiki/A_(b)?k=v)", "https://h.invalid/wiki/A_(b)?k=" + REDACTED + ")"],
    ["'https://h.invalid/?k=v',", "'https://h.invalid/?k=" + REDACTED + "',"],
    ["https://h.invalid/a(b)", "https://h.invalid/a(b)"],
  ]) assert.equal(mask(text), masked, text);
  // Quotes and brackets inside a query still do not end it.
  assert.equal(mask("https://h.invalid/?k=a)SYNTHQ"), "https://h.invalid/?k=" + REDACTED);
  assert.equal(mask("https://h.invalid/?k=a'SYNTHQ'"), "https://h.invalid/?k=" + REDACTED + "'");
});

test("#430 item 7 (VP ruling): secret-shaped path segments are masked; ordinary paths stay readable", () => {
  for (const [text, masked] of [
    ["https://mcp.invalid/s/SYNTHkey430/mcp", "https://mcp.invalid/s/" + REDACTED + "/mcp"],
    ["https://h.invalid/v1/sk-SYNTHabcd/x", "https://h.invalid/v1/" + REDACTED + "/x"],
    ["https://h.invalid/hook/xoxb-SYNTH-430", "https://h.invalid/hook/" + REDACTED],
    ["https://h.invalid/t/eyJSYNTHhdr.payload.sig", "https://h.invalid/t/" + REDACTED],
    ["https://h.invalid/k/SYNTHaBcD0123456789xyzQRS/run", "https://h.invalid/k/" + REDACTED + "/run"],
    ["//h.invalid/k/ghp_SYNTH0123", "//h.invalid/k/" + REDACTED],
  ]) {
    assert.equal(mask(text), masked, text);
    assert.ok(!/SYNTH/.test(mask(text)), text);
  }
  for (const text of ["https://gw.invalid/admin/dashboard/usage/costs", "https://gw.invalid/admin/request-logs/detail",
    "https://gw.invalid/admin/mcp-servers/catalog", "https://docs.invalid/getting-started-with-the-gateway-guide",
    "https://gw.invalid/v1/chat/completions", "https://h.invalid/sk/x", "https://h.invalid/dogs/s",
    // VP ruling on #440: IDs stay readable: UUIDs in any case and the release's own generated IDs.
    "https://gw.invalid/admin/requests/3F2504E0-4F89-41D3-9A0C-0305E82C3301/x",
    "https://gw.invalid/admin/media/med_0123456789abcdef0123456789abcdef", "https://gw.invalid/v1/batches/batch_" +
    "123e4567-e89b-12d3-a456-426614174000", "https://gw.invalid/v1/responses/fc_call_123e4567-e89b-12d3-a456-426614174000",
    "https://gw.invalid/budgets/bgt_0123456789abcdef01234567"])
    assert.equal(mask(text), text, text);
  // A secret-shaped token beside those IDs is still masked, as is an ID-like one off the release's shapes.
  for (const [text, masked] of [
    ["https://gw.invalid/media/med_0123456789abcdef0123456789abcdef/SYNTHaBcD0123456789xyzQRS",
      "https://gw.invalid/media/med_0123456789abcdef0123456789abcdef/" + REDACTED],
    ["https://gw.invalid/r/123e4567-e89b-12d3-a456-426614174000/SYNTHaBcD0123456789xyzQRS/x",
      "https://gw.invalid/r/123e4567-e89b-12d3-a456-426614174000/" + REDACTED + "/x"],
    ["https://gw.invalid/media/med_SYNTHaBcD0123456789xyzQRS", "https://gw.invalid/media/" + REDACTED],
    ["https://gw.invalid/k/0123456789abcdef0123456789abcdef", "https://gw.invalid/k/" + REDACTED],
  ]) assert.equal(mask(text), masked, text);
});

test("#430 (VP ruling): a protocol-relative URL's query values are masked too", () => {
  assert.equal(mask("see //h.invalid/p?key=SYNTHQ&x=1 now"), "see //h.invalid/p?key=" + REDACTED + "&x=" + REDACTED + " now");
  assert.equal(mask('{"u":"//h.invalid/p?SYNTHbare"}'), '{"u":"//h.invalid/p?' + REDACTED + '"}');
  assert.equal(mask("// comment ?not=a-url"), "// comment ?not=a-url");
  assert.equal(mask("a//b?k=v"), "a//b?k=v", "a path, not a URL");
});

test("#430 item 9: redaction stays linear on long unbroken tokens", () => {
  const n = 200_000;
  for (const text of ["A".repeat(n), "a***********".repeat(n / 12), "a://".repeat(n / 4), "//a@".repeat(n / 4),
    "x://y?z@".repeat(n / 8), "//u:p/".repeat(n / 6) + "@h", "https://h?a=" + ")".repeat(n), "https://h?a=b" + ".".repeat(n),
    "Bearer ".repeat(n / 7), "https://h?" + "a=b&".repeat(n / 4), "https://h" + "/Aaaaaaaaaaaaaaaaaaaaaaaa1".repeat(n / 26)]) {
    const started = performance.now();
    redactSecrets({ text });
    assert.ok(performance.now() - started < 2_000, "200k characters must redact in well under 2 s: " + text.slice(0, 12));
  }
});

// The event loop's longest pause while `work` runs, from a 5 ms ticker.
async function longestPause(work) {
  let worst = 0, last = performance.now();
  const ticker = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
  try {
    await work();
  } finally {
    clearInterval(ticker);
  }
  return Math.max(worst, performance.now() - last);
}

// Review A and B shapes on #440 at bd92d11b, and the pre-existing ones.
const HOSTILE = ["//@", "@//", "//a@", " //@", "//@ ", "//a:b/c@ ", "a://b@", "x://y?z@", "https://h/?k=v) ", "https://h/x ) ",
  "//h/s/", "/Aaaaaaaaaaaaaaaaaaaaaaaa1"];
const throughAllThree = (value) => [
  redactOffLoop("json", JSON.stringify({ value })),
  redactOffLoop("frame", "id: 1\nevent: usage.recorded\ndata: " + JSON.stringify({ value })),
  redactOffLoop("csv", "value\n" + value + "\n"),
];

test("#430 item 9 (VP ruling on #440): hostile 1 MiB and 8 MiB answers never block the event loop for 1 s", { timeout: 900_000 }, async () => {
  const fill = (unit, size) => unit.repeat(Math.floor(size / unit.length));
  const plain = "https://u:SYNTHPW@h.invalid/x?k=SYNTHQ ";
  const pause = await longestPause(async () => {
    for (const unit of HOSTILE) {
      const value = fill(unit, 1024 * 1024) + plain;
      for (const out of await Promise.all(throughAllThree(value))) {
        assert.equal(typeof out, "string", unit);
        assert.ok(!out.includes("SYNTH"), unit + ": the planted credential is masked");
      }
    }
    for (const unit of ["//@", " //@", "//a@", "a://b@", "https://h/?k=v) "]) {
      const out = await redactOffLoop("json", JSON.stringify({ value: fill(unit, 8 * 1024 * 1024) + plain }));
      assert.ok(typeof out === "string" && !out.includes("SYNTH"), unit + " at 8 MiB");
    }
  });
  assert.ok(pause < 1_000, "the event loop paused " + Math.round(pause) + " ms");
  // A small answer is redacted inline, as before.
  assert.equal(await redactOffLoop("json", JSON.stringify({ u: plain.trim() })),
    JSON.stringify({ u: "https://" + REDACTED + "@h.invalid/x?k=" + REDACTED }));
  assert.ok(INLINE_CHARS <= 64 * 1024);
});

// A loopback stand-in for the gateway; `answer` decides each response.
async function gateway(t, answer) {
  const server = createServer((req, res) => answer(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

async function sidecar(t, credential, upstreamPort) {
  const server = createServer(createDashboardSidecar({ artifact: undefined, credential, upstreamPort, liveIdleMs: 5_000 }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (path) => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: server.address().port, path, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", reject);
    }).on("error", reject).end();
  });
}

test("#430 item 3: an answer carrying the credential JSON- or CSV-escaped is unavailable", async t => {
  const credential = 'sk_SYNTH"quote\\slash_430';
  const port = await gateway(t, (req, res) => {
    const note = "see " + credential;
    if (req.url.startsWith("/admin/users")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify([{ note }]));
    }
    if (req.url.startsWith("/admin/mcp-servers/catalog")) {
      res.writeHead(200, { "content-type": "text/csv" });
      return res.end('server,description\nfixture,"' + note.replaceAll('"', '""') + '"\n');
    }
    if (req.url.startsWith("/admin/live/logs")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("id: 1\nevent: usage.recorded\ndata: " + JSON.stringify({ first: true }) + "\n\n");
      res.write("id: 2\nevent: usage.recorded\ndata: " + JSON.stringify({ note }) + "\n\n");
      return; // held open: only the relay can end it
    }
    res.writeHead(404).end();
  });
  const get = await sidecar(t, credential, port);
  const escaped = JSON.stringify(credential).slice(1, -1);
  const read = await get("/admin/users");
  assert.equal(read.status, 503, read.body);
  const csv = await get("/admin/mcp-servers/catalog?format=csv");
  assert.equal(csv.status, 503, csv.body);
  const live = await get("/admin/live/logs?types=usage");
  assert.equal(live.status, 200);
  assert.ok(live.body.includes('"first":true'), live.body);
  for (const body of [read.body, csv.body, live.body]) {
    assert.ok(!body.includes(credential) && !body.includes(escaped) && !body.includes("SYNTH"), body);
  }
});

test("#430 (VP ruling on #440): a small read is served while a hostile 7 MiB answer is redacted", { timeout: 120_000 }, async t => {
  const credential = "sk_SYNTH_concurrent_430";
  const hostile = JSON.stringify([{ note: " //@".repeat(1792 * 1024) + "https://u:SYNTHPW@h.invalid/" }]);
  const port = await gateway(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url.startsWith("/admin/users") ? hostile : JSON.stringify([{ id: "key-1", redacted_value: "sk-pr***********7Qa#2" }]));
  });
  const get = await sidecar(t, credential, port);
  const order = [];
  let pause;
  await (async () => {
    pause = await longestPause(async () => {
      const big = get("/admin/users").then((r) => { order.push("big"); return r; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const small = await get("/admin/auth-keys");
      order.push("small");
      assert.equal(small.status, 200);
      assert.deepEqual(JSON.parse(small.body), [{ id: "key-1", redacted_value: REDACTED }]);
      const done = await big;
      assert.equal(done.status, 200);
      assert.ok(!done.body.includes("SYNTH"));
    });
  })();
  assert.deepEqual(order, ["small", "big"], "the small read does not wait for the large redaction");
  assert.ok(pause < 1_000, "the sidecar's event loop paused " + Math.round(pause) + " ms");
});

test("#430 item 11: frames split across any chunk boundary come out as a whole-text split would", () => {
  const ends = ["\n\n", "\r\n\r\n", "\n\r\n", "\r\n\n"];
  let seed = 430;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  for (let round = 0; round < 300; round++) {
    let text = "";
    for (let i = 0; i < 1 + random(6); i++) text += "data: " + "x\r\n".slice(0, random(4)) + i + ends[random(4)];
    text += "\r\n".slice(0, random(3)) + "tail";
    const expected = [];
    const whole = /\r?\n\r?\n/g;
    let at = 0, match;
    while ((match = whole.exec(text))) { expected.push(text.slice(at, match.index)); at = whole.lastIndex; }
    const seen = [];
    const sink = splitFrames((frame) => { seen.push(frame); });
    for (let pos = 0; pos < text.length;) {
      const size = 1 + random(5);
      assert.equal(sink.push(text.slice(pos, pos + size)), true);
      pos += size;
    }
    assert.deepEqual(seen, expected, JSON.stringify(text));
    assert.equal(sink.length, text.length - at, "the unfinished frame is kept whole");
  }
  // onFrame returning false stops the split.
  const stopped = [];
  const sink = splitFrames((frame) => { stopped.push(frame); return false; });
  assert.equal(sink.push("a\n\nb\n\n"), false);
  assert.deepEqual(stopped, ["a"]);
});

test("#430 item 11: an 8 MiB frame in 16 KiB chunks is searched and copied once", () => {
  const chunk = "A".repeat(16 * 1024);
  const frames = [];
  const sink = splitFrames((frame) => { frames.push(frame.length); });
  const started = performance.now();
  for (let i = 0; i < 512; i++) sink.push(chunk);
  sink.push("\n\n");
  const elapsed = performance.now() - started;
  assert.deepEqual(frames, [8 * 1024 * 1024]);
  assert.ok(elapsed < 1_500, "8 MiB in 512 chunks took " + Math.round(elapsed) + " ms");
});

test("#430 item 2: the Desk ends a live stream at its 10-minute lifetime, checking the owner meanwhile", async t => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  assert.equal(STREAM_LIFETIME_MS, 10 * 60_000);
  assert.equal(STREAM_CHECK_MS, 5_000);
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false, headers: {}, written: [],
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    flushHeaders() {}, write(chunk) { this.written.push(chunk); }, end() { this.writableEnded = true; },
  });
  let closed = 0, checks = 0;
  const stream = { response: new EventEmitter(), close: () => { closed++; } };
  relayDashboardStream(req, res, stream, async () => { checks++; });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "text/event-stream");
  stream.response.emit("data", "data: {}\n\n");
  mock.timers.tick(STREAM_LIFETIME_MS - 1);
  await Promise.resolve();
  assert.equal(closed, 0, "still open just before the lifetime");
  assert.equal(res.writableEnded, false);
  assert.equal(checks, Math.floor((STREAM_LIFETIME_MS - 1) / STREAM_CHECK_MS), "the owner is checked every 5 s");
  mock.timers.tick(1);
  assert.equal(closed, 1, "the lifetime closes the sidecar stream");
  assert.equal(res.writableEnded, true, "and ends the browser response");
  const checksAtEnd = checks;
  stream.response.emit("data", "data: {\"late\":1}\n\n");
  mock.timers.tick(STREAM_LIFETIME_MS);
  assert.deepEqual(res.written, ["data: {}\n\n"], "nothing is relayed after the end");
  assert.equal(closed, 1);
  assert.equal(checks, checksAtEnd, "no checks after the end");
});
