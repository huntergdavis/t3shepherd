import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/t3.js", import.meta.url), "utf8");

test("bootstrap preload credentials match readDesk fetch (Refs #510)", () => {
  const links = [...html.matchAll(/<link\b[^>]*>/gs)].map((m) => m[0]);
  const preload = links.find(
    (tag) => /rel="preload"/.test(tag) && /href="\/desk\/api\/bootstrap"/.test(tag),
  );
  assert.ok(preload, "expected a preload link for /desk/api/bootstrap");

  const crossoriginMatch = preload.match(/\bcrossorigin(?:\s*=\s*"([^"]*)")?/);
  const crossorigin =
    crossoriginMatch === null
      ? null
      : crossoriginMatch[1] === undefined
        ? "anonymous"
        : crossoriginMatch[1];

  // readDesk reaches the bootstrap through api(), whose fetch uses the default
  // same-origin credentials mode (no `credentials` option).
  const apiStart = js.indexOf("export async function api");
  assert.ok(apiStart >= 0, "expected api() in t3.js");
  const apiEnd = js.indexOf("async function", apiStart + 1);
  const apiText = js.slice(apiStart, apiEnd === -1 ? undefined : apiEnd);
  const hasCredentialsOption = /\bcredentials\s*:/.test(apiText);

  // Same-origin credentials on both sides: the preload must not request CORS
  // with omitted credentials (crossorigin="anonymous"), otherwise the browser
  // treats the two requests as distinct and downloads bootstrap twice.
  assert.equal(
    hasCredentialsOption,
    false,
    "api() fetch must keep the default same-origin credentials mode",
  );
  assert.equal(
    crossorigin,
    null,
    "preload link must not set crossorigin (same-origin credentials)",
  );
});
