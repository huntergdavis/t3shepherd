import assert from "node:assert/strict";
import test from "node:test";
import { installDeskResize } from "../public/desk-resize.js";

function fixture(t) {
  const handlers = new Map(), aria = new Map();
  let height = 320, capture, publish;
  const handle = {
    addEventListener: (type, cb) => handlers.set(type, cb),
    setAttribute: (key, value) => aria.set(key, Number(value)),
    setPointerCapture: id => { capture = id; },
    hasPointerCapture: id => capture === id,
    releasePointerCapture: () => { capture = undefined; },
  };
  const upper = {
    minHeight: "96px",
    getBoundingClientRect: () => ({ height }),
    style: { setProperty: (_name, value) => { height = parseFloat(value); } },
  };
  const workspace = { hidden: false, minHeight: "192px", getBoundingClientRect: () => ({ height: 800 - height }) };
  for (const [key, value] of Object.entries({
    getComputedStyle: element => ({ minHeight: element.minHeight }),
    ResizeObserver: class { constructor(onResize) { publish = onResize; } observe() {} },
  })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  installDeskResize(handle, upper, workspace);
  const move = (type, clientY, pointerId = 1) => handlers.get(type)({ pointerId, clientY, button: 0 });
  const key = name => {
    let prevented = false;
    handlers.get("keydown")({ key: name, preventDefault() { prevented = true; } });
    return prevented;
  };
  return { aria, move, key, height: () => height, captured: () => capture,
    hideWorkspace() { workspace.hidden = true; publish(); } };
}

test("the shared boundary trades height and clamps the upper region and Workspace", t => {
  const f = fixture(t);
  f.move("pointerdown", 320);
  assert.equal(f.captured(), 1);
  f.move("pointermove", 440, 2);
  assert.equal(f.height(), 320);
  f.move("pointermove", 440);
  assert.equal(f.height(), 440);
  f.move("pointermove", 900);
  assert.equal(f.height(), 608);
  f.move("pointermove", 0);
  assert.equal(f.height(), 96);
  f.move("lostpointercapture", 0);
  f.move("pointermove", 440);
  assert.equal(f.height(), 96);
  assert.equal(f.aria.get("aria-valuenow"), f.aria.get("aria-valuemin"));
});

test("keyboard resize respects the same bounds and hiding Workspace cancels a drag", t => {
  const f = fixture(t);
  assert.equal(f.key("ArrowDown"), true);
  assert.equal(f.height(), 344);
  f.key("End");
  assert.equal(f.aria.get("aria-valuenow"), f.aria.get("aria-valuemax"));
  f.key("Home");
  assert.equal(f.height(), 96);
  f.move("pointerdown", 96);
  f.hideWorkspace();
  assert.equal(f.captured(), undefined);
  f.move("pointermove", 440);
  assert.equal(f.key("ArrowDown"), false);
  assert.equal(f.height(), 96);
});
