import assert from "node:assert/strict";
import test from "node:test";
import { installGameKeyboard } from "../public/play-keyboard.js";

function fixture(t) {
  const windowEvents = new Map(), documentEvents = new Map(), gameEvents = new Map(), input = [];
  const canvas = {}, control = {}, outside = {};
  const game = {
    querySelector: () => canvas,
    addEventListener: (type, handler) => gameEvents.set(type, handler),
  };
  for (const [name, events] of [["window", windowEvents], ["document", documentEvents]]) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      value: {addEventListener: (type, handler) => events.set(type, handler)}, configurable: true,
    });
    t.after(() => prior ? Object.defineProperty(globalThis, name, prior) : delete globalThis[name]);
  }
  let active = true;
  const release = installGameKeyboard(game, () => ({sendKeyEvent: (...args) => input.push(args)}), () => active);
  function key(type, code, options = {}) {
    const event = {
      type, code, location: 0, isTrusted: true, target: game,
      preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
      stopPropagation() { this.stopped = true; },
      ...options,
    };
    windowEvents.get(type)(event);
    return event;
  }
  return {input, key, release, windowEvents, documentEvents, gameEvents, canvas, control, outside,
    pause: () => { active = false; },
  };
}

test("physical arrows produce held DOS keypad codes and one matching release", t => {
  const f = fixture(t);
  for (const [arrow, code] of [["ArrowUp",328], ["ArrowDown",322], ["ArrowLeft",324], ["ArrowRight",326]]) {
    assert.ok(f.key("keydown", arrow, {target: f.canvas}).prevented);
    assert.ok(f.key("keydown", arrow, {target: f.canvas, repeat: true}).prevented);
    assert.ok(f.key("keyup", arrow).prevented);
    assert.deepEqual(f.input.splice(0), [[code,true], [code,false]]);
  }
});

test("outside and synthetic arrows are untouched and controls keep their defaults", t => {
  const f = fixture(t);
  for (const options of [{target:f.control}, {target:f.outside}, {isTrusted:false}]) {
    for (const type of ["keydown", "keyup"]) {
      const event = f.key(type, "ArrowUp", options);
      assert.equal(event.prevented, undefined);
      if (options.target) {
        f.documentEvents.get(type)(event);
        assert.equal(event.prevented, undefined);
        assert.equal(event.stopped, true);
      }
    }
  }
  assert.deepEqual(f.input, []);
});

test("original mapping survives pause until keyup", t => {
  const f = fixture(t);
  f.key("keydown", "ArrowRight");
  f.pause();
  f.key("keyup", "ArrowRight");
  assert.equal(f.key("keydown", "ArrowUp").prevented, undefined);
  assert.deepEqual(f.input, [[326,true], [326,false]]);
});

test("physical keypad and its arrow share a held key without duplicate downs or early releases", t => {
  const f = fixture(t);
  const pad = {location:3};
  f.key("keydown", "Numpad8", pad);
  f.key("keydown", "ArrowUp");
  f.key("keyup", "Numpad8", pad);
  assert.deepEqual(f.input, [[328,true]]);
  f.key("keyup", "ArrowUp");
  assert.deepEqual(f.input, [[328,true], [328,false]]);
});

test("moving focus to a slider releases the shared key once and its repeat stays native", t => {
  const f = fixture(t);
  f.key("keydown", "ArrowLeft");
  f.key("keydown", "Numpad4", {location:3});
  f.gameEvents.get("focusout")({relatedTarget:f.canvas});
  assert.deepEqual(f.input, [[324,true]]);
  f.gameEvents.get("focusout")({relatedTarget:f.control});
  f.windowEvents.get("blur")();
  f.release();
  assert.deepEqual(f.input, [[324,true], [324,false]]);
  assert.equal(f.key("keydown", "ArrowLeft", {target:f.control, repeat:true}).prevented, undefined);
});

test("held native letter and modifier are released on same-document control focus", t => {
  const f = fixture(t);
  const native = [];
  window.dispatchEvent = event => native.push([event.type, event.code, event.keyCode, event.location]);
  const original = globalThis.KeyboardEvent;
  globalThis.KeyboardEvent = class { constructor(type, init) { Object.assign(this, {type, ...init}); } };
  t.after(() => { globalThis.KeyboardEvent = original; });
  assert.equal(f.key("keydown", "KeyA", {key:"a",keyCode:65}).prevented, undefined);
  assert.equal(f.key("keydown", "ShiftLeft", {key:"Shift",keyCode:16,location:1}).prevented, undefined);
  f.gameEvents.get("focusout")({relatedTarget:f.control});
  assert.deepEqual(native, [["keyup","KeyA",65,0],["keyup","ShiftLeft",16,1]]);
  for (const code of ["KeyA", "ShiftLeft"]) {
    const event = f.key("keyup", code, {target:f.control});
    f.documentEvents.get("keyup")(event);
    assert.equal(event.prevented, undefined);
  }
  f.windowEvents.get("blur")();
  assert.equal(native.length, 2);
});
