// The two machines rendezvous on input, never on frame number or elapsed time.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const keys = {
  Enter: [257, 13], NumpadEnter: [257, 13], Escape: [256, 27], Backspace: [259, 8],
  Tab: [258, 9], Space: [32, 32], ArrowUp: [328, 72], ArrowDown: [322, 80],
  ArrowLeft: [324, 75], ArrowRight: [326, 77], Home: [327, 71], End: [321, 79],
  PageUp: [329, 73], PageDown: [323, 81], Delete: [330, 83],
};
export function pairKey(code) {
  if (/^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code)) {
    const n = code.charCodeAt(code.length - 1);
    return [n, n];
  }
  if (/^F([1-9]|10)$/.test(code)) {
    const n = Number(code.slice(1));
    return [289 + n, (58 + n) << 8];
  }
  const name = ({Numpad8:"ArrowUp", Numpad2:"ArrowDown", Numpad4:"ArrowLeft",
    Numpad6:"ArrowRight", Numpad7:"Home", Numpad1:"End", Numpad9:"PageUp", Numpad3:"PageDown"})[code] ?? code;
  if (!Object.hasOwn(keys, name)) return null;
  const [dos, value] = keys[name];
  return [dos, value >= 71 ? value << 8 : value];
}

export function difference(a, b) {
  if (a.length !== 256000 || b.length !== a.length) throw new Error("Unexpected frame size");
  const pixels = new Uint8ClampedArray(a.length);
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2]) {
      pixels[i] = 255;
      count++;
    }
    pixels[i+3] = 255;
  }
  return {pixels, count};
}

export function compareState(dos, port) {
  // The BIOS counter is a synchronization input, not the game's calendar.
  return ["seed","size","hp","clock","map","x","y","facing"].filter(
    field => JSON.stringify(dos[field]) !== JSON.stringify(port[field]));
}

function channel(worker, name) {
  let pending, seq = 0;
  worker.addEventListener("message", event => {
    if (name && event.data?.name !== name) return;
    event.stopImmediatePropagation();
    if (name && event.data.id !== seq) return;
    if (event.data.error) pending?.reject(new Error("Port stopped"));
    else pending?.resolve(name ? event.data.sample : event.data);
  }, true);
  worker.addEventListener("error", () => pending?.reject(new Error("Worker failed")));
  return data => new Promise((resolve, reject) => {
    if (pending) throw new Error("Overlapping step");
    pending = {resolve, reject};
    worker.postMessage(name ? {name, id:++seq} : data);
  }).finally(() => { pending = null; });
}

function canvas(game, name) {
  const c = document.createElement("canvas");
  c.width = 320;
  c.height = 200;
  c.setAttribute("aria-label", name);
  game.append(c);
  return c.getContext("2d");
}

async function filesFromDOS(client) {
  const tree = await client.fsTree();
  const files = [];
  for (const {name, nodes} of tree.nodes) {
    if (nodes || !/^[A-Za-z0-9_.~-]+$/.test(name) || name.startsWith(".")) continue;
    files.push([name, await client.fsReadFile(name)]);
  }
  if (!files.some(([name]) => name === "START.EXE")) throw new Error("Missing START.EXE");
  return files;
}

function saveFinding(log) {
  const db = indexedDB.open("play-comparisons", 1);
  db.onupgradeneeded = () => db.result.createObjectStore("findings");
  db.onsuccess = () => {
    const tx = db.result.transaction("findings", "readwrite");
    tx.objectStore("findings").put(log, log.started);
    db.result.close();
  };
}

export async function startPair({client, worker, game, identity, focusGame, bootOutcome}) {
  const output = document.querySelector("#comparison");
  const go = document.querySelector("#continue");
  const slot = document.querySelector("#slot");
  const resync = document.querySelector("#resync");
  const left = canvas(game, "DOS");
  const right = canvas(game, "C");
  const diff = canvas(game, "Differences");
  const log = {format:1, identity, started:new Date().toISOString(), keys:[], points:[], seedMatches:0};
  const read = channel(worker, "desk-play-pair");
  const portWorker = new Worker("./play-port.js", {type:"module"});
  const step = channel(portWorker);
  let dos, port, frame, busy = true, stopped = false, ready = false;
  const image = pixels => new ImageData(new Uint8ClampedArray(pixels.buffer), 320, 200);
  const draw = () => right.putImageData(image(port.pixels), 0, 0);
  const fail = error => {
    busy = true;
    client.pause();
    output.textContent = "Comparison stopped: " + error.message;
    console.error(error);
  };
  const snap = async () => {
    const screen = await client.screenshot();
    if (screen.width === 320 && screen.height === 200) return screen.data;
    if (screen.width % 320 || screen.height % 200) return null;
    const out = new Uint8ClampedArray(256000);
    for (let y = 0; y < 200; y++) for (let x = 0; x < 320; x++) {
      const i = (y * (screen.height / 200) * screen.width + x * (screen.width / 320)) * 4;
      out.set(screen.data.subarray(i, i+4), (y*320+x)*4);
    }
    return out;
  };
  function compare(phase) {
    const {pixels, count} = difference(frame, port.pixels);
    left.putImageData(image(frame), 0, 0);
    draw();
    diff.putImageData(image(pixels), 0, 0);
    const fields = compareState(dos.state, port.state);
    const point = {phase, after:log.keys.length, dos:dos.state, port:port.state, count, fields};
    log.points.push(point);
    if (!fields.includes("seed")) log.seedMatches++;
    const match = !fields.length && !count;
    if (!match) {
      log.findings ??= [];
      log.findings.push({point, dos:left.canvas.toDataURL(), port:right.canvas.toDataURL()});
      saveFinding(structuredClone(log));
    }
    output.dataset.match = String(match);
    output.textContent = phase + " · " + count + " px · seed " + log.seedMatches + "/" + log.points.length +
      (fields.length ? " · " + fields.join(", ") : "");
    stopped = !match && !go.checked;
    if (ready && stopped) output.textContent += " · stopped";
  }
  document.querySelector("#download").onclick = () => {
    const a = document.createElement("a");
    a.download = "poolrad-" + log.started.replaceAll(":", "-") + ".json";
    a.href = URL.createObjectURL(new Blob([JSON.stringify(log)], {type:"application/json"}));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    focusGame();
  };
  game.addEventListener("pointerdown", focusGame);
  go.onchange = () => {
    if (go.checked) {
      stopped = false;
      output.textContent = output.textContent.replace(" · stopped", "");
    }
    controls();
    focusGame();
  };
  const controls = () => {
    resync.disabled = busy;
    slot.disabled = busy || stopped || log.keys.length !== 0;
  };
  // Require BIOS consumption and stable RNG. A polling menu can animate its
  // portrait continuously: use the stable prompt for timing, but retain and
  // compare every pixel. Without a known poll require a longer quiet period.
  async function barrier(previous) {
    let last, since, polls = 0;
    for (;;) {
      await sleep(60);
      const sample = await read();
      if (!sample?.empty || sample.head === previous) {
        last = undefined;
        continue;
      }
      const pixels = await snap();
      if (!pixels) continue;
      if (!last || sample.state.seed !== last.state.seed || sample.head !== last.head ||
          !pixels.subarray(320 * 112 * 4).every((b, i) => b === frame[320 * 112 * 4 + i])) {
        since = performance.now();
        polls = 0;
      }
      if (sample.poll) polls++;
      last = sample;
      frame = pixels;
      left.putImageData(image(frame), 0, 0);
      if (performance.now() - since < (polls >= 2 ? 230 : 1800)) continue;
      client.pause();
      const frozen = await read();
      if (frozen?.empty && frozen.head === sample.head && frozen.state.seed === sample.state.seed) {
        dos = frozen;
        frame = await snap();
        return;
      }
      client.resume();
      last = undefined;
    }
  }
  async function deliver(code) {
    if (!ready || busy || stopped) return;
    const [key, bios] = pairKey(code);
    busy = true;
    controls();
    log.keys.push(code);
    const next = step({...dos.state, key:bios});
    client.resume();
    client.sendKeyEvent(key, true);
    await sleep(35);
    client.sendKeyEvent(key, false);
    [port] = await Promise.all([next, barrier(dos.head)]);
    compare(code);
    port = await step(dos.state);
    busy = false;
    controls();
  }
  let queue = Promise.resolve();
  game.addEventListener("keydown", event => {
    if (!event.isTrusted || event.altKey || event.metaKey || event.ctrlKey || !pairKey(event.code)) return;
    event.preventDefault();
    event.stopPropagation();
    if (ready && !stopped && !event.repeat)
      queue = queue.then(() => deliver(event.code)).catch(fail);
  });
  resync.onclick = async () => {
    if (busy) return;
    busy = true;
    controls();
    try {
      const current = await read();
      if (!current?.empty || current.head !== dos.head) throw new Error("Guest moved during pause");
      dos = current;
      frame = await snap();
      compare("Resync");
      port = await step(dos.state);
      busy = false;
      controls();
      focusGame();
    } catch (e) { fail(e); }
  };
  slot.onclick = () => {
    focusGame();
    queue = queue.then(() => deliver("KeyL")).then(() => deliver("KeyA")).catch(fail);
  };
  try {
    port = await step({files:await filesFromDOS(client)});
    draw();
    let previousSeed, title = false, credits = false, candidate;
    // DOS plays the timed intro and runs its own startup prompt. The port
    // has two explicit waits instead. Never send or record prompt text.
    while (!bootOutcome()) {
      await sleep(100);
      const sample = await read();
      if (!sample || !client.width()) continue;
      const pixels = await snap();
      if (!pixels) continue;
      left.putImageData(image(pixels), 0, 0);
      if (!title && previousSeed && sample.state.seed !== previousSeed) {
        title = true;
        dos = sample;
        frame = pixels;
        compare("Title");
      } else if (title && !credits && sample.state.seed === previousSeed &&
                 !pixels.every((b, i) => b === frame[i])) {
        if (!candidate || !candidate.every((b, i) => b === pixels[i])) {
          candidate = pixels;
          continue;
        }
        credits = true;
        port = await step({...dos.state, key:32});
        dos = sample;
        frame = pixels;
        compare("Credits");
        port = await step(dos.state);
      }
      previousSeed = sample.state.seed;
    }
    if (bootOutcome() !== "entered") throw new Error("Return to solo and retry with game focused");
    await barrier();
    if (!credits) port = await step({...dos.state, key:32});
    port = await step({...port.state, key:32});
    ready = true;
    compare("Menu");
    port = await step(dos.state);
    go.disabled = false;
    document.querySelector("#download").disabled = false;
    busy = false;
    controls();
  } catch (e) { fail(e); }
}
