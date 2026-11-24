// Presentation model for the host monitor (issue #11). Pure: no DOM, no clock except the arguments.
// Every reading shows its source and sample time, and is marked ok, stale or unavailable. A reading is stale
// when the server judged it stale, or when this page last received it too long ago (the desk could not refresh).
// `receivedAt` and `now` are readings of ONE monotonic clock (performance.now), never wall time, so a wall-clock
// step cannot change an age; the sample's wall time (`sampledAt`) is only displayed.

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
function statusOf(section, monitor, receivedAt, now) {
  if (!section || section.state !== "ok") return "unavailable";
  const sinceReceipt = Number.isFinite(receivedAt) ? Math.max(0, now - receivedAt) : 0;
  const age = Math.max(0, Number.isFinite(section.ageMs) ? section.ageMs : 0) + sinceReceipt;
  return section.stale || age > (section.staleAfterMs ?? Infinity) ? "stale" : "ok";
}

function section(title, raw, monitor, receivedAt, now, lines) {
  const status = statusOf(raw, monitor, receivedAt, now);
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

export function describeHostMonitor(monitor, { receivedAt = performance.now(), now = performance.now() } = {}) {
  if (!monitor || typeof monitor !== "object") {
    return [{ title: "Host pressure and space", status: "unavailable", source: null, sampledAt: null,
      caption: "Source unknown · unavailable", lines: ["This desk did not report host pressure."] }];
  }
  const names = { cpu: "CPU", memory: "Memory", io: "I/O" };
  return [
    section("Pressure (PSI)", monitor.pressure, monitor, receivedAt, now, (p) =>
      ["cpu", "memory", "io"].map((name) => {
        const r = p[name], parts = [`some avg10 ${pct(r?.some?.avg10)} · avg60 ${pct(r?.some?.avg60)}`];
        if (r?.full) parts.push(`full avg10 ${pct(r.full.avg10)} · avg60 ${pct(r.full.avg60)}`);
        return `${names[name]}: ${parts.join(" · ")}`;
      })),
    section("Load average", monitor.load, monitor, receivedAt, now, (l) =>
      [`${l.load1} · ${l.load5} · ${l.load15} (1 / 5 / 15 min) on ${l.cpus} CPUs`]),
    section("Free space", monitor.space, monitor, receivedAt, now, (s) => [
      ...s.roots.map((r) => {
        if (r.unbounded) return `${r.path} (RAM-backed ${r.fsType}): no size limit, bounded only by RAM (no figure reported)`;
        // Occupied is total minus every free block; "available" is what a non-root user can still use (reserved
        // blocks are free but not available), so the two figures can differ and are labelled apart.
        const occupied = r.total > 0 && Number.isFinite(r.free) ? Math.round(100 * (r.total - r.free) / r.total) : null;
        const available = Number.isFinite(r.available) ? r.available : r.free;
        return `${r.path}${r.ramBacked ? ` (RAM-backed ${r.fsType})` : ""}: ${size(available)} available of ${size(r.total)}` +
          (occupied === null ? "" : ` · ${occupied}% occupied`);
      }),
      ...(s.problems ?? []),
    ]),
  ];
}
