import { lookup as dnsLookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect as tlsConnect, rootCertificates } from "node:tls";
import { createPiStreamObservation } from "./gomodel-pi-stream-observation.mjs";
import { claudeMessagesPath } from "./gomodel-claude-route.mjs";

const denied = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) denied.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  denied.addSubnet(address, prefix, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export const fixtureUpstreamHost = "fixture-upstream.invalid";
const maxBytes = 64 * 1024;
const maxCodexResponseBytes = 1024 * 1024;
export const chatRoute = "/v1/chat/completions";
export const piOpencodeOrigin = "https://opencode.ai";
export const piOpencodePath = "/inference/go/v1/chat/completions";
export const piOpencodeModel = "deepseek-v4.1-flash";
export const codexBasePath = "/backend-api/codex";
export const codexResponsesPath = codexBasePath + "/responses";
export const chatgptCodexOrigin = "https://chatgpt.com";
export const chatgptCodexTrust = rootCertificates.join("\n");
export const systemOneRoute = "/v1/systemone";
export const systemOneUpstreamPath = "/zen/go/v1/systemone";
const unavailable = () => new Error("Provider relay unavailable");

export function selectDialAddress(answers) {
  if (!Array.isArray(answers) || !answers.length || answers.some(({ address, family }) =>
    isIP(address) !== family || address.includes("%") ||
    (family === 4 ? denied.check(address, "ipv4") :
      family !== 6 || !globalV6.check(address, "ipv6") || denied.check(address, "ipv6")))) throw unavailable();
  return answers[0];
}

function checkMessage(data, credential) {
  // Compare both wire spelling and parsed JSON strings before publishing.
  if (data.includes(credential) || JSON.stringify(JSON.parse(data)).includes(credential)) throw unavailable();
}

const sseDone = "data: [DONE]\n\n";
const sseComment = ":\n\n";
const sseEventName = /^[A-Za-z0-9_.-]{1,64}$/;

function canonicalSseFrame(frame, withheld, requireTypedEvent, piStream, maxFrameBytes) {
  if (withheld.some(value => frame.includes(value))) throw unavailable();
  let event, data;
  for (const line of frame.split(/\r?\n/)) {
    if (line.includes("\r")) throw unavailable();
    if (line.startsWith(":")) continue;
    const field = /^(data|event): ?([^\r\n]*)$/.exec(line);
    if (!field) throw unavailable();
    if (field[1] === "data" && data === undefined) data = field[2];
    else if (field[1] === "event" && event === undefined && sseEventName.test(field[2])) event = field[2];
    else throw unavailable();
  }

  if (data === undefined && event === undefined) return sseComment;
  if (data === "[DONE]" && event === undefined) {
    if (requireTypedEvent) throw unavailable();
    return sseDone;
  }
  if (data === undefined) throw unavailable();
  const value = JSON.parse(data);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (event !== undefined && Object.hasOwn(value, "type") && value.type !== event)) throw unavailable();
  if (requireTypedEvent && (typeof value.type !== "string" || !sseEventName.test(value.type) ||
      ["error", "response.failed", "response.incomplete", "response.cancelled"].includes(value.type))) throw unavailable();

  // JSON.parse has checked the grammar. Normalize tokens without rounding numbers,
  // and reject keys that become duplicates after decoding their JSON escapes.
  const objects = [];
  const json = data.replace(/("(?:[^"\\]|\\.)*")([ \t]*:)?|[{}]|[ \t]+/g, (token, literal, colon) => {
    if (token === "{") objects.push(new Set());
    if (token === "}") objects.pop();
    if (!literal) return token.trim();

    const decoded = JSON.parse(literal);
    if (!decoded.isWellFormed()) throw unavailable();
    if (colon) {
      const keys = objects.at(-1);
      if (keys.has(decoded)) throw unavailable();
      keys.add(decoded);
    }
    return JSON.stringify(decoded) + (colon ? ":" : "");
  });
  if (withheld.some(value => json.includes(value))) throw unavailable();
  const canonical = (event === undefined ? "" : "event: " + event + "\n") + "data: " + json + "\n\n";
  if (Buffer.byteLength(canonical) > maxFrameBytes) throw unavailable();
  piStream?.record(value, json);
  return canonical;
}

async function* checkedBody(response, streaming, credential, observe, maxTotalBytes, account, missingCodexType,
  requireCleanDone = false, piSessionId, requireCleanEof = false, maxFrameBytes = maxBytes) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let buffered = "";
  let totalBytes = 0;
  let done = false;
  const withheld = [credential];
  if (account !== undefined) withheld.push(account);
  if (piSessionId !== undefined) withheld.push(piSessionId);
  let observeFirstFrame = account === undefined ? undefined : observe;
  let requireTypedEvent = missingCodexType;
  let leadingComments = 0;
  let streamCheck = "upstream-transport";
  const piStream = piSessionId !== undefined && observe ? createPiStreamObservation({ includeUsageCounts: true }) : undefined;
  try {
    for await (const chunk of response) {
      streamCheck = "upstream-frame";
      if (done) throw unavailable();
      totalBytes += chunk.length;
      if (totalBytes > maxTotalBytes) throw unavailable();
      buffered += decoder.decode(chunk, { stream: true });
      if (streaming) {
        let separator;
        while ((separator = /\r?\n\r?\n/.exec(buffered))) {
          const end = separator.index + separator[0].length;
          if (Buffer.byteLength(buffered.slice(0, end)) > maxFrameBytes) throw unavailable();
          const frame = buffered.slice(0, separator.index);
          buffered = buffered.slice(end);
          if (!frame) continue;
          const canonical = canonicalSseFrame(frame, withheld, requireTypedEvent, piStream, maxFrameBytes);
          // A headerless stream must prove its type before even a heartbeat is sent.
          if (requireTypedEvent && canonical === sseComment) {
            leadingComments++;
            continue;
          }
          requireTypedEvent = false;
          observeFirstFrame?.("first_frame", "accepted");
          observeFirstFrame = undefined;
          for (; leadingComments > 0; leadingComments--) yield sseComment;
          if (canonical === sseDone && (requireCleanDone || requireCleanEof)) {
            if (buffered.length) throw unavailable();
            done = true;
            break;
          }
          const snapshot = piStream?.snapshot();
          if (snapshot) observe("pi_stream", snapshot);
          yield canonical;
          if (canonical === sseDone) return;
        }
      }
      if (Buffer.byteLength(buffered) > maxFrameBytes) throw unavailable();
      streamCheck = "upstream-transport";
    }
    streamCheck = "upstream-eof";
    buffered += decoder.decode();
    if (!streaming) {
      checkMessage(buffered, credential);
      observe?.("body_validated");
      yield buffered;
    } else {
      if (buffered.length || (requireCleanDone && !done) ||
          ((requireCleanDone || requireCleanEof) && !response.complete)) throw unavailable();
      if (done) yield sseDone;
      observeFirstFrame?.("first_frame", "missing");
    }
  } catch {
    if (requireCleanEof) observe?.("stream_check", streamCheck);
    observeFirstFrame?.("first_frame", "refused");
    throw unavailable();
  }
  finally {
    response.destroy();
  }
  if (requireTypedEvent) {
    if (requireCleanEof) observe?.("stream_check", "upstream-eof");
    throw unavailable();
  }
}

// RFC 9110 sections 5.6 and 8.3 define one media type with optional parameters.
const httpToken = /[!#$%&'*+.^_`|~0-9A-Za-z-]+/.source;
const httpQuotedString = /"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"/.source;
const mediaParameter = `${httpToken}=(?:${httpToken}|${httpQuotedString})`;
const mediaTypePrefix = new RegExp(`^${httpToken}/${httpToken}`);
const mediaTypeParameters = new RegExp(String.raw`^[ \t]*(?:;[ \t]*(?:${mediaParameter}[ \t]*)?)*$`, "i");

function observedSseContentType(values, observe) {
  if (values === undefined) {
    observe?.("content_type_fields", "missing");
    return true;
  }
  if (values.length !== 1) {
    observe?.("content_type_fields", "multiple");
    return false;
  }

  const value = values[0];
  const base = mediaTypePrefix.exec(value)?.[0];
  const matchesSse = base?.toLowerCase() === "text/event-stream";
  const validSyntax = base !== undefined && mediaTypeParameters.test(value.slice(base.length));
  observe?.("content_type_fields", "single");
  if (base !== undefined) observe?.("content_type_base", matchesSse ? "sse" : "other");
  observe?.("content_type_syntax", validSyntax ? "valid" : "malformed");
  return matchesSse && validSyntax;
}

const piErrorFields = {
  type: ["invalid_request_error", "authentication_error", "permission_error", "rate_limit_error"],
  code: ["invalid_value", "invalid_parameter", "unsupported_parameter", "missing_required_parameter",
    "model_not_found", "context_length_exceeded", "invalid_api_key", "insufficient_quota", "rate_limit_exceeded"],
  param: ["model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens",
    "temperature", "top_p", "tools", "tool_choice", "response_format", "store", "prompt_cache_key"],
};
const maxPiErrorBytes = 8 * 1024;

export function piUpstreamErrorCategories(error) {
  if (error === null || typeof error !== "object" || Array.isArray(error)) return "unavailable";
  return Object.fromEntries(Object.entries(piErrorFields).map(([field, allowed]) =>
    [field, allowed.find(category => category === error[field]) ?? "unknown"]));
}

const piErrorMediaTypes = new Map([
  ["application/json", "json"], ["application/problem+json", "problem-json"],
  ["text/plain", "plain-text"], ["text/html", "html"], ["text/event-stream", "sse"],
]);
const piErrorRootKeys = ["error", "errors", "type", "title", "status", "detail", "message", "code"];

function piErrorMedia(response) {
  const fields = response.headersDistinct["content-type"];
  const value = fields?.[0] ?? "";
  const base = mediaTypePrefix.exec(value)?.[0];
  if (fields?.length !== 1 || !base || !mediaTypeParameters.test(value.slice(base.length))) return "unavailable";
  const media = base.toLowerCase();
  return piErrorMediaTypes.get(media) ?? (/^application\/[^/]+\+json$/.test(media) ? "other-json" : "other");
}

function jsonShape(value) {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

export function piUpstreamJsonShape(observation) {
  const shapes = ["object", "array", "null", "string", "number", "boolean"];
  const shape = observation?.shape;
  if (!shapes.includes(shape)) return "unavailable";
  if (shape !== "object") return { shape };
  return { shape, keys: Object.fromEntries(piErrorRootKeys
    .filter(key => Object.hasOwn(observation.keys ?? {}, key) && observation.keys[key] === true)
    .map(key => [key, true])) };
}

async function readPiUpstreamError(response, media) {
  const unavailable = { error: "unavailable", json: "unavailable" };
  if (!["json", "problem-json", "other-json"].includes(media)) return unavailable;

  try {
    const bytes = Buffer.alloc(maxPiErrorBytes);
    let length = 0;
    for await (const chunk of response) {
      if (length + chunk.length > bytes.length) return unavailable;
      length += chunk.copy(bytes, length);
    }
    if (!response.complete) return unavailable;
    const data = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const envelope = JSON.parse(data);
    const shape = jsonShape(envelope);
    const keys = shape === "object" ?
      Object.fromEntries(piErrorRootKeys.filter(key => Object.hasOwn(envelope, key)).map(key => [key, true])) :
      undefined;
    return { error: piUpstreamErrorCategories(envelope?.error), json: piUpstreamJsonShape({ shape, keys }) };
  } catch {
    return unavailable;
  }
}

function relay({ origin, credential, ca, resolveAddress, idleMs, onIdle, systemOne = false,
  codexAccount, codexNativeModel, claudeModel, claudeAuthMode, piModel }) {
  const codexNative = codexNativeModel !== undefined;
  const codex = codexNative || codexAccount !== undefined;
  const pi = piModel !== undefined;
  const claude = claudeModel !== undefined;
  const claudeNative = claude && claudeAuthMode === "native";
  const claudeOAuth = claude && (claudeAuthMode === "oauth" || claudeNative);
  const route = codex ? codexResponsesPath : claude ? claudeMessagesPath : systemOne ? systemOneRoute : chatRoute;
  const upstreamPath = piModel !== undefined ? piOpencodePath : systemOne ? systemOneUpstreamPath : route;
  if (!codex && !claudeNative && (typeof credential !== "string" || !/^[A-Za-z0-9_-]{24,256}$/.test(credential))) throw unavailable();
  if (claude && !claudeNative && (!["api-key", "oauth"].includes(claudeAuthMode) ||
      credential.startsWith("sk-ant-oat01-") !== claudeOAuth)) throw unavailable();
  const openOnce = async function open(method, path, input, signal, observe, piSessionId) {
    observe?.("before_connection");
    const betaRoute = claude && path === route + "?beta=true";
    if (method !== "POST" || (path !== route && !betaRoute)) throw unavailable();
    const body = codex || claude ? input?.body : input;
    const bearer = claudeNative || codexNative ? input?.authorization : "Bearer " + credential;
    if (claudeNative && (typeof bearer !== "string" || !/^Bearer [A-Za-z0-9._~+\/=-]{16,4096}$/.test(bearer))) {
      throw unavailable();
    }
    const account = codexNative ? input?.account : codexAccount;
    if (codexNative && (body?.model !== codexNativeModel ||
        typeof bearer !== "string" || !/^Bearer [A-Za-z0-9._~+\/=-]{16,16384}$/u.test(bearer) ||
        typeof account !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(account))) throw unavailable();
    const secretValue = claudeNative || codexNative ? bearer.slice(7) : credential;
    const headers = { Authorization: bearer, "Content-Type": "application/json" };
    if (pi) {
      if (!isPiSessionId(piSessionId)) throw unavailable();
      headers["x-opencode-client"] = "pi";
      headers["x-opencode-session"] = piSessionId;
    }
    if (codex) {
      const session = input?.sessionId;
      if (body?.stream !== true || body.store !== false ||
          (session !== undefined && (typeof session !== "string" || !/^[A-Za-z0-9_.-]{1,200}$/.test(session)))) {
        throw unavailable();
      }
      headers["ChatGPT-Account-Id"] = account;
      if (session !== undefined) headers["Session-Id"] = session;
    }
    if (claude) {
      const { version, beta } = input ?? {};
      if (body?.model !== claudeModel || body.stream !== true ||
          typeof version !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(version) ||
          (beta !== undefined && (typeof beta !== "string" || beta.length > 512 ||
            !/^[a-z0-9-]+(?:, ?[a-z0-9-]+)*$/.test(beta)))) throw unavailable();
      const oauthBetaCount = beta?.split(",").filter(value => value.trim() === "oauth-2025-04-20").length ?? 0;
      if (claudeOAuth) {
        if (!betaRoute || version !== "2023-06-01" || oauthBetaCount !== 1) throw unavailable();
        headers.Accept = "application/json";
        headers["User-Agent"] = "claude-cli/2.1.326 (external, sdk-cli)";
        headers["x-app"] = "cli";
      } else {
        if (oauthBetaCount !== 0) throw unavailable();
        delete headers.Authorization;
        headers["x-api-key"] = credential;
      }
      headers["anthropic-version"] = version;
      if (beta !== undefined) headers["anthropic-beta"] = beta;
    }
    if (piModel !== undefined && (body?.model !== piModel || body.stream !== true)) throw unavailable();
    if (systemOne && body?.stream !== undefined) throw unavailable();
    const payload = codexNative ? undefined : JSON.stringify(body);
    if (codex && !codexNative && Buffer.byteLength(payload) > maxBytes) throw unavailable();
    if (codexNative && (!input.upload?.[Symbol.asyncIterator] || !Number.isSafeInteger(input.contentLength) ||
        input.contentLength <= 0)) throw unavailable();
    const contentLength = codexNative ? input.contentLength : Buffer.byteLength(payload);
    if (claude) observe?.("claude_dns");
    let selected;
    try { selected = await resolveAddress(origin.hostname); }
    catch (error) {
      if (pi) observe?.("failure", signal?.aborted ? "cancelled" : "transport");
      throw error;
    }
    if (pi && signal?.aborted) observe?.("failure", "cancelled");
    signal?.throwIfAborted();
    const tls = { ca, minVersion: "TLSv1.2", rejectUnauthorized: true };
    const agent = new Agent(tls);
    // Connect once to the checked numeric address. Keep the configured hostname
    // for SNI and certificate authorization, independent of ambient TLS policy.
    agent.createConnection = () => tlsConnect({
      ...tls, host: selected.address, family: selected.family, autoSelectFamily: false,
      port: Number(origin.port || "443"), servername: origin.hostname,
    });
    try {
      observe?.("transport");
      return await new Promise((resolve, reject) => {
        let closed, uploading, readingError = false;
        const failed = () => {
          if (closed) void closed.then(() => reject(unavailable()));
          else reject(unavailable());
        };
        const req = request(new URL(betaRoute ? path : upstreamPath, origin), {
          method: "POST", agent, signal,
          headers: { ...headers, "Content-Length": contentLength },
        }, response => {
          response.once("close", () => agent.destroy());
          const type = body.stream ? "text/event-stream" : "application/json";
          const status = response.statusCode;
          observe?.("http_status", status);
          if (codexNative && status === 401) {
            // Native Codex needs the status for auth recovery. Discard the
            // complete error response and retire the request before reporting it.
            readingError = true;
            response.destroy();
            void closed.then(() => resolve({ status: 401 }));
            return;
          }
          if (pi) {
            const fields = response.headersDistinct["content-type"];
            observedSseContentType(fields, observe);
            response.once("error", () => observe?.("failure", signal?.aborted ? "cancelled" : "transport"));
          }
          const codexType = codex ? response.headersDistinct["content-type"] : undefined;
          const matchesType = codex ? status === 200 && observedSseContentType(codexType, observe) :
            response.headers["content-type"]?.split(";", 1)[0] === type;
          const upstreamId = claude ? response.headersDistinct["request-id"] : undefined;
          const validId = !claude || (upstreamId?.length === 1 && /^[a-zA-Z0-9_-]{1,128}$/.test(upstreamId[0]) &&
            !upstreamId[0].includes(secretValue));
          if (status !== 200 || !matchesType || !validId) {
            if (pi) observe?.("failure", status !== 200 ? "status" : "media");
            if (claude && status === 200) observe?.(!matchesType ? "claude_media" : "claude_request_id");
            else if (status === 200) observe?.("response_headers");
            if (pi && observe && status >= 400 && status < 500) {
              readingError = true;
              const media = piErrorMedia(response);
              observe("http_4xx_media", media);
              void readPiUpstreamError(response, media).then(({ error, json }) => {
                observe("http_4xx_error", error);
                observe("http_4xx_json", json);
                response.destroy();
                failed();
              });
              return;
            }
            if (claude && status === 401) {
              readingError = true;
              const chunks = [];
              let settled = false;
              const finish = (revoked) => {
                if (settled) return;
                settled = true;
                response.destroy();
                if (revoked) reject(Object.assign(new Error("Provider relay unavailable"), { revokedClaudeOAuth: true }));
                else failed();
              };
              response.on("data", chunk => { chunks.push(chunk); });
              response.on("end", () => finish(Buffer.concat(chunks).toString("utf8").includes("OAuth access token has been revoked")));
              response.on("error", () => finish(false));
              return;
            }
            response.destroy();
            return failed();
          }
          observe?.("response_body");
          resolve({
            type, body: checkedBody(response, body.stream, secretValue, observe,
              !codexNative && codex ? maxCodexResponseBytes : Infinity, account,
              codex && codexType === undefined, pi, pi ? piSessionId : undefined, codexNative,
              codex ? maxBytes : Infinity),
            cancel: () => response.destroy(),
            ...(claude && { requestId: upstreamId[0] }),
            ...(closed && { closed }),
            ...(uploading && { uploading }),
          });
        });
        // A Codex slot keeps its lease until admitted HTTP requests have closed,
        // including attempts that failed before receiving response headers.
        if (codex || claude || piModel !== undefined) closed = new Promise(resolve => req.once("close", resolve));
        if (observe) req.once("socket", socket => {
          socket.once("secureConnect", () => { if (socket.authorized) observe("tls_connected"); });
        });
        if (!claude && idleMs > 0) req.setTimeout(idleMs, () => {
          if (pi) observe?.("failure", "timeout");
          onIdle?.();
          req.destroy(unavailable());
        });
        req.once("error", () => {
          if (pi) observe?.("failure", signal?.aborted ? "cancelled" : "transport");
          if (!readingError) failed();
        });
        if (codexNative) {
          uploading = pipeline(Readable.from(input.upload), req, { signal });
          void uploading.catch(() => {
            req.destroy();
            if (!readingError) failed();
          });
        } else req.end(payload);
      });
    } catch (err) {
      agent.destroy();
      if (err?.revokedClaudeOAuth) throw err;
      throw unavailable();
    }
  };
  return async function open(method, path, input, signal, observe, piSessionId) {
    try {
      return await openOnce(method, path, input, signal, observe, piSessionId);
    } catch (error) {
      if (error?.revokedClaudeOAuth) {
        return await openOnce(method, path, input, signal, observe, piSessionId);
      }
      throw error;
    }
  };
}

function publicEgress(origin, credential, systemOne) {
  return relay({
    origin: new URL(origin), credential, systemOne, idleMs: 0,
    resolveAddress: async host => selectDialAddress(await dnsLookup(host, { all: true, order: "verbatim" })),
  });
}

export function createOpenAiEgress(credential) {
  return publicEgress("https://api.openai.com", credential, false);
}

// Fresh stock Pi 1.4.0 sessions use UUIDv7. The disposable stage never resumes arbitrary session IDs.
export const isPiSessionId = value => typeof value === "string" && value.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

export function validatePiStageTarget({ origin, endpoint, model }) {
  if (origin !== piOpencodeOrigin || endpoint !== piOpencodePath || model !== piOpencodeModel) throw unavailable();
}

export function createPiStageEgress(credential, target) {
  validatePiStageTarget(target);
  return relay({
    origin: new URL(target.origin), credential, piModel: target.model, idleMs: 0,
    resolveAddress: async host => selectDialAddress(await dnsLookup(host, { all: true, order: "verbatim" })),
  });
}

export function createSystemOneEgress(credential) {
  return publicEgress("https://opencode.ai", credential, true);
}

// Private-address exception is available only to the explicit synthetic
// fixture, under its fixed non-resolving DNS name and supplied trust anchor.
function fixtureRelay({ port, credential, ca, family = 4, idleMs = 800, onIdle }, profile) {
  if (!ca || !Number.isInteger(port) || port < 1 || port > 65535 || ![4, 6].includes(family)) throw unavailable();
  return relay({
    origin: new URL("https://" + fixtureUpstreamHost + ":" + port), credential, ca, idleMs, onIdle, ...profile,
    resolveAddress: async () => ({ address: family === 4 ? "127.0.0.1" : "::1", family }),
  });
}

export function createFixturePiStageEgress(options, model) {
  if (typeof model !== "string" || !model) throw unavailable();
  return fixtureRelay(options, { piModel: model, idleMs: 0 });
}

export function createFixtureEgress(options) {
  return fixtureRelay(options, { systemOne: options.systemOne, idleMs: options.idleMs ?? 0 });
}

function codexAccountClaim(credential) {
  if (typeof credential !== "string" || credential.length > 16_384 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(credential)) throw unavailable();
  let account;
  try {
    const claims = JSON.parse(Buffer.from(credential.split(".")[1], "base64url").toString());
    account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  } catch {
    throw unavailable();
  }
  // The account claim and bearer come from the same snapshot. Only the upstream validates OAuth.
  if (typeof account !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(account)) throw unavailable();
  return account;
}

export function createFixtureCodexEgress(options) {
  return fixtureRelay(options, { codexAccount: codexAccountClaim(options.credential) });
}

export function createCodexCanaryEgress(credential) {
  return relay({
    origin: new URL(chatgptCodexOrigin), credential, codexAccount: codexAccountClaim(credential),
    ca: chatgptCodexTrust, idleMs: 15_000,
    resolveAddress: async host => selectDialAddress(await dnsLookup(host, { all: true, order: "verbatim" })),
  });
}

export function createCodexNativeEgress(model) {
  return relay({
    origin: new URL(chatgptCodexOrigin), codexNativeModel: model, ca: chatgptCodexTrust,
    resolveAddress: async host => selectDialAddress(await dnsLookup(host, { all: true, order: "verbatim" })),
  });
}

export function createFixtureCodexNativeEgress(options, model) {
  return fixtureRelay({ ...options, idleMs: 0 }, { codexNativeModel: model });
}

export function createClaudeStageEgress(credential, model, authMode) {
  if (typeof model !== "string" || !/^claude-[a-z0-9.-]+$/.test(model)) throw unavailable();
  return relay({
    origin: new URL("https://api.anthropic.com"), credential, claudeModel: model, claudeAuthMode: authMode, idleMs: 15_000,
    resolveAddress: async host => selectDialAddress(await dnsLookup(host, { all: true, order: "verbatim" })),
  });
}

export function createFixtureClaudeStageEgress(options) {
  return fixtureRelay(options, { claudeModel: options.model, claudeAuthMode: options.authMode ?? "api-key" });
}
