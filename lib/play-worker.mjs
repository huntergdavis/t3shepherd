// The offsets are private to the pinned classic DOSBox WASM. REG and SEG
// were traced from dumpMemory and CALLBACK_RunRealInt. The direct-page
// biases mirror mem_readb. IVT, BDA, the DOS stack and table are guest data.
export function readCodewordState(heap) {
  const REG = 21592168, SEG = 21592360, READ_PAGES = 488096;
  const view = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
  const w = addr => view.getUint16(addr, true);
  const d = addr => view.getUint32(addr, true);
  const physical = addr => {
    if (!Number.isInteger(addr) || addr < 0 || addr >= 0x110000) throw new RangeError();
    const page = view.getInt32(READ_PAGES + (addr >>> 12) * 4, true);
    const base = page || (addr < 0xa0000 ? view.getUint32(READ_PAGES, true) : 0);
    const absolute = base + addr;
    if (!base || absolute < 0 || absolute >= heap.length) throw new RangeError();
    return absolute;
  };
  const byte = addr => heap[physical(addr)];
  const word = addr => byte(addr) + 0x100 * byte(addr + 1);
  const dword = addr => (word(addr) + 0x10000 * word(addr + 2)) >>> 0;
  let s;
  // BIOS ROM has no direct read page in this build. Validate its callback
  // bytes in the physical backing allocation, not via the MMIO fast path.
  const ramBase = d(READ_PAGES);
  const rom = addr => {
    if (!ramBase || addr < 0xf0000 || addr >= 0x100000 || ramBase + addr >= heap.length)
      throw new RangeError();
    return heap[ramBase + addr];
  };
  try {
    const vector = word(0x58);
    const vectorSegment = word(0x5a);
    const ticks = dword(0x46c);
    const ip = d(REG + 32), sp = w(REG + 16), bp = w(REG + 20);
    const cs = w(SEG + 2), ss = w(SEG + 4), ds = w(SEG + 6);
    const head = word(0x41a), tail = word(0x41c);
    s = {ticks, prompt: null};
    if (vectorSegment !== 0xf000 || rom(0xf0000 + vector) !== 0xfb ||
        rom(0xf0001 + vector) !== 0xfe || rom(0xf0002 + vector) !== 0x38 ||
        cs !== 0xf000 || ip < vector || ip > vector + 20 || (w(REG) >> 8) !== 0 ||
        !ss || !ds || d(SEG + 20) !== cs * 16 || d(SEG + 24) !== ss * 16 ||
        d(SEG + 28) !== ds * 16 || sp >= bp || bp > 0xfffa ||
        head < 0x1e || head > 0x3c || (head & 1) || head !== tail) return s;
    const stack = ss * 16;
    const caller = word(stack + sp + 2);
    if (word(stack + sp) !== 0x031f || byte(caller * 16 + 0x31d) !== 0xcd ||
        byte(caller * 16 + 0x31e) !== 0x16) return s;
    let parent = bp, preceding, unit, complete = false;
    for (let depth = 0; depth < 12 && parent <= 0xfffa; depth++) {
      const saved = word(stack + parent), ret = word(stack + parent + 2), segment = word(stack + parent + 4);
      if (ret === 0x0302) {
        if (unit || preceding?.ret !== 0x0a30 || preceding.segment + 0x337 !== caller || saved <= parent)
          return s;
        const call = segment * 16 + 0x2fd;
        if (byte(call) !== 0x9a || word(call + 1) !== 0x09e3 || word(call + 3) !== preceding.segment)
          return s;
        unit = { segment, parent, saved };
      }
      if (saved === 0) { complete = true; break; }
      if (saved <= parent) return s;
      preceding = { ret, segment };
      parent = saved;
    }
    if (!unit || !complete) return s;
    const index = byte(stack + unit.saved - 0x2a), attempt = byte(stack + unit.saved - 0x2b);
    if (index >= 13 || attempt < 1 || attempt > 3 || ds * 16 + 512 > 0xa0000) return s;
    const table = Uint8Array.from({length: 512}, (_, offset) => byte(ds * 16 + offset));
    for (let record = 0; record < 13; record++) {
      const at = 2 + 21 * record;
      if (table[at] !== 6 || !table.subarray(at + 1, at + 7).every(b => b >= 65 && b <= 90)) return s;
    }
    s.prompt = { occurrence: [ss, bp, unit.segment, unit.parent, unit.saved, index, attempt].join(":"),
      head, table, index };
    return s;
  } catch {
    return s ?? null;
  }
}

// DOS v1.3, pinned classic worker only. Resolve the current DS, never a
// previous sample's segment. Physical memory below A000:0000 is contiguous.
export function readPairState(heap) {
  if (!heap || heap.length < 21592392) return null;
  const view = new DataView(heap.buffer, heap.byteOffset, heap.length);
  const w = at => view.getUint16(at, true);
  const d = at => view.getUint32(at, true);
  const ram = d(488096), ds = 16 * w(21592366);
  if (!ram || ram + 0xa0000 > heap.length || !ds || ds + 0x84dd > 0xa0000 ||
      ds !== d(21592388)) return null;
  const p = ram + ds;
  // START's data segment begins with thirteen fixed-stride Pascal records.
  for (let i = 0; i < 13; i++) if (heap[p + 2 + i * 21] !== 6) return null;
  const far = at => w(at) + 16 * w(at + 2);
  const area = far(p + 0x49d2), vars = far(p + 0x49d6);
  if (!area || !vars || area + 2048 > 0xa0000 || vars + 2048 > 0xa0000) return null;
  const head = w(ram + 0x41a), tail = w(ram + 0x41c);
  if ([head, tail].some(n => n < 0x1e || n > 0x3c || n % 2)) return null;
  const size = w(ram + vars + 0x67c), hp = [];
  let member = far(p + 0x5d96);
  if (size > 8) return null;
  for (let i = 0; i < size; i++) {
    if (!member || member + 285 > 0xa0000) return null;
    hp.push(heap[ram + member + 283]);
    member = far(ram + member + 260);
  }
  const cs = w(21592362), ip = d(21592200);
  const poll = (cs === 0xf000 && ip >= w(ram + 0x58) && ip <= w(ram + 0x58) + 20) ||
    (cs > ds / 16 && cs < 0xa000 && ((ip >= 0x530 && ip <= 0x56f) || (ip >= 0x6c0 && ip <= 0x6ef)));
  return {head, empty: head === tail, poll, state: {
    x: view.getInt8(p + 0x6aad), y: view.getInt8(p + 0x6aae), facing: heap[p + 0x6aaf],
    map: heap[p + 0x84dc], clock: [w(ram + area + 402), 10 * w(ram + area + 400) + w(ram + area + 398)],
    seed: d(p + 0x4428), ticks: d(ram + 0x46c), size, hp,
  }};
}

function installWorkerObserver(readState, readPair) {
  let captured, deadline = 0, nextSample = 0, stopped = false;
  self.deskPlayObserve = (heap, now) => {
    if (stopped || now >= deadline || now < nextSample || !heap?.length) return;
    nextSample = now + 8;
    const sample = readState(new Uint8Array(heap.buffer));
    if (sample?.prompt) captured = sample;
  };
  self.addEventListener("message", event => {
    const {name, id} = event.data ?? {};
    if (name === "desk-play-pair") {
      event.stopImmediatePropagation();
      if (Number.isSafeInteger(id))
        self.postMessage({name, id, sample: readPair(self.Module?.HEAPU8)});
      return;
    }
    if (name !== "desk-play-sample" && name !== "desk-play-stop") return;
    event.stopImmediatePropagation();
    if (name === "desk-play-stop") {
      stopped = true;
      captured = undefined;
      deadline = 0;
      return;
    }
    if (stopped || !Number.isSafeInteger(id) || id < 0) return;
    const buffer = self.Module?.HEAPU8?.buffer;
    const state = buffer instanceof ArrayBuffer && buffer.byteLength ? readState(new Uint8Array(buffer)) : null;
    const capture = captured;
    captured = undefined;
    deadline = performance.now() + 300;
    self.postMessage({name: "desk-play-sample", id, state, capture});
  }, true);
}

export function patchPlayWorker(source) {
  // Sample only while requested. These points run before the core yields, when
  // the active INT 16h frame may be visible on a busy browser.
  for (const [before, after] of [
    ["var _emscripten_get_now=()=>performance.now();",
      "var _emscripten_get_now=()=>{const t=performance.now();self.deskPlayObserve?.(HEAPU8,t);return t};"],
    ["++Module.sleep_count;Module.sleep_started_at=now",
      "self.deskPlayObserve?.(HEAPU8,performance.now());++Module.sleep_count;Module.sleep_started_at=now"],
  ]) {
    if (source.split(before).length !== 2) throw new Error("Pinned Play worker patch did not match.");
    source = source.replace(before, after);
  }
  return source + "\n;(" + installWorkerObserver.toString() + ")(" + readCodewordState.toString() + "," + readPairState.toString() + ");\n";
}
