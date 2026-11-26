export const HOST_REFRESH_MS = 60_000;

export function compactHostMetrics(host) {
  const percentage = (value) => Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) + "%" : "—";
  const used = (sample) => Number.isFinite(sample?.total) && sample.total > 0 && Number.isFinite(sample.free)
    ? percentage(100 * (sample.total - sample.free) / sample.total) : "—";
  const lastCpu = host?.history?.findLast(sample => Number.isFinite(sample.cpu));
  const lastMemory = host?.history?.findLast(sample => Number.isFinite(sample.memory));
  const temperature = host?.temperature?.celsius;
  return {
    cpu: percentage(lastCpu?.cpu),
    ram: lastMemory ? percentage(lastMemory.memory) : used(host),
    disk: used(host?.disk),
    temperature: Number.isFinite(temperature) ? Math.round(temperature) + "°C" : null,
  };
}

export function createHostRefresh({ visible, read, publish, failed, interval = HOST_REFRESH_MS, refreshDelay }) {
  let timer, flight, stopped = false, resume = false;
  function schedule(delay) {
    clearTimeout(timer);
    if (stopped || !visible()) {
      flight?.abort();
      resume = false;
      return;
    }
    if (flight) {
      resume ||= flight.signal.aborted;
      return;
    }
    timer = setTimeout(async () => {
      if (!visible() || stopped) return;
      const controller = new AbortController();
      flight = controller;
      const current = () => !controller.signal.aborted && !stopped && visible();
      try {
        const result = await read(controller.signal);
        if (current()) publish(result);
      } catch (error) {
        if (current()) failed(error);
      } finally {
        flight = null;
        const next = resume ? 0 : (refreshDelay?.() ?? interval);
        resume = false;
        schedule(next);
      }
    }, delay);
    timer?.unref?.();
  }
  return {
    start: () => schedule(interval),
    visibilityChanged: () => schedule(0),
    request() { if (flight && visible()) resume = true; else schedule(0); },
    cancel() {
      clearTimeout(timer);
      flight?.abort();
      resume = false;
    },
    stop() { stopped = true; schedule(0); },
  };
}
