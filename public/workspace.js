function pathSegment(value) {
  // URL parsers normalize literal and percent-encoded dot segments.
  if (value === "." || value === "..") return value.replaceAll(".", "%252E");
  return encodeURIComponent(value);
}

export function workspaceThreadPath(environmentId, threadId) {
  return "/" + pathSegment(environmentId) + "/" + pathSegment(threadId);
}

export function workspaceRoute(requestedPath, livePath, attributePath) {
  const currentPath = livePath || attributePath;
  const path = requestedPath || currentPath || "/";
  return { path, load: path !== currentPath };
}
