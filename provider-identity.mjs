// Lane identity comes from T3's provider settings, which the desk must not ship
// to the browser. The desk server projects only what a row needs: id, driver and
// the human name, for the instances the shell references.
//
// One cached projection with an explicit refresh, like the Play status probe:
// the render loop reads the cache, never the settings.

const REQUEST_ID = "1";

export function createEnvironmentProviderIdentities(options) {
  const environments = new Map();
  return (id) => {
    if (typeof id !== "string" || !id) throw new Error("T3 environment is unavailable.");
    if (!environments.has(id)) environments.set(id, createProviderIdentities(options));
    return environments.get(id);
  };
}

function project(settings) {
  const instances = settings?.providerInstances || {};
  const entries = {};
  for (const [id, value] of Object.entries(instances)) {
    if (!id) continue;
    entries[id] = {
      id,
      driver: typeof value?.driver === "string" ? value.driver : null,
      displayName:
        typeof value?.displayName === "string" && value.displayName.trim()
          ? value.displayName.trim()
          : null,
    };
  }
  return entries;
}

// One settings read over the same authenticated orchestration channel the
// browser uses: a short-lived ticket, then one request/exit exchange.
async function readSettingsOverT3(t3, cookie, timeoutMs) {
  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket/rpc", t3), {
    method: "POST",
    headers: {
      cookie: cookie || "",
      "content-type": "application/json",
      "x-t3-orchestration-protocol": "2",
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!ticketResponse.ok) throw new Error("T3 settings are unavailable.");
  const { ticket } = await ticketResponse.json();
  if (typeof ticket !== "string" || !ticket)
    throw new Error("T3 settings are unavailable.");
  const url = new URL("/ws", t3);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(
      () => finish(new Error("T3 settings timed out.")),
      timeoutMs,
    );
    function finish(error, value) {
      clearTimeout(timer);
      socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null;
      try {
        socket.close();
      } catch {
        // A socket that never opened cannot be closed politely.
      }
      if (error) reject(error);
      else resolve(value);
    }
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: REQUEST_ID,
          tag: "server.getSettings",
          payload: {},
          headers: [],
        }),
      );
    socket.onerror = socket.onclose = () =>
      finish(new Error("T3 settings are unavailable."));
    socket.onmessage = ({ data }) => {
      try {
        const decoded = JSON.parse(data);
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (frame?._tag !== "Exit" || String(frame.requestId) !== REQUEST_ID)
            continue;
          if (frame.exit?._tag === "Success") finish(null, frame.exit.value);
          else finish(new Error("T3 declined the settings request."));
        }
      } catch {
        finish(new Error("T3 settings response was not understood."));
      }
    };
  });
}

export function createProviderIdentities({
  t3,
  timeoutMs = 2000,
  request = (cookie) => readSettingsOverT3(t3, cookie, timeoutMs),
} = {}) {
  // `attempted` remembers ids this projection already tried to resolve, so an
  // instance settings never lists (a retired provider, a deleted instance) is
  // asked about once and then treated as absent - not once per bootstrap.
  let cache = { entries: {}, attempted: new Set(), checkedAt: null };
  let pending;

  // Only the instances the shell names leave the server, never the whole settings map.
  const pick = (ids) => {
    const entries = {};
    if (ids) for (const id of ids) if (cache.entries[id]) entries[id] = cache.entries[id];
    return { entries, checkedAt: cache.checkedAt, error: cache.error || null };
  };

  async function refresh(cookie, ids = null) {
    pending ??= request(cookie)
      .then((settings) => {
        cache = {
          entries: project(settings),
          attempted: new Set(),
          checkedAt: new Date().toISOString(),
          error: null,
        };
        return cache;
      })
      .catch((error) => {
        // Keep the last good names and the time they were read; only the error is new.
        cache = { ...cache, error: error?.message || "Lane identity is unavailable." };
        return cache;
      })
      .finally(() => {
        pending = null;
      });
    await pending;
    // Only a successful read proves settings named no such instance. A failed read
    // learned nothing, so those ids stay unattempted and the next bootstrap retries
    // them; an explicit refresh clears the memory so a fixed instance is picked up.
    if (!cache.error)
      for (const id of ids || []) if (!cache.entries[id]) cache.attempted.add(id);
    return pick(ids);
  }

  return {
    current: () => cache,
    // Serve the cache unless it cannot answer for an instance the shell names and
    // has not already tried.
    async read(cookie, referenced) {
      const ids = [...new Set((referenced || []).filter(Boolean))];
      const covered = ids.every(
        (id) => cache.entries[id] || cache.attempted.has(id),
      );
      if (cache.checkedAt && covered) return pick(ids);
      return refresh(cookie, ids);
    },
    refresh,
  };
}
