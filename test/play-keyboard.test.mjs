import assert from "node:assert/strict";
import test from "node:test";
import { installGameKeyboard } from "../public/play-keyboard.js";

function fixture(t) {
  const handlers = new Map(), gameHandlers = new Map(), input = [];
  function target() {
    return { dispatchEvent(event) { input.push(event); } };
  }

  const canvas = target(), parent = target(), control = target(), outside = target();
  const game = {
    contains: node => [canvas, parent, control].includes(node),
    addEventListener: (type, handler) => gameHandlers.set(type, handler),
  };
  const globals = {
    window: { addEventListener: (type, handler) => handlers.set(type, handler) },
    KeyboardEvent: class { constructor(type, init) { Object.assign(this, { type, ...init }); } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => prior ? Object.defineProperty(globalThis, name, prior) : delete globalThis[name]);
  }
  const emulator = { canvas, elements: { parent } };
  let active = true;
  installGameKeyboard(game, () => emulator, () => active);

  function key(type, code, options = {}) {
    const event = {
      type, code, key: code, location: 0, isTrusted: true, target: parent,
      preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
      ...options,
    };
    handlers.get(type)(event);
    return event;
  }
  return { input, key, handlers, gameHandlers, canvas, parent, control, outside, pause: () => { active = false; } };
}

function shape({ type, key, code, keyCode, which, location, repeat }) {
  return [type, key, code, keyCode, which, location, repeat];
}

test("focused physical arrows emit keypad identity, matching keyup and repeat", t => {
  const f = fixture(t);
  for (const [arrow, digit, legacy] of [
    ["ArrowUp", "8", 104], ["ArrowDown", "2", 98], ["ArrowLeft", "4", 100], ["ArrowRight", "6", 102],
  ]) {
    for (const [type, repeat] of [["keydown", false], ["keydown", true], ["keyup", false]]) {
      const event = f.key(type, arrow, { repeat, target: f.canvas });
      assert.equal(event.prevented, true);
      assert.equal(event.stopped, true);
      assert.deepEqual(shape(f.input.pop()), [type, digit, "Numpad" + digit, legacy, legacy, 3, repeat]);
    }
  }
});

test("physical numpad, synthetic events, and arrows on controls or outside Play pass through", t => {
  const f = fixture(t);
  for (const options of [
    { code: "Numpad8", key: "ArrowUp", keyCode: 38, location: 3 },
    { target: f.control },
    { target: f.outside },
    { isTrusted: false },
  ]) {
    const code = options.code ?? "ArrowUp";
    for (const type of ["keydown", "keyup"]) assert.equal(f.key(type, code, options).prevented, undefined);
  }
  assert.deepEqual(f.input, []);
});

test("focus loss releases the translated key once and uses the original keypad location", t => {
  const f = fixture(t);
  f.key("keydown", "ArrowLeft");
  f.gameHandlers.get("focusout")({ relatedTarget: f.outside });
  f.handlers.get("blur")();
  assert.deepEqual(f.input.map(shape), [
    ["keydown", "4", "Numpad4", 100, 100, 3, false],
    ["keyup", "4", "Numpad4", 100, 100, 3, false],
  ]);
});

test("a keyup still uses its original mapping after the emulator pauses", t => {
  const f = fixture(t);
  f.key("keydown", "ArrowRight");
  f.pause();
  f.key("keyup", "ArrowRight");
  assert.equal(f.key("keydown", "ArrowUp").prevented, undefined);
  assert.deepEqual(f.input.map(event => [event.type, event.code]), [
    ["keydown", "Numpad6"], ["keyup", "Numpad6"],
  ]);
});

test("a keypad key remains held until both physical sources are released", t => {
  const f = fixture(t);
  const pad = { key: "8", location: 3, keyCode: 104 };
  for (const first of ["ArrowUp", "Numpad8"]) {
    f.key("keydown", "ArrowUp");
    assert.equal(f.key("keydown", "Numpad8", pad).prevented, undefined);
    assert.equal(f.key("keyup", first, first === "Numpad8" ? pad : {}).prevented, true);
    assert.deepEqual(f.input.map(event => event.type), ["keydown"]);
    const last = first === "ArrowUp" ? "Numpad8" : "ArrowUp";
    const release = f.key("keyup", last, last === "Numpad8" ? pad : {});
    assert.equal(Boolean(release.prevented), last === "ArrowUp");
    assert.equal(f.input.filter(event => event.type === "keyup").length, Number(last === "ArrowUp"));
    f.input.length = 0;
  }
  f.key("keydown", "ArrowUp");
  f.key("keydown", "Numpad8", pad);
  f.handlers.get("blur")();
  assert.deepEqual(f.input.map(event => [event.type, event.code]), [
    ["keydown", "Numpad8"], ["keyup", "Numpad8"],
  ]);
});

test("moving from gameplay to a descendant slider releases the keypad and passes native repeats", t => {
  const f = fixture(t);
  f.key("keydown", "ArrowLeft");
  f.key("keydown", "Numpad4", { key: "4", keyCode: 100, location: 3 });
  f.gameHandlers.get("focusout")({ target: f.parent, relatedTarget: f.canvas });
  assert.deepEqual(f.input.map(event => event.type), ["keydown"]);
  f.gameHandlers.get("focusout")({ target: f.canvas, relatedTarget: f.control });
  assert.deepEqual(f.input.map(event => [event.type, event.code]), [
    ["keydown", "Numpad4"], ["keyup", "Numpad4"],
  ]);
  for (const [type, repeat] of [["keydown", true], ["keyup", false]]) {
    const event = f.key(type, "ArrowLeft", { target: f.control, repeat });
    assert.equal(event.prevented, undefined);
    assert.equal(event.stopped, undefined);
    // The slider can use the event before its bubble reaches the game wrapper.
    f.gameHandlers.get(type)(event);
    assert.equal(event.prevented, undefined);
    assert.equal(event.stopped, true);
  }
  f.handlers.get("blur")();
  assert.equal(f.input.length, 2);
});
