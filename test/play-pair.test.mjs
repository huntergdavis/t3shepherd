import test from "node:test";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {readPairState} from "../lib/play-worker.mjs";
import {readPairRuntime} from "../lib/play-runtime.mjs";
import {compareState, difference, pairKey} from "../public/play-pair.js";

test("comparison is optional and refuses unverified assets", () => {
  assert.equal(readPairRuntime("relative"), null);
  assert.equal(readPairRuntime(import.meta.dirname), null);
});

// Opt in with a private fixture; never print the loader or WASM on failure.
test("native43 accepts the unchanged loader and corrected WASM as one pair",
  {skip: !process.env.PLAY_PAIR_FIXTURE_DIR}, () => {
    const pair = readPairRuntime(process.env.PLAY_PAIR_FIXTURE_DIR);
    assert.ok(pair);
    assert.deepEqual(pair.map(([name, bytes]) => [
      name, bytes.length, createHash("sha256").update(bytes).digest("hex"),
    ]), [
      ["pair/game.mjs", 145255, "1aa5174f216df5c52a00ddf99b827105b18d6dbca25429f59b4077c806616be8"],
      ["pair/game.wasm", 823433, "652525f91a8ccf2fab9b17f74d1e1e49be07c3b403720f221a12b48761d87b6d"],
    ]);
  });

test("paired worker resolves only the pinned DS and follows live party records", () => {
  const heap = new Uint8Array(24 * 1024 * 1024);
  const view = new DataView(heap.buffer);
  const word = (p, x) => view.setUint16(p, x, true);
  const dword = (p, x) => view.setUint32(p, x, true);
  const ram = 0x200000, ds = ram + 0x10000;
  dword(488096, ram);
  word(21592366, 0x1000);
  dword(21592388, 0x10000);
  word(ram + 0x41a, 30);
  word(ram + 0x41c, 30);
  word(ds + 0x49d4, 0x2000);
  word(ds + 0x49d8, 0x3000);
  word(ram + 0x3067c, 2);
  word(ds + 0x5d98, 0x4000);
  word(ram + 0x40000 + 262, 0x4200);
  heap[ram + 0x40000 + 283] = 9;
  heap[ram + 0x42000 + 283] = 17;
  word(ram + 0x20000 + 402, 11);
  word(ram + 0x20000 + 400, 5);
  word(ram + 0x20000 + 398, 3);
  dword(ds + 0x4428, 0xfedcba98);
  dword(ram + 0x46c, 70010);
  heap.set([8, 9, 4], ds + 0x6aad);
  heap[ds + 0x84dc] = 20;
  assert.equal(readPairState(heap), null);
  for (let i = 0; i < 13; i++) heap[ds + 2 + i * 21] = 6;
  const sample = readPairState(heap);
  assert.equal(sample.empty, true);
  assert.deepEqual(sample.state, {x:8, y:9, facing:4, map:20, clock:[11,53],
    seed:0xfedcba98, ticks:70010, size:2, hp:[9,17]});
  word(ram + 0x41c, 32);
  assert.equal(readPairState(heap).empty, false);
  word(ram + 0x40000 + 262, 0xffff);
  assert.equal(readPairState(heap), null);
  assert.equal(readPairState(heap.subarray(0, 128)), null);
});

test("RGB differences count once per pixel, independent of alpha", () => {
  const a = new Uint8Array(256000), b = a.slice();
  b.set([1,2,3,0,0,0,0,255]);
  b[b.length-2] = 2;
  const result = difference(a, b);
  assert.equal(result.count, 2);
  assert.deepEqual([...result.pixels.slice(0,8)], [255,0,0,255,0,0,0,255]);
  assert.deepEqual([...result.pixels.slice(-4)], [255,0,0,255]);
  assert.throws(() => difference(a, b.subarray(1)));
  assert.deepEqual(compareState({seed:1, ticks:1, hp:[5]}, {seed:2, ticks:3, hp:[4]}), ["seed","hp"]);
});

test("single input maps to js-dos keys and DOS read-key bytes", () => {
  assert.deepEqual(pairKey("KeyA"), [65, 65]);
  assert.deepEqual(pairKey("Enter"), [257, 13]);
  assert.deepEqual(pairKey("ArrowUp"), [328, 0x4800]);
  assert.deepEqual(pairKey("Numpad8"), pairKey("ArrowUp"));
  assert.equal(pairKey("Meta"), null);
});
