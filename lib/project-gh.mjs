import { execFile } from "node:child_process";

// Raised when data that does not belong to the selected project is returned. Never recoverable:
// callers stop and print nothing from the offending response.
export class CrossProjectError extends Error {
  constructor(project, detail) {
    super(`Refusing cross-project data for ${project.key}: ${detail}`);
    this.name = "CrossProjectError";
  }
}

export class GhError extends Error {
  constructor(message, { status, path } = {}) {
    super(message);
    this.name = "GhError";
    this.status = status ?? null;
    this.path = path ?? null;
  }
}

// `gh` is invoked with an argument vector, never a shell. A bounded timeout applies to every call.
export function createGh({ bin = process.env.GH_BIN || "gh", timeoutMs = 20_000 } = {}) {
  return args => new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const text = `${stderr ?? ""}${stdout ?? ""}`;
      const status = /HTTP (\d{3})/.exec(text)?.[1] ?? (/Not Found/i.test(text) ? "404" : null);
      reject(new GhError(error.killed ? "gh timed out" : `gh failed${status ? ` (HTTP ${status})` : ""}`,
        { status: status ? Number(status) : null }));
    });
  });
}

const parse = (text, path) => {
  if (!text.trim()) return null;
  try { return JSON.parse(text); }
  catch { throw new GhError("gh returned unreadable JSON", { path }); }
};

// Every REST path is built from the project's own repository, so a call cannot name another repo.
export function projectApi(gh, project) {
  const base = `repos/${project.repo}`;
  const path = sub => `${base}/${sub.replace(/^\/+/, "")}`;
  const call = async (method, sub, fields = {}) => {
    const args = ["api", "--method", method, path(sub)];
    for (const [key, value] of Object.entries(fields)) {
      for (const item of Array.isArray(value) ? value : [value]) args.push("-f", `${key}=${item}`);
    }
    return parse(await gh(args), path(sub));
  };
  const get = async sub => parse(await gh(["api", path(sub)]), path(sub));
  return {
    get,
    post: (sub, fields) => call("POST", sub, fields),
    patch: (sub, fields) => call("PATCH", sub, fields),
    del: (sub, fields) => call("DELETE", sub, fields),
  };
}

// Defence in depth: an item that names a repository must name this project's repository.
export function assertOwn(project, item, what = "item") {
  if (!item || typeof item !== "object") return item;
  const own = `https://github.com/${project.repo}/`;
  for (const key of ["html_url", "url", "repository_url"]) {
    const value = item[key];
    if (typeof value !== "string" || !/^https:\/\/(api\.)?github\.com\//.test(value)) continue;
    const normalised = value.replace("https://api.github.com/repos/", "https://github.com/");
    if (!(normalised + "/").startsWith(own)) throw new CrossProjectError(project, `${what} ${key} names another repository`);
  }
  const full = item.base?.repo?.full_name ?? item.repository?.full_name;
  if (typeof full === "string" && full !== project.repo) throw new CrossProjectError(project, `${what} repository ${full}`);
  return item;
}

// Positive identity for an item a hook is about to act on: it must be the item that was asked for and
// its URL must name this project's repo. A missing or mismatched URL is refused, never assumed.
export function assertIdentity(project, item, number, kind) {
  assertOwn(project, item, `${kind} #${number}`);
  const base = `https://github.com/${project.repo}`;
  const allowed = kind === "pull request" ? [`${base}/pull/${Number(number)}`]
    : kind === "issue" ? [`${base}/issues/${Number(number)}`]
      : [`${base}/issues/${Number(number)}`, `${base}/pull/${Number(number)}`]; // the issues endpoint returns both
  if (item?.number !== Number(number) || !allowed.includes(item.html_url))
    throw new CrossProjectError(project, `${kind} #${number} response does not identify this project's item`);
  return item;
}

// GraphQL for Project boards. Variables are passed with -f so values are never parsed as numbers.
export async function graphql(gh, query, variables = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
  const body = parse(await gh(args), "graphql");
  if (body?.errors?.length) throw new GhError(`GraphQL error: ${String(body.errors[0]?.message ?? "unknown").slice(0, 200)}`);
  return body?.data ?? null;
}
