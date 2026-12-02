const TABLE_DIGEST = "0486c788451ab11470af8d9bcf79a4ff4c677bca4fa479dddc96d2e2e8f27ac7";
const TABLE_BYTES = 512;
const WINDOW_TICKS = 834;
const MAX_CONSECUTIVE_MISSES = 3;
const RETURN = 257;

// SHA-256 for the fixed-size guest table. Plain HTTP LAN access has no
// SubtleCrypto. Keep the same profile check and keep the table in the browser.
const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotateRight = (word, count) => (word >>> count) | (word << (32 - count));

function hashTableLocally(table) {
  const padded = new Uint8Array(TABLE_BYTES + 64);
  padded.set(table);
  padded[TABLE_BYTES] = 0x80;
  const blocks = new DataView(padded.buffer);
  blocks.setUint32(padded.length - 4, TABLE_BYTES * 8);
  const hash = Uint32Array.of(
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  );
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = blocks.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15], y = words[i - 2];
      const s0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const s1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[i] = words[i - 16] + s0 + words[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const t1 = h + s1 + choose + roundConstants[i] + words[i];
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      [a, b, c, d, e, f, g, h] = [(t1 + s0 + majority) >>> 0, a, b, c, (d + t1) >>> 0, e, f, g];
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { hash[i] += word; });
  }
  return Array.from(hash, word => word.toString(16).padStart(8, "0")).join("");
}

export async function hashCodewordTable(table, subtle = globalThis.crypto?.subtle) {
  if (!(table instanceof Uint8Array) || table.byteLength !== TABLE_BYTES)
    throw new TypeError("Invalid codeword table.");
  if (!subtle) return hashTableLocally(table);
  const digest = await subtle.digest("SHA-256", table);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function matchesProfile(table) {
  return await hashCodewordTable(table) === TABLE_DIGEST;
}

export function armCodewordAssist({ read, press, canPress, onPrompt = () => {}, onStop = () => {},
  matches = matchesProfile, windowTicks = WINDOW_TICKS, schedule = setTimeout, cancel = clearTimeout }) {
  let active = true, timer, firstTick, candidate, plan, lastHead, lastLiveAt;
  let misses = 0, startedTyping = false;
  const stop = (outcome = "manual") => {
    if (!active) return;
    active = false;
    cancel(timer);
    candidate = plan = undefined;
    onStop(outcome);
  };
  const next = () => { if (active) timer = schedule(step, plan ? 20 : 85); };

  async function step() {
    if (!active) return;
    try {
      const observation = await read();
      if (!active) return;
      const state = observation?.state;
      if (!state) {
        if (firstTick === undefined) return next();
        if (startedTyping || ++misses >= MAX_CONSECUTIVE_MISSES) return stop("unavailable");
        // A transient worker delay is safe to retry before any key. Start the
        // prompt checks over so a delayed reply cannot authorize typing.
        candidate = plan = undefined;
        return next();
      }
      misses = 0;
      firstTick ??= state.ticks;
      if (state.ticks < firstTick || state.ticks - firstTick >= windowTicks) return stop("unavailable");
      const prompt = state.prompt;
      const recent = prompt ?? observation.capture?.prompt;
      if (!plan) {
        if (!recent || recent.occurrence !== candidate) {
          candidate = recent?.occurrence;
          return next();
        }
        if (!await matches(recent.table)) return stop("unavailable");
        if (!active) return;
        plan = { occurrence: recent.occurrence, table: recent.table,
          keys: [...recent.table.subarray(3 + recent.index * 21, 9 + recent.index * 21), RETURN] };
        lastLiveAt = performance.now();
        onPrompt();
        return next();
      }

      if (recent?.occurrence === plan.occurrence) lastLiveAt = performance.now();
      if (!prompt) {
        if (performance.now() - lastLiveAt > 4500) return stop("unavailable");
        return next();
      }
      if (prompt.occurrence !== plan.occurrence || !prompt.table.every((b, i) => b === plan.table[i]))
        return stop("unavailable");
      if (!canPress() || prompt.head === lastHead) return next();
      const key = plan.keys.shift();
      lastHead = prompt.head;
      startedTyping = true;
      if (key === RETURN) {
        // Never schedule another plan or another read after the last key.
        await press(key);
        stop("entered");
        return;
      }
      await press(key);
      next();
    } catch {
      stop("unavailable");
    }
  }

  next();
  return stop;
}
