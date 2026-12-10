// Field-level projection of the allowlisted aggregate reads (#403). The
// sidecar relays only the fields the pinned release's usage structs declare
// (internal/usage/reader.go, endpoint_usage.go), with their types:
// - required: always serialized (no omitempty); a missing one is a malformed
//   answer, so the page cannot render it as zero;
// - nullable: required, but null is a valid value (pointer fields: costs);
// - optional: omitempty fields, relayed only when present.
// Undeclared fields are dropped. A wrong type, a missing required field or a
// malformed row makes the whole read unavailable rather than a false zero.
// The only size limit is the sidecar's transport byte bound.

const kinds = {
  count: (value) => Number.isSafeInteger(value) && value >= 0,
  cost: (value) => typeof value === "number" && Number.isFinite(value),
  text: (value) => typeof value === "string" && !/[\u0000-\u001f\u007f]/.test(value),
  // Native period labels: YYYY-MM-DD daily, YYYY-Www weekly (ISO), YYYY-MM
  // monthly, YYYY yearly.
  period: (value) => typeof value === "string" &&
    /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?|-W(?:0[1-9]|[1-4]\d|5[0-3]))?$/.test(value),
};

const field = (presence) => (kind, ...names) => names.map((name) => [name, { kind, presence }]);
const required = field("required"), nullable = field("nullable"), optional = field("optional");
const groupCache = [
  ...optional("count", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens",
    "local_cached_input_tokens", "local_cached_output_tokens"),
  ...optional("cost", "cached_input_cost"),
];
const costs = nullable("cost", "input_cost", "output_cost", "total_cost", "billed_cost");
const spec = (...entries) => new Map(entries);

const SCHEMAS = new Map([
  ["/admin/usage/summary", { object: spec(
    ...required("count", "total_requests", "total_input_tokens", "total_output_tokens", "total_tokens",
      "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "rewrite_tokens_saved"),
    ...nullable("cost", "total_input_cost", "total_output_cost", "total_cost", "total_billed_cost", "rewrite_cost_saved")) }],
  ["/admin/usage/daily", { rows: spec(
    ...required("period", "date"),
    ...required("count", "requests", "input_tokens", "output_tokens", "total_tokens"),
    ...optional("count", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens"),
    ...costs) }],
  ["/admin/usage/models", { rows: spec(
    ...required("text", "model", "provider"), ...optional("text", "provider_name"),
    ...required("count", "input_tokens", "output_tokens"), ...costs, ...groupCache) }],
  ["/admin/usage/user-paths", { rows: spec(
    ...required("text", "user_path"),
    ...required("count", "input_tokens", "output_tokens", "total_tokens"), ...costs, ...groupCache) }],
  ["/admin/usage/labels", { rows: spec(
    ...required("text", "label"),
    ...required("count", "requests", "input_tokens", "output_tokens", "total_tokens"), ...costs, ...groupCache) }],
  ["/admin/usage/endpoints", { rows: spec(
    ...required("text", "endpoint"), ...optional("text", "operation"),
    ...required("count", "requests", "input_tokens", "output_tokens", "total_tokens"), ...costs, ...groupCache) }],
  ["/admin/cache/overview", { overview: {
    summary: spec(...required("count", "total_hits", "exact_hits", "semantic_hits", "total_input_tokens",
      "total_output_tokens", "total_tokens"), ...nullable("cost", "total_saved_cost")),
    daily: spec(...required("period", "date"), ...required("count", "hits", "exact_hits", "semantic_hits",
      "input_tokens", "output_tokens", "total_tokens"), ...nullable("cost", "saved_cost")),
  } }],
]);

const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function projectObject(fields, value) {
  if (!isPlain(value)) return undefined;
  const out = {};
  for (const [name, { kind, presence }] of fields) {
    if (!Object.hasOwn(value, name)) {
      if (presence === "optional") continue;
      return undefined;
    }
    const item = value[name];
    if (!(kinds[kind](item) || (presence === "nullable" && item === null))) return undefined;
    out[name] = item;
  }
  return out;
}

function projectRows(fields, value) {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const row of value) {
    const projected = projectObject(fields, row);
    if (!projected) return undefined;
    out.push(projected);
  }
  return out;
}

// projectAggregate returns the projected value for an allowlisted path, or
// undefined when the answer does not fit its schema.
export function projectAggregate(path, value) {
  const schema = SCHEMAS.get(path);
  if (!schema) return undefined;
  if (schema.object) return projectObject(schema.object, value);
  if (schema.rows) return projectRows(schema.rows, value);
  if (!isPlain(value)) return undefined;
  const summary = projectObject(schema.overview.summary, value.summary);
  const daily = projectRows(schema.overview.daily, value.daily);
  return summary && daily ? { summary, daily } : undefined;
}

export const PROJECTED_PATHS = Object.freeze([...SCHEMAS.keys()]);

// Secret redaction for every other allowlisted read (#422). The pinned
// release already masks most secrets in its admin views, but some masks keep
// part of the value (provider keys as "sk-pr***********7Qa#2", auth keys'
// redacted_value) and some fields are only hashes or references. The sidecar
// replaces the whole value of every field below, at any depth, with the
// release's own full mask, so the page still sees that a value is set and
// how many there are, and never any part of one. Names are compared in lower
// case without punctuation. They are the secret-bearing JSON fields of the
// pinned release's admin answers (handler_provider_credentials.go,
// handler_mcpservers.go, handler_authkeys.go via authkeys.AuthKey,
// handler_mcpoauth.go, requestlog.go and live/broker.go headers and hashes,
// handler.go REDIS_URL) plus common credential field and header names.
export const REDACTED = "***********";
const SECRET_NAMES = new Set([
  "apikey", "apikeys", "apikeyhash", "apikeyproxyurls", "xapikey", "xgoogapikey", "apitoken", "authtoken",
  "authorization", "proxyauthorization", "cookie", "setcookie", "password", "passwd", "secret", "clientsecret",
  "secrethash", "secretkey", "privatekey", "accesstoken", "refreshtoken", "idtoken", "sessiontoken", "token",
  "bearer", "bearertoken", "serviceaccountjson", "serviceaccountjsonbase64", "redactedvalue", "proxyurl",
  "redisurl", "env", "credential", "credentials",
]);
// Any field whose normalized name ends like a credential is masked too.
const SECRET_SUFFIXES = ["apikey", "secret", "password", "token", "privatekey"];
const normalized = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
export function secretFieldName(name) {
  const plain = normalized(name);
  return SECRET_NAMES.has(plain) || SECRET_SUFFIXES.some((suffix) => plain.endsWith(suffix));
}

// maskUrl keeps a URL's scheme, host, port and path and masks the parts that
// can carry a credential: userinfo, every query value (names stay) and the
// fragment. The release stores MCP server URLs as configured, query included
// (config/mcp.go), and shows them (handler_mcpservers.go).
function maskUrl(url) {
  const hash = url.indexOf("#");
  let rest = hash < 0 ? url : url.slice(0, hash);
  const fragment = hash < 0 ? "" : "#" + REDACTED;
  const mark = rest.indexOf("?");
  let query = "";
  if (mark >= 0) {
    query = "?" + rest.slice(mark + 1).split("&").map((part) => {
      const equals = part.indexOf("=");
      if (equals < 0) return part === "" ? part : REDACTED;
      return part.slice(0, equals + 1) + (equals + 1 < part.length ? REDACTED : "");
    }).join("&");
    rest = rest.slice(0, mark);
  }
  // Userinfo was masked by maskUserinfo before; this keeps a URL whole on its own.
  const scheme = rest.indexOf("://");
  const slash = scheme < 0 ? -1 : rest.indexOf("/", scheme + 3);
  const authority = scheme < 0 ? "" : rest.slice(scheme + 3, slash < 0 ? rest.length : slash);
  const at = authority.lastIndexOf("@");
  if (at >= 0) rest = rest.slice(0, scheme + 3) + REDACTED + rest.slice(scheme + 3 + at);
  return rest + query + fragment;
}

// Inside any text, three rules mask what can carry a credential. Each is the
// anchored rule written beside it, run as one forward scan from native
// substring searches ("***********", "://"), so an 8 MiB answer such as a
// base64 image costs one pass, not one regex attempt per offset.
const MASK_RUN = "*".repeat(11);
const isSpace = (c) => (c >= 9 && c <= 13) || c === 32 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
const isLetter = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
const isSchemeChar = (c) => isLetter(c) || (c >= 48 && c <= 57) || c === 43 || c === 46 || c === 45;

// 1. A partial mask from the release, with the rest of its run:
//    /(?<![^\s"'*])[^\s"'*]*\*{11}[^\s"'*]*/g
function maskPartialMasks(text) {
  let at = text.indexOf(MASK_RUN);
  if (at < 0) return text;
  const stop = (c) => isSpace(c) || c === 34 || c === 39 || c === 42;
  let out = "", pos = 0;
  while (at >= 0) {
    let left = at;
    while (left > pos && !stop(text.charCodeAt(left - 1))) left--;
    let right = at + MASK_RUN.length;
    while (right < text.length && !stop(text.charCodeAt(right))) right++;
    out += text.slice(pos, left) + REDACTED;
    pos = right;
    at = text.indexOf(MASK_RUN, pos);
  }
  return out + text.slice(pos);
}

// schemeStart returns where the scheme before "://" at `at` starts: the first
// letter of the run of scheme characters before it, so a scheme glued to a
// word ("foo_https://", "1https://") is still a scheme; -1 if none.
function schemeStart(text, at, floor) {
  let start = at;
  while (start > floor && isSchemeChar(text.charCodeAt(start - 1))) start--;
  while (start < at && !isLetter(text.charCodeAt(start))) start++;
  return start < at ? start : -1;
}

// 2. Userinfo, before any URL parsing: from "://" to the last "@" before the
//    path or whitespace, as Go's url.Parse takes the last "@"
//    ("user:p@ss@host"); quotes and "#" included:
//    /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi
const WHITESPACE = /\s/g;
const nextMatch = (pattern, text, from) => {
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? text.length;
};

function maskUserinfo(text) {
  let at = text.indexOf("://");
  if (at < 0) return text;
  let out = "", pos = 0;
  // The next "/", whitespace and "@" at or after a position only move
  // forward, so each is searched once per stretch of text.
  let nextSlash = -1, nextSpace = -1, nextAt = -1;
  while (at >= 0) {
    const from = at + 3;
    if (nextAt < from) { const k = text.indexOf("@", from); nextAt = k < 0 ? text.length : k; }
    if (nextAt < text.length && schemeStart(text, at, 0) >= 0) {
      if (nextSlash < from) { const k = text.indexOf("/", from); nextSlash = k < 0 ? text.length : k; }
      if (nextSpace < from) nextSpace = nextMatch(WHITESPACE, text, from);
      const end = Math.min(nextSlash, nextSpace);
      if (nextAt < end) {
        // Search only this authority: a bounded slice, never back to the start.
        const last = from + text.slice(from, end).lastIndexOf("@");
        out += text.slice(pos, from) + REDACTED;
        pos = last;
      }
    }
    // The next "://" cannot fall inside this authority: it holds no "/".
    at = text.indexOf("://", from);
  }
  return out + text.slice(pos);
}

// 3. A whole URL, which runs to whitespace (quotes and brackets do not end its
//    query), through maskUrl: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/\S+/gi
function maskUrls(text) {
  let at = text.indexOf("://");
  if (at < 0) return text;
  let out = "", pos = 0;
  // The next whitespace at or after a position only moves forward, so it is
  // searched once per stretch, and only for a "://" that has a scheme.
  let nextSpace = -1;
  while (at >= 0) {
    const from = at + 3;
    const start = schemeStart(text, at, pos);
    if (start < 0) {
      at = text.indexOf("://", from);
      continue;
    }
    if (nextSpace < from) nextSpace = nextMatch(WHITESPACE, text, from);
    if (nextSpace === from) {
      at = text.indexOf("://", from);
      continue;
    }
    out += text.slice(pos, start) + maskUrl(text.slice(start, nextSpace));
    pos = nextSpace;
    at = text.indexOf("://", pos);
  }
  return out + text.slice(pos);
}

const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const BEARER_WORDS = ["bearer", "basic", "token"];
function maskAuthValues(text) {
  const lower = text.toLowerCase();
  return BEARER_WORDS.some((word) => lower.includes(word)) ? text.replace(BEARER, "$1 " + REDACTED) : text;
}
const redactText = (value) => maskAuthValues(maskUrls(maskUserinfo(maskPartialMasks(value))));
const maxDepth = 64;

function maskAll(value, depth) {
  if (depth > maxDepth) throw new Error("too deep");
  if (typeof value === "string") return value === "" ? value : REDACTED;
  if (Array.isArray(value)) return value.map((item) => maskAll(item, depth + 1));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, maskAll(item, depth + 1)]));
  return value;
}

function redact(value, depth) {
  if (depth > maxDepth) throw new Error("too deep");
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (isPlain(value)) {
    const out = {};
    for (const [name, item] of Object.entries(value)) {
      // Header maps keep their names; a credential header's value is masked.
      out[name] = secretFieldName(name) ? maskAll(item, depth + 1) : redact(item, depth + 1);
    }
    return out;
  }
  return value;
}

// redactSecrets returns the answer with every secret field masked, or
// undefined when it is not a JSON object or array or nests too deep.
export function redactSecrets(value) {
  if (value === null || typeof value !== "object") return undefined;
  try {
    return redact(value, 0);
  } catch {
    return undefined;
  }
}

// redactCsv applies the same rules to a CSV export (RFC 4180, as Go's
// encoding/csv writes it): every cell is redacted like JSON text, and every
// cell under a secret-named header is masked whole. It returns undefined for
// a body that does not parse, so nothing unchecked crosses.
export function redactCsv(text) {
  const rows = [];
  const unquoted = /[,\n"]|\r\n/g;
  let row = [], i = 0;
  const n = text.length;
  while (i < n) {
    let cell;
    if (text.charCodeAt(i) === 34) {
      const parts = [];
      let k = i + 1;
      for (;;) {
        const quote = text.indexOf('"', k);
        if (quote < 0) return undefined;
        parts.push(text.slice(k, quote));
        if (text.charCodeAt(quote + 1) === 34) { parts.push('"'); k = quote + 2; continue; }
        i = quote + 1;
        break;
      }
      cell = parts.join("");
      const next = text.charCodeAt(i);
      if (i < n && next !== 44 && next !== 10 && !(next === 13 && text.charCodeAt(i + 1) === 10)) return undefined;
    } else {
      unquoted.lastIndex = i;
      const match = unquoted.exec(text);
      if (match?.[0] === '"') return undefined;
      const end = match ? match.index : n;
      cell = text.slice(i, end);
      i = end;
    }
    row.push(cell);
    if (i >= n) { rows.push(row); row = null; break; }
    const c = text.charCodeAt(i);
    if (c === 44) {
      i++;
      if (i >= n) { row.push(""); rows.push(row); row = null; }
      continue;
    }
    i += c === 13 ? 2 : 1;
    rows.push(row);
    row = [];
  }
  const header = rows[0] ?? [];
  const secret = header.map((name) => secretFieldName(name));
  const encode = (value) => /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
  return rows.map((cells, r) => cells.map((value, c) =>
    encode(r > 0 && secret[c] && value !== "" ? REDACTED : redactText(value))).join(",")).join("\n") + (rows.length ? "\n" : "");
}
