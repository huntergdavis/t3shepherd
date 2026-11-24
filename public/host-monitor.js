// Presentation model for the host monitor (issue #11). Pure: no DOM, no clock except the arguments.
// Every reading shows its source and sample time, and is marked ok, stale or unavailable. A reading is stale
// when the server judged it stale, or when this page last received it too long ago (the desk could not refresh).
// `receivedAt` and `now` are readings of ONE monotonic clock (performance.now). A backward wall-clock step therefore
// cannot freeze or shrink an age. The monotonic clock stops while the machine is suspended, so the optional wall
// readings (`receivedWall`, `nowWall`) are used too and the LARGER elapsed time wins: a suspend, which only the wall
// clock sees, makes an old reading stale. A forward wall step does the same until the next sample (the desk
// resamples every 30 s); that is accepted, because a reading shown fresh when it is hours old is the worse error.

const size = (value) => {
  if (!Number.isFinite(value)) return "unavailable";
  if (value < 1024) return value + " B";
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let n = value / 1024, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(1) + " " + units[i];
};
const pct = (value) => (Number.isFinite(value) ? value.toFixed(1) + "%" : "—");
const time = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 19) + " UTC" : "unknown time");

// status: "ok" | "stale" | "unavailable". Age grows with the time since this page received the sample.
function statusOf(section, monitor, receivedAt, now, receivedWall, nowWall) {
  if (!section || section.state !== "ok") return "unavailable";
  const mono = Number.isFinite(receivedAt) ? Math.max(0, now - receivedAt) : 0;
  const wall = Number.isFinite(receivedWall) && Number.isFinite(nowWall) ? Math.max(0, nowWall - receivedWall) : 0;
  const sinceReceipt = Math.max(mono, wall);
  const age = Math.max(0, Number.isFinite(section.ageMs) ? section.ageMs : 0) + sinceReceipt;
  return section.stale || age > (section.staleAfterMs ?? Infinity) ? "stale" : "ok";
}

function section(title, raw, monitor, clocks, lines) {
  const status = statusOf(raw, monitor, clocks.receivedAt, clocks.now, clocks.receivedWall, clocks.nowWall);
  const detail = status === "unavailable" ? [raw?.reason || "No reading yet."] : lines(raw);
  return {
    title, status, source: raw?.source ?? null,
    sampledAt: raw?.sampledAt ?? null,
    caption: (raw?.source ? "Source: " + raw.source : "Source unknown") +
      (Number.isFinite(raw?.sampledAt) ? " · sampled " + time(raw.sampledAt) : "") +
      (status === "stale" ? " · stale" : status === "unavailable" ? " · unavailable" : ""),
    lines: detail,
  };
}

export function describeHostMonitor(monitor, { receivedAt = performance.now(), now = performance.now(), receivedWall, nowWall = Date.now() } = {}) {
  const clocks = { receivedAt, now, receivedWall, nowWall };
  if (!monitor || typeof monitor !== "object") {
    return [{ title: "Host pressure and space", status: "unavailable", source: null, sampledAt: null,
      caption: "Source unknown · unavailable", lines: ["This desk did not report host pressure."] }];
  }
  const names = { cpu: "CPU", memory: "Memory", io: "I/O" };
  return [
    section("Pressure (PSI)", monitor.pressure, monitor, clocks, (p) =>
      ["cpu", "memory", "io"].map((name) => {
        const r = p[name], parts = [`some avg10 ${pct(r?.some?.avg10)} · avg60 ${pct(r?.some?.avg60)}`];
        if (r?.full) parts.push(`full avg10 ${pct(r.full.avg10)} · avg60 ${pct(r.full.avg60)}`);
        return `${names[name]}: ${parts.join(" · ")}`;
      })),
    section("Load average", monitor.load, monitor, clocks, (l) =>
      [`${l.load1} · ${l.load5} · ${l.load15} (1 / 5 / 15 min) on ${l.cpus} CPUs`]),
    section("Free space", monitor.space, monitor, clocks, (s) => [
      ...s.roots.map((r) => {
        if (r.unbounded) return `${r.path} (RAM-backed ${r.fsType}): no size limit, bounded only by RAM (no figure reported)`;
        // Used is total minus every free block (bfree). "available" is what a non-root user can still use (bavail);
        // reserved blocks are free but not available, so the two can differ and are labelled apart. Without a free
        // count, used space is reported as unknown: it is never estimated from the available figure.
        const occupied = r.total > 0 && Number.isFinite(r.free) ? Math.round(100 * (r.total - r.free) / r.total) : null;
        const used = occupied === null ? "used unknown (no free-block count reported)" : `${occupied}% occupied`;
        return `${r.path}${r.ramBacked ? ` (RAM-backed ${r.fsType})` : ""}: ${size(r.available)} available of ${size(r.total)} · ${used}`;
      }),
      ...(s.problems ?? []),
    ]),
    ...(monitor.tmpConsumers ? [section("Sampled /tmp directories", monitor.tmpConsumers, monitor, clocks, (s) => [
      s.partial ? "Partial scan. Sizes may be incomplete. Ranking covers sampled directories only." : "Allocated size by directory.",
      ...s.rows.map(({ name, bytes }) => name + ": " + size(bytes)),
      ...(!s.rows.length ? ["No directories measured in this sample."] : []),
    ])] : []),
  ];
}
