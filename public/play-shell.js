const identity = document.querySelector('meta[name="play-identity"]').content;
const stage = document.querySelector("#players");
let current, pending, solo;

function createPlayer(restore, paired = false) {
  const frame = document.createElement("iframe");
  frame.title = paired ? "Side by side" : "DOS game";
  frame.src = "./engine.html";
  frame.allow = "autoplay; fullscreen";
  if (restore) {
    frame.className = "staged-player";
    frame.inert = true;
  }
  const {port1: port, port2} = new MessageChannel();
  const instance = {frame, port};
  port.onmessage = ({data}) => {
    if (data?.identity !== identity) return;
    if (data.type === "pair" && instance === current && !pending && !solo) {
      solo = current;
      solo.frame.inert = true;
      solo.frame.className = "staged-player";
      current = createPlayer(false, true);
      stage.append(current.frame);
      current.frame.focus();
    } else if (data.type === "restart" && instance === current && solo) {
      current.port.close();
      current.frame.remove();
      current = createPlayer(false, true);
      stage.append(current.frame);
      current.frame.focus();
    } else if (data.type === "solo" && instance === current && solo) {
      current.port.close();
      current.frame.remove();
      current = solo;
      solo = null;
      current.frame.inert = false;
      current.frame.className = "";
      current.frame.focus();
      current.port.postMessage({type:"resume", identity});
    } else if (data.type === "connected" && restore && pending?.instance === instance) {
      const {archive, revision} = pending;
      if (!archive) return;
      pending.archive = null;
      port.postMessage({type:"restore", identity, archive, revision}, [archive.buffer]);
    } else if (data.type === "stage" && current === instance) {
      beginStage(data);
    } else if (data.type === "restore-ready" && pending?.instance === instance &&
        pending.revision === data.revision) {
      clearTimeout(pending.timer);
      const old = current;
      pending = null;
      current = instance;
      frame.inert = false;
      frame.className = "";
      old.port.close();
      old.frame.remove();
      // This was an explicit Quick Load. Leave keyboard focus on the guest.
      frame.focus();
      port.postMessage({type:"activated", identity});
    } else if (data.type === "restore-failed" && pending?.instance === instance) {
      failStage();
    }
  };
  frame.addEventListener("load", () => {
    frame.contentWindow.postMessage({type:"desk-play-connect", identity, restore, paired}, location.origin, [port2]);
  }, {once:true});
  return instance;
}
function failStage() {
  if (pending) {
    clearTimeout(pending.timer);
    pending.instance.port.close();
    pending.instance.frame.remove();
    pending = null;
  }
  current.port.postMessage({type:"stage-failed", identity});
}
function beginStage({archive, revision}) {
  // Only a message on the active child port can start a handoff.
  if (pending) return;
  if (!(archive instanceof Uint8Array) || !archive.length || archive.length > 32 * 1024 * 1024 ||
      typeof revision !== "string" || !/^"[0-9a-f-]{36}"$/.test(revision)) {
    failStage();
    return;
  }
  const instance = createPlayer(true);
  pending = {instance, archive, revision, timer:setTimeout(failStage, 45_000)};
  stage.append(instance.frame);
}
current = createPlayer(false);
stage.append(current.frame);
