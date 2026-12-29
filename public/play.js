import { armCodewordAssist } from "./play-codeword.js";
import { installGameKeyboard, isGameTarget } from "./play-keyboard.js";
import { readQuickLoad } from "./play-restore.js";

const identity = document.querySelector('meta[name="play-identity"]').content;
const menu = document.querySelector("#play-menu");
const menuToggle = menu.querySelector("summary");
const save = document.querySelector("#save");
const load = document.querySelector("#load");
const game = document.querySelector("#game");
const status = document.querySelector("#status");
const pairButton = document.querySelector("#pair");
const available = document.querySelector('meta[name="play-pair"]').content === "yes";
let paired = false;
pairButton.hidden = !available;
pairButton.disabled = true;
pairButton.addEventListener("click", () => {
  if (!paired) {
    if (busy || booting || !client) return;
    disarm();
    releaseKeys();
    client.pause();
  }
  port.postMessage({type: paired ? "solo" : "pair", identity});
});
const assist = document.querySelector("#assist");
const saveURL = "/desk/api/play/save";
const request = options => fetch(saveURL, { headers, cache: "no-store",
  signal: AbortSignal.timeout(20_000), ...options });
function deadline(promise, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 15_000);
  })]).finally(() => clearTimeout(timer));
}
const headers = { "X-Play-Identity": identity };
const zip = bytes => bytes instanceof Uint8Array && bytes[0] === 0x50 && bytes[1] === 0x4b &&
  bytes[2] === 0x03 && bytes[3] === 0x04;
let version, client, config, busy = false, booting = false, restoreWorker, port, pendingLoad;
let disarmed = document.hidden, stopAssist = () => {}, releaseAssistKey = () => {};
const gameFocused = () => document.hasFocus() && isGameTarget(game, document.activeElement);

const focusGame = () => {
  menu.open = false;
  game.focus({ preventScroll: true });
};
function controls() {
  pairButton.disabled = !paired && (!client || busy || booting);
  save.disabled = paired || !client || version === undefined || busy || booting;
  load.disabled = paired || !client || busy || booting;
}

function disarm() {
  disarmed = true;
  stopAssist();
  releaseAssistKey();
}
window.addEventListener("keydown", event => {
  if (event.isTrusted && isGameTarget(game, event.target)) disarm();
}, true);
game.addEventListener("focusout", event => {
  if (isGameTarget(game, event.target) && !isGameTarget(game, event.relatedTarget)) disarm();
});
game.addEventListener("pointerdown", event => {
  // Clicking the canvas can be how the player gives the game focus.
  if (event.isTrusted && isGameTarget(game, event.target)) focusGame();
});
window.addEventListener("blur", disarm);
window.addEventListener("pagehide", () => { disarm(); restoreWorker?.(); });
document.addEventListener("visibilitychange", () => { if (document.hidden) disarm(); });
game.addEventListener("focusin", event => {
  if (isGameTarget(game, event.target)) menu.open = false;
});
menuToggle.addEventListener("click", event => {
  if (event.isTrusted) menuToggle.focus({ preventScroll: true });
});
menu.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !menu.open) return;
  event.preventDefault();
  menu.open = false;
  menuToggle.focus({ preventScroll: true });
});
const releaseKeys = installGameKeyboard(game, () => client, () => Boolean(!paired && client && !busy && !booting));

async function validArchive(archive) {
  if (!zip(archive)) return false;
  const savedConfig = await deadline(window.emulators.bundleConfig(archive), "Could not inspect the DOS archive.");
  return savedConfig?.dosboxConf === config.dosboxConf;
}

async function versionOnStart() {
  const response = await request({method: "HEAD"});
  if (response.status === 404) version = null;
  else if (response.ok && response.headers.has("etag")) version = response.headers.get("etag");
  else throw new Error("Quick-save storage is unavailable.");
}

async function operation(work) {
  if (!client || busy || booting) return;
  busy = true;
  releaseKeys();
  if (menu.open) menuToggle.focus({ preventScroll: true });
  controls();
  try { await work(); }
  catch (error) { status.textContent = error.message || "Play operation failed."; }
  finally {
    busy = false;
    controls();
  }
}

save.addEventListener("click", () => {
  disarm();
  void operation(async () => {
    if (version === undefined) return;
    status.textContent = "Saving DOS files…";
    const snapshot = await deadline(client.persist(false), "Could not capture the DOS files. Previous save kept.");
    if (!await validArchive(snapshot)) throw new Error("Could not capture the DOS files. Previous save kept.");
    try {
      const response = await request({
        method: "PUT", body: snapshot,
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
    status.textContent = "Quick save confirmed. You can reload or close Play.";
  });
});

load.addEventListener("click", () => {
  disarm();
  void operation(async () => {
    status.textContent = "Fetching quick save…";
    const selected = await readQuickLoad(request, validArchive);
    if (!selected) {
      version = null;
      throw new Error("No quick save is available.");
    }
    const {revision, archive} = selected;
    status.textContent = "Opening the verified save…";
    await new Promise((_, reject) => {
      pendingLoad = reject;
      port.postMessage({type:"stage", identity, revision, archive}, [archive.buffer]);
    });
  });
});

function observeWorker(onWorker) {
  const NativeWorker = window.Worker;
  const TemporaryWorker = class extends NativeWorker {
    postMessage(message, ...rest) {
      super.postMessage(message, ...rest);
      if (message?.name !== "wc-run") return;
      cleanup();
      onWorker(this);
    }
  };
  function cleanup() {
    if (window.Worker === TemporaryWorker) window.Worker = NativeWorker;
  }
  window.Worker = TemporaryWorker;
  return cleanup;
}

function beginAssist(worker, onOutcome = () => {}) {
  if (disarmed || !worker) {
    worker?.postMessage({ name: "desk-play-stop" });
    assist.textContent = "Manual code entry is available.";
    onOutcome("manual");
    return;
  }
  let seq = 0, pending, stop;
  const messages = new AbortController();
  worker.addEventListener("message", event => {
    if (event.data?.name !== "desk-play-sample") return;
    event.stopImmediatePropagation();
    if (event.data.id === seq) pending?.(event.data);
  }, { capture: true, signal: messages.signal });
  const wallTimer = setTimeout(() => stop("unavailable"), 240_000);
  const showPrompt = () => {
    assist.textContent = gameFocused() ? "Codeword prompt found. Checking live input…" :
      "Codeword prompt found. Click the game to enter it.";
  };
  assist.textContent = "Watching for the codeword prompt…";
  stop = armCodewordAssist({
    read: () => new Promise(resolve => {
      const id = ++seq;
      const timeout = setTimeout(() => pending?.(null), 1800);
      pending = result => {
        clearTimeout(timeout);
        pending = undefined;
        resolve(result);
      };
      worker.postMessage({ name: "desk-play-sample", id });
    }),
    canPress: () => !busy && !menu.open && !document.hidden && !disarmed && gameFocused(),
    press: key => new Promise(resolve => {
      client.sendKeyEvent(key, true);
      const timer = setTimeout(() => releaseAssistKey(), 32);
      releaseAssistKey = () => {
        clearTimeout(timer);
        releaseAssistKey = () => {};
        client?.sendKeyEvent(key, false);
        resolve();
      };
    }),
    onPrompt() {
      showPrompt();
      game.addEventListener("focusin", showPrompt, {signal:messages.signal});
    },
    onStop(outcome) {
      onOutcome(outcome);
      disarmed = true;
      messages.abort();
      clearTimeout(wallTimer);
      pending?.(null);
      worker.postMessage({ name: "desk-play-stop" });
      assist.textContent = outcome === "entered" ? "Codeword entered once." :
        "Codeword assist stopped. Manual entry is available.";
    },
  });
  stopAssist = stop;
}

function start(archive, revision) {
  const restored = revision !== undefined;
  let worker;
  booting = true;
  controls();
  status.textContent = restored ? "Restarting DOS with saved files…" : "Starting DOS…";
  restoreWorker = observeWorker(value => { worker = value; });
  const surface = document.createElement("div");
  surface.className = "play-engine";
  game.replaceChildren(surface);
  const player = window.Dos(surface, {
    dosboxConf: config.dosboxConf, jsdosConf: config.jsdosConf, initFs: [archive],
    pathPrefix: new URL("./vendor/", location.href).href,
    backend: "dosbox", workerThread: true, backendLocked: true, offscreenCanvas: false,
    autoStart: true, autoSave: false, quickSave: false, renderBackend: "canvas",
    fsChanges: { local: false, pull: async () => null },
    onEvent(event, ci) {
      if (event !== "ci-ready" || !ci || client) return;
      client = ci;
      booting = false;
      restoreWorker();
      beginAssist(worker);
      controls();
      status.textContent = restored ? "DOS restarted with saved files. Open your save in the game." :
        version === undefined ? "Playing. Quick-save storage is unavailable." : "Playing.";
      if (restored) {
        void request({method:"HEAD"}).then(response => {
          if (!response.ok || response.headers.get("etag") !== revision) throw new Error();
          port.postMessage({type:"restore-ready", identity, revision});
        }).catch(() => port.postMessage({type:"restore-failed", identity}));
      }
    },
  });
  player.setNoCloud(true);
}

async function setup(restore) {
  if (!restore) {
    try { await versionOnStart(); } catch { /* Keep manual Play available. */ }
  }
  const response = await fetch("./game.jsdos", { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error();
  const media = new Uint8Array(await response.arrayBuffer());
  window.emulators.pathPrefix = new URL("./vendor/", location.href).href;
  config = await window.emulators.bundleConfig(media);
  if (!config?.dosboxConf) throw new Error();
  if (paired) {
    const {startPair} = await import("./play-pair.js");
    let pairedWorker, outcome;
    restoreWorker = observeWorker(value => { pairedWorker = value; });
    client = await window.emulators.dosboxWorker(media);
    restoreWorker();
    beginAssist(pairedWorker, result => { outcome = result; });
    await startPair({client, worker: pairedWorker, game, identity, focusGame, bootOutcome: () => outcome});
  } else if (restore) {
    if (!await validArchive(restore.archive)) throw new Error();
    version = restore.revision;
    start(restore.archive, version);
  } else {
    start(media);
  }
}
function boot(restore) {
  void setup(restore).catch(() => {
    restoreWorker?.();
    status.textContent = "Could not start Play with the configured DOS bundle.";
    if (paired) document.querySelector("#comparison").textContent = "Could not start comparison.";
    if (restore) port.postMessage({type:"restore-failed", identity});
  });
}

function connect(event) {
  if (event.source !== window.parent || event.origin !== location.origin ||
      event.data?.type !== "desk-play-connect" || event.data.identity !== identity || !event.ports[0]) return;
  window.removeEventListener("message", connect);
  port = event.ports[0];
  const restoring = event.data.restore === true;
  paired = available && event.data.paired === true && !restoring;
  if (paired) {
    const restart = document.querySelector("#restart");
    restart.disabled = false;
    restart.onclick = () => port.postMessage({type:"restart", identity});
    pairButton.textContent = "Return to solo";
    pairButton.disabled = false;
    menu.hidden = true;
    document.querySelector("#pair-controls").hidden = false;
    document.body.classList.add("paired");
    focusGame();
  }
  if (restoring) disarm();
  let restorePending = restoring;
  port.onmessage = ({data}) => {
    if (data?.identity !== identity) return;
    if (data.type === "resume" && !paired) {
      client?.resume();
      focusGame();
    } else if (data.type === "restore" && restorePending) {
      restorePending = false;
      boot(data);
    } else if (data.type === "activated" && restoring) {
      focusGame();
    } else if (data.type === "stage-failed" && pendingLoad) {
      const reject = pendingLoad;
      pendingLoad = undefined;
      reject(new Error("Quick Load failed. Your running game was kept."));
    }
  };
  port.postMessage({type:"connected", identity});
  if (!restoring) boot();
}

window.addEventListener("message", connect);
window.addEventListener("pagehide", () => port?.close());
