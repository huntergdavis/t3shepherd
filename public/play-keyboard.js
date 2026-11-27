// Public emulators 8.4.1 key codes for the real DOS keypad.
const arrows = new Map([["ArrowUp", 328], ["ArrowDown", 322], ["ArrowLeft", 324], ["ArrowRight", 326]]);
const keypad = new Map([["Numpad8", 328], ["Numpad2", 322], ["Numpad4", 324], ["Numpad6", 326]]);

export function installGameKeyboard(game, getClient, canPlay) {
  const held = new Map();
  const gameplay = target => target === game || target === game.querySelector("canvas");
  const send = (code, down) => getClient()?.sendKeyEvent(code, down);

  function handle(event) {
    if (!event.isTrusted) return;
    const down = event.type === "keydown";
    const prior = held.get(event.code);
    const key = prior ?? (event.location === 0 ? arrows.get(event.code) :
      event.location === 3 ? keypad.get(event.code) : undefined);
    if (key === undefined || (!prior && (!down || !gameplay(event.target) || !canPlay()))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (down) {
      // The backend gets one down and implements DOS typematic for held keys.
      if (prior) return;
      const shared = [...held.values()].includes(key);
      held.set(event.code, key);
      if (!shared) send(key, true);
    } else {
      held.delete(event.code);
      if (![...held.values()].includes(key)) send(key, false);
    }
  }

  function release() {
    for (const key of new Set(held.values())) send(key, false);
    held.clear();
  }

  function stopAtControls(event) {
    // The pinned player's ordinary keyboard handler is on window in bubble.
    // Controls still receive the event and retain their native default action.
    if (!gameplay(event.target)) event.stopPropagation();
  }

  window.addEventListener("keydown", handle, true);
  window.addEventListener("keyup", handle, true);
  document.addEventListener("keydown", stopAtControls);
  document.addEventListener("keyup", stopAtControls);
  window.addEventListener("blur", release);
  game.addEventListener("focusout", event => {
    if (!gameplay(event.relatedTarget)) release();
  });
  return release;
}
