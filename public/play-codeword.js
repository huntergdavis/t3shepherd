// Stock EmulatorJS 4.2.3 threaded legacy core. The server verifies both core
// archives. These offsets apply only to dosbox_pure-thread-legacy-wasm.data.
const REG = 1452272;
const SEG = 1452464;
const MEMORY = 1452672;
const TABLE_DIGEST = "0486c788451ab11470af8d9bcf79a4ff4c677bca4fa479dddc96d2e2e8f27ac7";
const BIOS_TICKS_PER_SECOND = 18.2065;
// Three cold boots of the approved archive first matched at 555, 556 and 554 ticks.
const WINDOW_TICKS = Math.min(Math.ceil(556 * 1.5), Math.floor(90 * BIOS_TICKS_PER_SECOND));

export function readCodewordState(heap) {
  if (!(heap instanceof Uint8Array) || heap.length !== 128 * 1024 * 1024) return null;
  const mem = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
  const word = addr => mem.getUint16(addr, true);
  const dword = addr => mem.getUint32(addr, true);
  const base = dword(MEMORY);
  if (base < 0x100000 || base + 0x110000 > heap.length) return null;
  const vector = word(base + 0x58);
  if (word(base + 0x5a) !== 0xf000 || heap[base + 0xf0000 + vector] !== 0xfb ||
      heap[base + 0xf0001 + vector] !== 0xfe || heap[base + 0xf0002 + vector] !== 0x38) return null;

  const ticks = dword(base + 0x46c);
  const state = { ticks, prompt: null };
  const ip = dword(REG + 32), sp = word(REG + 16), bp = word(REG + 20);
  const cs = word(SEG + 2), ss = word(SEG + 4), ds = word(SEG + 6);
  if (cs !== 0xf000 || ip < vector || ip > vector + 20 || (word(REG) >> 8) !== 0 ||
      !ss || !ds || dword(SEG + 20) !== cs * 16 || dword(SEG + 24) !== ss * 16 ||
      dword(SEG + 28) !== ds * 16 || sp >= bp || bp > 0xfffa) return state;

  const head = word(base + 0x41a);
  if (head < 0x1e || head > 0x3c || (head & 1) || head !== word(base + 0x41c)) return state;
  const stack = base + ss * 16;
  const caller = word(stack + sp + 2);
  if (word(stack + sp) !== 0x031f || heap[base + caller * 16 + 0x31d] !== 0xcd ||
      heap[base + caller * 16 + 0x31e] !== 0x16) return state;

  // Only walk live parents of the current BIOS call. Stored stack bytes from
  // other frames may still contain a valid unit return and selection.
  let parent = bp, preceding, unit, complete = false;
  for (let depth = 0; depth < 12 && parent <= 0xfffa; depth++) {
    const saved = word(stack + parent), ret = word(stack + parent + 2), segment = word(stack + parent + 4);
    if (ret === 0x0302) {
      if (unit || preceding?.ret !== 0x0a30 || preceding.segment + 0x337 !== caller || saved <= parent)
        return state;
      const call = base + segment * 16 + 0x2fd;
      if (heap[call] !== 0x9a || word(call + 1) !== 0x09e3 || word(call + 3) !== preceding.segment)
        return state;
      unit = { segment, parent, saved };
    }
    if (saved === 0) {
      complete = true;
      break;
    }
    // A nonzero parent must advance. Self-links and back edges can revisit frames.
    if (saved <= parent) return state;
    preceding = { ret, segment };
    parent = saved;
  }
  // An unvisited parent could contain another matching frame.
  if (!unit || !complete) return state;
  const index = heap[stack + unit.saved - 0x2a], attempt = heap[stack + unit.saved - 0x2b];
  if (index >= 13 || attempt < 1 || attempt > 3) return state;
  const table = heap.slice(base + ds * 16, base + ds * 16 + 512);
  for (let record = 0; record < 13; record++) {
    const at = 2 + record * 21;
    if (table[at] !== 6 || table.subarray(at + 1, at + 7).some(byte => byte < 65 || byte > 90))
      return state;
  }
  // The emulator writes the heap concurrently. Reject a sample if the live
  // registers, segment cache, tick, or keyboard queue changed while reading.
  if (dword(MEMORY) !== base || dword(REG + 32) !== ip || word(REG + 16) !== sp ||
      word(REG + 20) !== bp || word(SEG + 2) !== cs || word(SEG + 4) !== ss || word(SEG + 6) !== ds ||
      dword(SEG + 20) !== cs * 16 || dword(SEG + 24) !== ss * 16 || dword(SEG + 28) !== ds * 16 ||
      dword(base + 0x46c) !== ticks || word(base + 0x41a) !== head || word(base + 0x41c) !== head)
    return state;

  state.prompt = { occurrence: [ss, bp, unit.segment, unit.parent, unit.saved, index, attempt].join(":"),
    head, table, index };
  return state;
}

async function matchesProfile(table) {
  const digest = await crypto.subtle.digest("SHA-256", table);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") === TABLE_DIGEST;
}

export function armCodewordAssist({ read, press, canPress, matches = matchesProfile,
  windowTicks = WINDOW_TICKS, schedule = setTimeout, cancel = clearTimeout }) {
  let active = true, timer, firstTick, candidate, plan, lastHead;
  const stop = () => {
    active = false;
    cancel(timer);
    candidate = plan = undefined;
  };
  const next = () => { if (active) timer = schedule(step, 100); };
  async function step() {
    if (!active) return;
    try {
      const state = read();
      if (!state) return stop();
      firstTick ??= state.ticks;
      if (state.ticks < firstTick || state.ticks - firstTick >= windowTicks) return stop();
      const prompt = state.prompt;
      if (!prompt || !canPress()) {
        candidate = undefined;
        return next();
      }
      if (!plan) {
        if (candidate !== prompt.occurrence) {
          candidate = prompt.occurrence;
          return next();
        }
        if (!await matches(prompt.table)) return stop();
        if (!active) return;
        // Make the plan, then sample again before sending the first key.
        plan = { occurrence: prompt.occurrence, table: prompt.table,
          keys: [...prompt.table.subarray(3 + prompt.index * 21, 9 + prompt.index * 21), 13] };
        return next();
      }
      if (prompt.occurrence !== plan.occurrence || !prompt.table.every((b, i) => b === plan.table[i]))
        return stop();
      // Wait until the BIOS has consumed the preceding key. Never retry it.
      if (prompt.head === lastHead) return next();
      const key = plan.keys.shift();
      lastHead = prompt.head;
      if (key === 13) stop();
      press(key);
      next();
    } catch {
      stop();
    }
  }
  next();
  return stop;
}
