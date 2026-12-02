import { lookup as dnsLookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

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

const fixtureHost = "fixture-upstream.invalid";
const maxBytes = 64 * 1024;
export const chatRoute = "/v1/chat/completions";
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

async function* checkedBody(response, streaming, credential, observe) {
  response.setEncoding("utf8");
  let buffered = "";
  try {
    for await (const chunk of response) {
      buffered += chunk;
      if (streaming) {
        let separator;
        while ((separator = /\r?\n\r?\n/.exec(buffered))) {
          const end = separator.index + separator[0].length;
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end);
          if (Buffer.byteLength(frame) > maxBytes || frame.includes(credential)) throw unavailable();
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          if (data && data !== "[DONE]") checkMessage(data, credential);
          yield frame;
        }
      }
      if (Buffer.byteLength(buffered) > maxBytes) throw unavailable();
    }
    if (!streaming) {
      checkMessage(buffered, credential);
      observe?.("body_validated");
      yield buffered;
    } else if (buffered.length) throw unavailable();
  } catch { throw unavailable(); }
  finally { response.destroy(); }
}

function relay({ origin, credential, ca, resolveAddress, idleMs, onIdle, systemOne = false }) {
  const route = systemOne ? systemOneRoute : chatRoute;
  const upstreamPath = systemOne ? systemOneUpstreamPath : chatRoute;
  if (typeof credential !== "string" || !/^[A-Za-z0-9_-]{24,256}$/.test(credential)) throw unavailable();
  return async function open(method, path, body, signal, observe) {
    observe?.("before_connection");
    if (method !== "POST" || path !== route || (systemOne && body?.stream !== undefined)) throw unavailable();
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > maxBytes) throw unavailable();
    const selected = await resolveAddress(origin.hostname);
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
        const req = request(new URL(upstreamPath, origin), {
          method: "POST", agent, signal,
          headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload) },
        }, response => {
          response.once("close", () => agent.destroy());
          const type = body.stream ? "text/event-stream" : "application/json";
          const status = response.statusCode;
          observe?.("http_status", status);
          if (status !== 200 || response.headers["content-type"]?.split(";")[0] !== type) {
            if (status === 200) observe?.("response_headers");
            response.destroy();
            return reject(unavailable());
          }
          observe?.("response_body");
          resolve({ type, body: checkedBody(response, body.stream, credential, observe), cancel: () => response.destroy() });
        });
        req.setTimeout(idleMs, () => { onIdle?.(); req.destroy(unavailable()); });
        req.once("error", () => reject(unavailable()));
        req.end(payload);
      });
    } catch {
      agent.destroy();
      throw unavailable();
    }
  };
}

function publicEgress(origin, credential, systemOne) {
  return relay({
    origin: new URL(origin), credential, systemOne, idleMs: 15_000,
    resolveAddress: async host => selectDialAddress(await dnsLookup(host, { all: true, order: "verbatim" })),
  });
}

export function createOpenAiEgress(credential) {
  return publicEgress("https://api.openai.com", credential, false);
}

export function createSystemOneEgress(credential) {
  return publicEgress("https://opencode.ai", credential, true);
}

// Private-address exception is available only to the explicit synthetic
// fixture, under its fixed non-resolving DNS name and supplied trust anchor.
export function createFixtureEgress({ port, credential, ca, family = 4, idleMs = 800, onIdle, systemOne = false }) {
  if (!ca || !Number.isInteger(port) || port < 1 || port > 65535 || ![4, 6].includes(family)) throw unavailable();
  return relay({
    origin: new URL("https://" + fixtureHost + ":" + port), credential, ca, idleMs, onIdle, systemOne,
    resolveAddress: async () => ({ address: family === 4 ? "127.0.0.1" : "::1", family }),
  });
}
