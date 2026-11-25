const arrows = new Map([
  ["ArrowUp", "8"],
  ["ArrowDown", "2"],
  ["ArrowLeft", "4"],
  ["ArrowRight", "6"],
]);
const keypadCodes = new Set([...arrows.values()].map(digit => "Numpad" + digit));

function sendKey(target, type, { key, code, keyCode, location }, repeat = false) {
  target.dispatchEvent(new KeyboardEvent(type, {
    key, code, keyCode, which: keyCode, location, repeat, bubbles: true, cancelable: true,
  }));
}

function isGameplayTarget(target, emulator) {
  return Boolean(emulator && (target === emulator.elements.parent || target === emulator.canvas));
}

export function installGameKeyboard(game, getEmulator, canRemap = () => true) {
  const held = new Map();

  function handleKey(event) {
    if (!event.isTrusted) return;
    const emulator = getEmulator();
    if (!isGameplayTarget(event.target, emulator)) return;
    const down = event.type === "keydown";
    const previous = held.get(event.code);
    const digit = event.location === 0 ? arrows.get(event.code) : undefined;
    const mapped = previous?.mapped ?? Boolean(digit && down && canRemap(emulator));
    const key = previous?.key ?? (mapped ? {
      key: digit, code: "Numpad" + digit, keyCode: 96 + Number(digit), location: 3,
    } : event);
    const target = previous?.target ?? (mapped ? emulator.canvas : event.target);
    if (down) held.set(event.code, { key, target, mapped });
    else held.delete(event.code);
    // The real keypad key and its arrow alias can be held at the same time.
    const sharedRelease = !down && keypadCodes.has(key.code) &&
      [...held.values()].some(other => other.key.code === key.code);
    if (!mapped && !sharedRelease) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (!sharedRelease) sendKey(target, event.type, key, event.repeat);
  }

  function releaseKeys() {
    const keys = [...held.values()];
    held.clear();
    const released = new Set();
    for (const { key, target } of keys) {
      if (released.has(key.code)) continue;
      released.add(key.code);
      sendKey(target, "keyup", key);
    }
  }

  function stopControlArrowAtGame(event) {
    const emulator = getEmulator();
    // Let the control handle the native event before it reaches the emulator.
    if (emulator && event.isTrusted && event.location === 0 && arrows.has(event.code) &&
        !isGameplayTarget(event.target, emulator)) event.stopImmediatePropagation();
  }

  game.addEventListener("keydown", stopControlArrowAtGame);
  game.addEventListener("keyup", stopControlArrowAtGame);
  window.addEventListener("keydown", handleKey, true);
  window.addEventListener("keyup", handleKey, true);
  window.addEventListener("blur", releaseKeys);
  game.addEventListener("focusout", event => {
    if (!isGameplayTarget(event.relatedTarget, getEmulator())) releaseKeys();
  });
}
