export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";

export function omitT3McpBearer(env = process.env) {
  const filtered = { ...env };
  delete filtered[T3_MCP_BEARER_ENV];
  return filtered;
}

export function filterT3McpSpawnContext(context) {
  return { ...context, env: omitT3McpBearer(context.env) };
}

export function createFilteredUserBashOperations(local, defaultEnv = () => process.env) {
  return {
    exec(command, cwd, options = {}) {
      return local.exec(command, cwd, {
        ...options,
        env: omitT3McpBearer(options.env ?? defaultEnv()),
      });
    },
  };
}

export function withPiBin(env, binDir, delimiter) {
  const shellEnv = { ...env };
  const pathKey = Object.keys(shellEnv).find(key => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = shellEnv[pathKey] ?? "";
  const entries = currentPath.split(delimiter).filter(Boolean);
  if (!entries.includes(binDir)) {
    shellEnv[pathKey] = [binDir, currentPath].filter(Boolean).join(delimiter);
  }
  return shellEnv;
}
