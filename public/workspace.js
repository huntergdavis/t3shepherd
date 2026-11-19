function pathSegment(value) {
  // URL parsers normalize literal and percent-encoded dot segments.
  if (value === "." || value === "..") return value.replaceAll(".", "%252E");
  return encodeURIComponent(value);
}

export function workspaceThreadPath(environmentId, threadId) {
  if (typeof environmentId !== "string" || !environmentId ||
      typeof threadId !== "string" || !threadId) return "/";
  return "/" + pathSegment(environmentId) + "/" + pathSegment(threadId);
}

function isAbsolutePath(path) {
  return path === "/" || (
    typeof path === "string" &&
    path.startsWith("/") &&
    !/[\\?#\u0000-\u0020\u007f]/.test(path) &&
    path.slice(1).split("/").every(Boolean)
  );
}

export function workspaceRoute(requestedPath, livePath, attributePath) {
  const currentPath = livePath || attributePath;
  const candidate = requestedPath ?? currentPath;
  const path = isAbsolutePath(candidate) ? candidate : "/";
  return { path, load: path !== currentPath };
}
