import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const PORT = 40123 + Math.floor(Math.random() * 1000);
const ORIGIN = "http://127.0.0.1:" + PORT;
const SCRATCH = join(tmpdir(), "desk-warm-load-etag-" + process.pid);
const DESK_DATA = join(SCRATCH, "desk-data");
const HOME = join(SCRATCH, "home");
mkdirSync(DESK_DATA, { recursive: true });
mkdirSync(HOME, { recursive: true });

let server;
test.before(async () => {
  server = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: {
      PATH: process.env.PATH,
      PORT: String(PORT),
      HOME,
      DESK_DATA,
      T3_URL: "http://127.0.0.1:1",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(ORIGIN + "/desk/app.js");
      if (r.status === 200) return;
    } catch {}
    await delay(50);
  }
  throw new Error("server did not start");
});
test.after(() => {
  try { server.kill(); } catch {}
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch {}
});

async function get(path, headers = {}) {
  return fetch(ORIGIN + path, { headers });
}

test("warm asset GET returns 200 with strong ETag matching bytes and private no-cache", async () => {
  const res = await get("/desk/app.js");
  assert.equal(res.status, 200);
  const etag = res.headers.get("etag");
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const bytes = readFileSync(new URL("../public/app.js", import.meta.url));
  const expected = '"' + createHash("sha256").update(bytes).digest("hex") + '"';
  assert.equal(etag, expected);
  assert.equal(res.headers.get("cache-control"), "private, no-cache");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  assert.ok(res.headers.get("content-security-policy"));
  const body = await res.text();
  assert.ok(body.length > 0);
});

test("If-None-Match exact returns bodyless 304 with ETag and same headers", async () => {
  const first = await get("/desk/app.js");
  const etag = first.headers.get("etag");
  await first.text();
  const res = await get("/desk/app.js", { "if-none-match": etag });
  assert.equal(res.status, 304);
  assert.equal(res.headers.get("etag"), etag);
  assert.equal(res.headers.get("cache-control"), "private, no-cache");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  assert.ok(res.headers.get("content-security-policy"));
  const body = await res.text();
  assert.equal(body, "");
});

test("weak If-None-Match (W/) returns 304", async () => {
  const first = await get("/desk/app.js");
  const etag = first.headers.get("etag");
  await first.text();
  const res = await get("/desk/app.js", { "if-none-match": "W/" + etag });
  assert.equal(res.status, 304);
});

test("list containing stale and valid tag returns 304", async () => {
  const first = await get("/desk/app.js");
  const etag = first.headers.get("etag");
  await first.text();
  const res = await get("/desk/app.js", { "if-none-match": '"deadbeef", ' + etag });
  assert.equal(res.status, 304);
});

test("quoted opaque tag containing comma does not false-match", async () => {
  const first = await get("/desk/app.js");
  const etag = first.headers.get("etag");
  await first.text();
  const res = await get("/desk/app.js", { "if-none-match": '"dead,beef"' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), etag);
});

test("* returns 304", async () => {
  const res = await get("/desk/app.js", { "if-none-match": "*" });
  assert.equal(res.status, 304);
});

test("malformed inputs return 200 not 500", async () => {
  const cases = [
    '"unterminated',
    'W/*',
    'w/"abc"',
    'W/ "abc"',
    '"abc""def"',
    '"abc" "def"',
    '*,"abc"',
    '"abc",*',
    '"a",,"b"',
  ];
  for (const c of cases) {
    const res = await get("/desk/app.js", { "if-none-match": c });
    assert.notEqual(res.status, 500, c);
    assert.equal(res.status, 200, c);
    await res.text();
  }
});

test("stale tag returns 200 with current ETag", async () => {
  const first = await get("/desk/app.js");
  const etag = first.headers.get("etag");
  await first.text();
  const res = await get("/desk/app.js", { "if-none-match": '"0000000000000000000000000000000000000000000000000000000000000000"' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), etag);
});

test("style.css also warm-loaded", async () => {
  const res = await get("/desk/style.css");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("etag"), /^"[0-9a-f]{64}"$/);
  assert.equal(res.headers.get("cache-control"), "private, no-cache");
});

test("index.html unchanged: no ETag, no-store", async () => {
  const res = await get("/desk/index.html");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), null);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("excluded route/error keeps no-store", async () => {
  const res = await get("/desk/api/nope");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("non-GET returns 404", async () => {
  const res = await fetch(ORIGIN + "/desk/app.js", { method: "POST" });
  assert.equal(res.status, 404);
});
