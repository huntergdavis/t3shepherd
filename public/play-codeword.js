const TABLE_DIGEST = "0486c788451ab11470af8d9bcf79a4ff4c677bca4fa479dddc96d2e2e8f27ac7";
const WINDOW_TICKS = 834;
const RETURN = 257;

async function matchesProfile(table) {
  const digest = await crypto.subtle.digest("SHA-256", table);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") === TABLE_DIGEST;
}

export function armCodewordAssist({ read, press, canPress, onPrompt = () => {}, onStop = () => {},
  matches = matchesProfile, windowTicks = WINDOW_TICKS, schedule = setTimeout, cancel = clearTimeout }) {
  let active = true, timer, firstTick, candidate, plan, lastHead, lastLiveAt;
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
        return stop("unavailable");
      }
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
