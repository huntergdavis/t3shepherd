import assert from "node:assert/strict";
import test from "node:test";
import { createPlayStatus } from "../play-status.mjs";

const origin = "https://owner.desk.test:8443";
const allowed = "http://100.91.92.49:8787/play";
function fixture(url, response) {
  const calls = [];
  const play = createPlayStatus(url, new Set([origin]), async (target, options) => {
    const { method, redirect, credentials, headers } = options;
    assert.equal(headers, undefined);
    calls.push({ target, method, redirect, credentials });
    return response();
  });
  return { play, calls };
}
const probe = target => ({ target, method: "HEAD", redirect: "manual", credentials: "omit" });

for (const [name, target, reason] of [
  ["unset", undefined, /hosting decision in issue #5/],
  ["non-allowlisted", "http://100.128.0.1/play", /not allowed/],
]) {
  test(name + " legacy Play status issues no probe and has no timestamp", async () => {
    const { play, calls } = fixture(target);
    const result = await play.refresh();
    assert.equal(result.play, null);
    assert.equal(result.checkedAt, null);
    assert.match(result.playReason, reason);
    assert.deepEqual(calls, []);
  });
}

test("redirects to either desk root stay disabled and refresh advances the probe timestamp", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-17T12:00:00Z") });
  let location = origin + "/desk/";
  const { play, calls } = fixture(allowed, () => new Response(null, { status: 302, headers: { location } }));
  const first = await play.refresh();
  t.mock.timers.tick(86400_000);
  location = origin + "/";
  const second = await play.refresh();
  for (const value of [first, second]) {
    assert.equal(value.play, null);
    assert.match(value.playReason, /hosting decision in issue #5/);
  }
  assert.ok(Date.parse(second.checkedAt) > Date.parse(first.checkedAt));
  assert.deepEqual(calls, [probe(allowed), probe(allowed)]);
});

for (const location of [origin + "/sign-in", "https://login.other.test/continue"]) {
  test("legacy Play status classifies a redirect without following " + location, async () => {
    const { play, calls } = fixture(allowed, () => new Response(null, { status: 302, headers: { location } }));
    const result = await play.refresh();
    assert.equal(result.play, null);
    assert.match(result.playReason, /may require sign-in/);
    assert.deepEqual(calls, [probe(allowed)]);
  });
}

test("legacy Play status exposes a normalized successful URL only after a shared probe", async () => {
  const gate = Promise.withResolvers();
  const target = origin + "/play?view=board";
  const { play, calls } = fixture(target.replace("owner.desk.test", "OWNER.DESK.TEST"), () => gate.promise);
  const first = play.refresh(), second = play.refresh();
  assert.equal(play.current().play, null);
  gate.resolve(new Response(null, { status: 204 }));
  const [original, shared] = await Promise.all([first, second]);
  assert.equal(original, shared);
  assert.equal(original.play, target);
  assert.ok(Number.isFinite(Date.parse(original.checkedAt)));
  assert.equal(await play.read(), original);
  assert.deepEqual(calls, [probe(target)]);
  await play.refresh();
  assert.deepEqual(calls, [probe(target), probe(target)]);
});

for (const [name, url, response, reason] of [
  ["desk root", origin + "/", () => new Response(null, { status: 200 }), /hosting decision in issue #5/],
  ["failed request", allowed, () => { throw new Error("offline"); }, /could not be reached/],
  ["503 response", allowed, () => new Response(null, { status: 503 }), /did not return a successful response/],
]) {
  test(name + " disables the legacy Play target and records the check", async () => {
    const { play, calls } = fixture(url, response);
    const result = await play.refresh();
    assert.equal(result.play, null);
    assert.match(result.playReason, reason);
    assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
    assert.deepEqual(calls, [probe(url)]);
  });
}
