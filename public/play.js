import { armCodewordAssist, readCodewordState } from "./play-codeword.js";

const identity = document.querySelector('meta[name="play-identity"]').content;
const save = document.querySelector("#save");
const load = document.querySelector("#load");
const game = document.querySelector("#game");
const status = document.querySelector("#status");
const saveURL = "/desk/api/play/save";
const headers = { "X-Play-Identity": identity };
let version, manager, busy = false, stopAssist;

const focusGame = () => (window.EJS_emulator?.elements?.parent ?? game).focus();
function updateControls() {
  save.disabled = !manager || version === undefined || busy;
  load.disabled = !manager || busy;
}

async function versionOnStart() {
  const response = await fetch(saveURL, { method: "HEAD", headers, cache: "no-store" });
  if (response.status === 404) version = null;
  else if (response.ok && response.headers.has("etag")) version = response.headers.get("etag");
  else throw new Error("Quick-save storage is unavailable.");
}

async function operation(work) {
  if (!manager || busy) return;
  busy = true;
  updateControls();
  try { await work(); }
  catch (error) { status.textContent = error.message || "Play operation failed."; }
  finally {
    busy = false;
    updateControls();
    focusGame();
  }
}

save.addEventListener("click", () => void operation(async () => {
  if (version === undefined) return;
  let snapshot;
  try {
    snapshot = manager.getState();
    if (!(snapshot instanceof Uint8Array) || !snapshot.byteLength) throw new Error();
  } catch { throw new Error("Could not capture the emulator state."); }
  status.textContent = "Saving…";
  try {
    const response = await fetch(saveURL, {
      method: "PUT", body: snapshot, cache: "no-store",
      headers: { ...headers, "Content-Type": "application/octet-stream",
        ...(version ? { "If-Match": version } : { "If-None-Match": "*" }) },
    });
    if (response.status === 412) throw new Error("A newer quick save exists. Quick Load before saving again.");
    if (response.status !== 204 || !response.headers.has("etag")) throw new Error();
    version = response.headers.get("etag");
  } catch (error) {
    version = undefined;
    throw new Error(error.message.startsWith("A newer quick save") ? error.message :
      "Save not confirmed. Use Quick Load to check the server copy.");
  }
  status.textContent = "Quick save confirmed.";
}));

load.addEventListener("click", () => {
  stopAssist?.();
  void operation(loadSave);
});

async function loadSave() {
  status.textContent = "Fetching quick save…";
  const response = await fetch(saveURL, { headers, cache: "no-store" });
  if (response.status === 404) {
    // An uncertain initial upload may have had no effect.
    version = null;
    throw new Error("No quick save is available.");
  }
  const etag = response.headers.get("etag");
  if (!response.ok || !etag) throw new Error("Could not fetch the quick save.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.byteLength) throw new Error("The saved state is empty.");
  try { manager.loadState(bytes); }
  catch { throw new Error("The emulator could not load this state."); }
  version = etag;
  // The pinned frontend's native load API exposes no reliable outcome.
  status.textContent = "Restore sent to the emulator. Check the game scene.";
}

const heldKeys = new Map();
game.addEventListener("keydown", event => {
  if (event.isTrusted) heldKeys.set(event.code, event);
}, true);
game.addEventListener("keyup", event => heldKeys.delete(event.code), true);
function releaseKeys() {
  for (const event of heldKeys.values()) {
    event.target.dispatchEvent(new KeyboardEvent("keyup", {
      bubbles: true, cancelable: true, key: event.key, code: event.code,
      keyCode: event.keyCode, which: event.which, location: event.location,
    }));
  }
  heldKeys.clear();
}
window.addEventListener("blur", releaseKeys);
game.addEventListener("focusout", event => {
  if (!game.contains(event.relatedTarget)) releaseKeys();
});

window.addEventListener("pagehide", () => stopAssist?.());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopAssist?.();
});
window.addEventListener("keydown", event => {
  if (event.isTrusted) stopAssist?.();
}, true);

function beginAssist(emulator) {
  const core = new URL("./data/cores/dosbox_pure-thread-legacy-wasm.data", location.href).href;
  if (stopAssist || document.hidden || !performance.getEntriesByName(core, "resource").length) return;
  stopAssist = armCodewordAssist({
    read: () => readCodewordState(manager.Module.HEAPU8),
    canPress: () => !busy && !emulator.paused && document.hasFocus() &&
      game.contains(document.activeElement) && !emulator.isPopupOpen() &&
      emulator.settingsMenu.style.display === "none",
    press(keyCode) {
      const key = keyCode === 13 ? "Enter" : String.fromCharCode(keyCode).toLowerCase();
      const code = keyCode === 13 ? key : "Key" + key.toUpperCase();
      for (const type of ["keydown", "keyup"])
        emulator.canvas.dispatchEvent(new KeyboardEvent(type, {
          key, code, keyCode, which: keyCode, bubbles: true, cancelable: true,
        }));
    },
  });
}

if (!crossOriginIsolated || typeof SharedArrayBuffer !== "function") {
  status.textContent = "Play needs a desktop browser with Document Isolation Policy, such as Chrome 137 or later.";
} else {
  Object.assign(window, {
    EJS_player: "#game",
    EJS_core: "dosbox_pure",
    EJS_gameUrl: new URL("./game.dosz", location.href).href,
    EJS_pathtodata: new URL("./data/", location.href).href,
    EJS_threads: true,
    EJS_disableAutoLang: false,
    EJS_disableDatabases: true,
    EJS_disableLocalStorage: true,
    EJS_Buttons: { saveState: false, loadState: false, cacheManager: false, netplay: false },
    EJS_ready: () => { status.textContent = "Press Start to play."; },
    EJS_onGameStart: async () => {
      const emulator = window.EJS_emulator;
      manager = emulator.gameManager;
      beginAssist(emulator);
      status.textContent = "Playing";
      try { await versionOnStart(); }
      catch { status.textContent = "Quick-save storage is unavailable. Try Quick Load to reconnect."; }
      updateControls();
    },
  });
  const loader = document.createElement("script");
  loader.src = "./data/loader.js";
  loader.onerror = () => { status.textContent = "The Play emulator could not load."; };
  document.head.append(loader);
}
