import assert from "node:assert/strict";
import test from "node:test";
import { readQuickLoad } from "../public/play-restore.js";

test("Quick Load selects one complete authenticated response before staging", async () => {
  const zip = new Uint8Array([80,75,3,4,9]);
  let calls = 0;
  const loaded = await readQuickLoad(async () => {
    calls++;
    return new Response(zip, {headers:{etag: '"chosen"'}});
  }, async bytes => {
    assert.deepEqual(bytes, zip);
    return true;
  });
  assert.deepEqual(loaded, {revision:'"chosen"', archive:zip});
  assert.equal(calls, 1);
});

test("missing, raced, interrupted or rejected results cannot select bytes", async () => {
  const failValidation = () => { throw new Error("Unexpected validation"); };
  assert.equal(await readQuickLoad(() => new Response(null, {status:404}), failValidation), null);
  await assert.rejects(readQuickLoad(() => new Response(null, {status:503}), failValidation), /Could not read/);
  await assert.rejects(readQuickLoad(() => ({ok:true,headers:new Headers({etag:'"x"'}),
    arrayBuffer() { throw new Error("Truncated"); }}), failValidation), /Truncated/);
  await assert.rejects(readQuickLoad(() => new Response("bad", {headers:{etag:'"x"'}}), () => false), /does not match/);
});

test("staging transfers selected bytes once and keeps the active frame through failure", async t => {
  const frames = [], ports = [];
  const identity = "fixture";
  const container = {append(frame) { frames.push(frame); }};
  const overrides = {
    location: {origin:"http://desk"},
    document: {
      querySelector: selector => selector === "#players" ? container : {content:identity},
      createElement() {
        return {focus() {}, addEventListener() {}, remove() { this.removed = true; }};
      },
    },
    MessageChannel: class {
      constructor() {
        this.port2 = {};
        this.port1 = {out: [], postMessage(data, transfer) { this.out.push({data, transfer}); },
          close() { this.closed = true; }};
        ports.push(this.port1);
      }
    },
  };
  for (const [name, value] of Object.entries(overrides)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true, writable:true});
    t.after(() => prior ? Object.defineProperty(globalThis, name, prior) : delete globalThis[name]);
  }
  await import("../public/play-shell.js");
  const send = (index, data) => ports[index].onmessage({data: {identity, ...data}});
  const archive = Uint8Array.of(80,75,3,4,9);
  const revision = '"11111111-1111-4111-8111-111111111111"';
  send(0, {type:"stage", revision, archive, identity:"other"});
  assert.equal(frames.length, 1);
  send(0, {type:"stage", revision, archive});
  assert.ok(frames[1].inert);
  send(1, {type:"connected"});
  send(1, {type:"connected"});
  assert.equal(ports[1].out.length, 1);
  assert.deepEqual(ports[1].out[0], {data:{type:"restore", identity, archive, revision},
    transfer:[archive.buffer]});
  send(1, {type:"restore-ready", revision:'"22222222-2222-4222-8222-222222222222"'});
  assert.equal(frames[0].removed, undefined);
  send(1, {type:"restore-failed"});
  assert.equal(frames[1].removed, true);
  assert.equal(ports[0].out.at(-1).data.type, "stage-failed");
  assert.equal(frames[0].removed, undefined);

  send(0, {type:"stage", revision, archive});
  send(2, {type:"connected"});
  send(2, {type:"restore-ready", revision});
  assert.equal(frames[0].removed, true);
  assert.equal(frames[2].inert, false);
  assert.equal(ports[2].out.at(-1).data.type, "activated");
});
