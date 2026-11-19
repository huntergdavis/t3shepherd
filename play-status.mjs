import { isIP } from "node:net";

const unconfigured = {
  play: null,
  playReason: "Play is unavailable pending the hosting decision in issue #5.",
};

function allowedTarget(url, deskOrigins) {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    return false;
  const host = url.hostname;
  if (deskOrigins.has(url.origin) || host === "localhost" || host === "[::1]")
    return true;
  if (isIP(host) !== 4) return false;
  const [first, second] = host.split(".").map(Number);
  return first === 127 || (first === 100 && second >= 64 && second <= 127);
}

export function createPlayStatus(configuredUrl, deskOrigins, request = fetch) {
  let result = { play: null, playReason: configuredUrl ? null : unconfigured.playReason, checkedAt: null };
  let pending;

  async function probe() {
    if (!configuredUrl) return unconfigured;
    const url = URL.parse(configuredUrl);
    if (!url || !allowedTarget(url, deskOrigins))
      return { play: null, playReason: "The configured Play address is not allowed." };

    try {
      const response = await request(url.href, {
        method: "HEAD",
        redirect: "manual",
        credentials: "omit",
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok) return { play: url.href, playReason: null };
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        const target = location && URL.parse(location, url);
        if (target && deskOrigins.has(target.origin) &&
            ["/", "/desk/"].includes(target.pathname))
          return unconfigured;
        return { play: null, playReason: "The configured Play address redirects and may require sign-in. It does not lead directly to the game." };
      }
    } catch {
      return { play: null, playReason: "The configured Play address could not be reached." };
    }
    return { play: null, playReason: "The configured Play address did not return a successful response." };
  }

  return {
    current: () => result,
    read: () => pending ?? result,
    refresh() {
      // An explicit refresh can share a probe already in flight.
      pending ??= probe()
        .then((next) => (result = { ...next, checkedAt: new Date().toISOString() }))
        .finally(() => { pending = null; });
      return pending;
    },
  };
}
