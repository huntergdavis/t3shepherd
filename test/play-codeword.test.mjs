import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { armCodewordAssist, hashCodewordTable } from "../public/play-codeword.js";
import { readCodewordState } from "../lib/play-worker.mjs";

test("only the live BIOS return and unique unit frame can use the table", () => {
  const heap = new Uint8Array(24 * 1024 * 1024);
  const data = new DataView(heap.buffer);
  const word = (at, value) => data.setUint16(at, value, true);
  const dword = (at, value) => data.setUint32(at, value, true);
  const base = 0x200000, seg = 21592360, reg = 21592168;
  const ds = 0x1700, ss = 0x2000, caller = 0x1264, resident = 0x0f2d, unit = 0x3000;
  const stack = base + ss * 16, pointer = base + ds * 16;
  dword(488096, base);
  word(base + 0x58, 0x1100);
  word(base + 0x5a, 0xf000);
  heap.set([0xfb, 0xfe, 0x38], base + 0xf1100);
  dword(base + 0x46c, 100);
  word(base + 0x41a, 0x1e);
  word(base + 0x41c, 0x1e);
  for (const [offset, value] of [[2, 0xf000], [4, ss], [6, ds]]) {
    word(seg + offset, value);
    dword(seg + 16 + offset * 2, value * 16);
  }
  dword(reg + 32, 0x1106);
  word(reg + 16, 0x100);
  word(reg + 20, 0x140);
  word(stack + 0x100, 0x31f);
  word(stack + 0x102, caller);
  heap.set([0xcd, 0x16], base + caller * 16 + 0x31d);
  word(stack + 0x140, 0x180);
  word(stack + 0x142, 0x0a30);
  word(stack + 0x144, resident);
  word(stack + 0x180, 0x1c0);
  word(stack + 0x182, 0x0302);
  word(stack + 0x184, unit);
  const call = base + unit * 16 + 0x2fd;
  heap[call] = 0x9a;
  word(call + 1, 0x09e3);
  word(call + 3, resident);
  heap[stack + 0x1c0 - 0x2a] = 12;
  heap[stack + 0x1c0 - 0x2b] = 1;
  for (let record = 0; record < 13; record++)
    heap.set([6, 65, 66, 67, 68, 69, 70], pointer + 2 + 21 * record);

  assert.equal(readCodewordState(heap).prompt?.index, 12);

  // The initial two frames already include the matching caller. Extend the
  // same chain to the scan boundary, then move the duplicate past it.
  for (let frame = 3; frame < 12; frame++) {
    const bp = 0x1c0 + (frame - 3) * 0x40;
    word(stack + bp, bp + 0x40);
  }
  const last = stack + 0x1c0 + 9 * 0x40;
  assert.equal(readCodewordState(heap).prompt?.index, 12, "a complete 12-frame chain can match");
  word(last + 2, 0x0302);
  assert.equal(readCodewordState(heap).prompt, null, "duplicate in frame 12");
  word(last + 2, 0);
  word(last, 0x1c0 + 10 * 0x40);
  word(last + 0x42, 0x0302);
  assert.equal(readCodewordState(heap).prompt, null, "an unseen frame 13 could contain a duplicate");
  word(last + 0x42, 0);
  assert.equal(readCodewordState(heap).prompt, null, "an incomplete chain cannot establish uniqueness");
  word(last, 0xfffc);
  assert.equal(readCodewordState(heap).prompt, null, "an out-of-range continuation is incomplete");
  word(last, last - stack);
  const selfLinkMatches = Boolean(readCodewordState(heap).prompt);
  word(last, last - stack - 0x40);
  const backEdgeMatches = Boolean(readCodewordState(heap).prompt);
  assert.deepEqual({ selfLinkMatches, backEdgeMatches }, { selfLinkMatches: false, backEdgeMatches: false });
  word(last, 0);
  assert.equal(readCodewordState(heap).prompt?.index, 12, "frame 12 can end the chain with zero");
  word(stack + 0x1c2, 0x0302);
  assert.equal(readCodewordState(heap).prompt, null, "ambiguous live frame");
  word(stack + 0x1c2, 0);
  word(stack + 0x100, 0x777);
  assert.equal(readCodewordState(heap).prompt, null, "another BIOS wait with the stale table and stack");
  word(stack + 0x100, 0x31f);
  heap[pointer + 3] = 0;
  assert.equal(readCodewordState(heap).prompt, null, "malformed table");
  heap[pointer + 3] = 65;
  word(base + 0x41c, 0x20);
  assert.equal(readCodewordState(heap).prompt, null, "manual key in the BIOS queue");
});

function fixture(options = {}) {
  let next, reads = 0, ticks = 0, head = 0x1e, occurrence = "fixture";
  const keys = [], table = new Uint8Array(512);
  table.set([65, 66, 67, 68, 69, 70], 3);
  const stop = armCodewordAssist({
    read: () => { reads++; return { state: { ticks, prompt: { head, table, occurrence, index: 0 } } }; },
    press: key => { keys.push(key); },
    canPress: () => true, matches: async () => true, windowTicks: 100,
    schedule: run => { next = run; return run; }, cancel: () => { next = undefined; },
    ...options,
  });
  return {
    stop, keys, advance: () => { head += 2; }, setTicks: value => { ticks = value; },
    replace: () => { occurrence = "another"; }, readCount: () => reads, pending: () => next,
    async step() { const run = next; next = undefined; await run?.(); },
  };
}

test("one confirmed plan types six letters and Return, then schedules and reads nothing", async () => {
  const f = fixture();
  await f.step(); await f.step(); await f.step();
  await f.step();
  assert.deepEqual(f.keys, [65], "does not resend while the BIOS head has not advanced");
  for (let i = 0; i < 6; i++) { f.advance(); await f.step(); }
  assert.deepEqual(f.keys, [65, 66, 67, 68, 69, 70, 257]);
  const reads = f.readCount();
  f.advance();
  await f.step();
  assert.equal(f.pending(), undefined);
  assert.equal(f.readCount(), reads);
});

test("expiry or a different occurrence prevents input and clears the timer", async () => {
  const expired = fixture();
  await expired.step();
  expired.setTicks(100);
  await expired.step();
  assert.deepEqual(expired.keys, []);
  assert.equal(expired.pending(), undefined);
  const changing = fixture();
  await changing.step(); await changing.step();
  changing.replace();
  await changing.step();
  assert.deepEqual(changing.keys, []);
  assert.equal(changing.pending(), undefined);
});

test("disarm cancels queued and in-flight validation before further RAM reads", async () => {
  const hash = Promise.withResolvers(), f = fixture({ matches: () => hash.promise });
  await f.step();
  const step = f.step();
  f.stop();
  hash.resolve(true);
  await step;
  assert.equal(f.pending(), undefined);
  assert.equal(f.readCount(), 2);
  assert.deepEqual(f.keys, []);

  const queued = fixture(), callback = queued.pending();
  queued.stop();
  await callback();
  assert.equal(queued.readCount(), 0);
  assert.equal(queued.pending(), undefined);
});

test("the real pinned digest rejects synthetic records even with a stable prompt", async () => {
  const f = fixture({ matches: undefined });
  await f.step(); await f.step();
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.keys, []);
});

test("LAN HTTP can verify the identical SHA-256 profile with no SubtleCrypto", async () => {
  const bytes = new Uint8Array(514);
  const table = bytes.subarray(1, -1);
  for (let i = 0; i < table.length; i++) table[i] = (i * 17 + (i >>> 8)) & 255;
  const expected = createHash("sha256").update(table).digest("hex");
  assert.equal(await hashCodewordTable(table), expected);
  assert.equal(await hashCodewordTable(table, null), expected);
  table[511] ^= 1;
  const changed = createHash("sha256").update(table).digest("hex");
  assert.notEqual(changed, expected);
  assert.equal(await hashCodewordTable(table, null), changed);
  await assert.rejects(hashCodewordTable(bytes, null), /Invalid codeword table/);
});

test("a missed worker sample allows fresh validation until typing starts", async () => {
  const table = new Uint8Array(512);
  table.set([65, 66, 67, 68, 69, 70], 3);
  const prompt = { head: 30, table, index: 0, occurrence: "fixture" };
  const sample = ticks => ({ state: { ticks, prompt } });
  const sequence = [sample(0), sample(1), null, sample(3), sample(4), sample(5), null];
  let validations = 0;
  const f = fixture({
    read: () => sequence.shift(),
    matches: async () => { validations++; return true; },
  });
  for (let i = 0; i < 5; i++) await f.step();
  assert.equal(validations, 2, "the miss invalidates the earlier plan");
  assert.deepEqual(f.keys, []);
  await f.step();
  assert.deepEqual(f.keys, [65]);
  await f.step();
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.keys, [65]);
});

test("consecutive worker misses are bounded after receiving live state", async () => {
  const samples = [{ state: { ticks: 1, prompt: null } }, null, null, null];
  const f = fixture({ read: () => samples.shift() });
  for (let i = 0; i < 3; i++) {
    await f.step();
    assert.ok(f.pending());
  }
  await f.step();
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.keys, []);
});

test("a prior synchronous sample cannot authorize typing without a fresh exact match", async () => {
  const table = new Uint8Array(512);
  table.set([65, 66, 67, 68, 69, 70], 3);
  const prompt = {head: 30, table, index: 0, occurrence: "fixture"};
  const f = fixture({read: () => ({state: {ticks: 1, prompt: null}, capture: {ticks: 1, prompt}})});
  for (let i = 0; i < 10; i++) await f.step();
  assert.deepEqual(f.keys, []);
  f.stop();
  assert.equal(f.pending(), undefined);
});

test("a cancellation during a worker reply or press does not schedule more reads", async () => {
  const reply = Promise.withResolvers();
  const f = fixture({read: () => reply.promise});
  const step = f.step();
  f.stop();
  reply.resolve({state: {ticks: 1, prompt: null}});
  await step;
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.keys, []);
  const pressed = Promise.withResolvers();
  const sending = fixture({press: () => pressed.promise});
  await sending.step(); await sending.step();
  const key = sending.step();
  sending.stop();
  pressed.resolve();
  await key;
  assert.equal(sending.pending(), undefined);
});

test("an unfocused game and focus lost while sampling cannot issue a key", async () => {
  let focused = false;
  const f = fixture({canPress: () => focused});
  for (let i = 0; i < 5; i++) await f.step();
  assert.deepEqual(f.keys, []);
  focused = true;
  await f.step();
  assert.deepEqual(f.keys, [65]);
  f.advance();
  focused = false;
  await f.step();
  assert.deepEqual(f.keys, [65]);
  f.stop();
  focused = true;
  await f.step();
  assert.deepEqual(f.keys, [65]);
});
