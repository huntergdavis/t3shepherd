import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// #114: the workspace is laid out by flex, not by viewport offsets. The real-browser open/close/open measurement is
// scripts/verify-workspace-browser.mjs (it needs Playwright); this keeps the CSS contract from regressing in npm test.
const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (selector) => {
  const found = [...css.matchAll(/(^|\n)([^{}\n][^{}]*)\{([^{}]*)\}/g)].filter((m) => m[2].trim() === selector);
  assert.ok(found.length, "a rule for " + selector);
  return found.map((m) => m[3]).join(";");
};

test("the page is a viewport-tall flex column while the workspace is shown, and the iframe takes what is left", () => {
  const body = rule("body:has(#workspace:not([hidden]))");
  assert.match(body, /display:\s*flex/);
  assert.match(body, /flex-direction:\s*column/);
  assert.match(body, /height:\s*100dvh/);
  const main = rule("body:has(#workspace:not([hidden])) > main");
  assert.match(main, /flex:\s*1 1 0/);
  assert.match(main, /min-height:\s*0/);
  // A flex column does not stretch an item with auto margins: main must have none, and must span the page.
  assert.match(main, /margin:\s*0\b/, "main drops its margin:auto while the workspace is shown");
  assert.match(main, /width:\s*100%/);
  assert.match(main, /align-self:\s*stretch/);
  const panel = rule("main > #workspace:not([hidden])");
  assert.match(panel, /display:\s*flex/);
  assert.match(panel, /flex:\s*1 1 0/);
  const frame = rule("#workspace iframe");
  assert.match(frame, /flex:\s*1 1 0/);
  assert.match(frame, /height:\s*auto/);
  assert.match(frame, /min-height:\s*0/);
});

test("no fixed viewport offset sizes the workspace iframe, and an empty notice takes no room", () => {
  assert.doesNotMatch(rule("#workspace iframe"), /calc\(\s*100dvh/, "no calc(100dvh - Npx) on the workspace iframe");
  assert.doesNotMatch(css, /#workspace iframe\s*\{[^}]*max\(320px/, "no fixed floor offset on the workspace iframe");
  assert.doesNotMatch(css, /@media[^{]*\{[^@]*\n\s*iframe\s*\{[^}]*calc\(100dvh/, "no per-breakpoint viewport offset on iframes");
  assert.match(rule("#notice:empty"), /display:\s*none/);
});

test("decision records keep their whitespace: the raw record style is pre-wrap", () => {
  assert.match(rule(".decision-raw"), /white-space:\s*pre-wrap/);
});

test("the Play iframe fills its panel within a bounded disclosure row", () => {
  assert.match(rule("#desk-disclosures:has(> #desk-play:not([hidden]))"), /block-size:\s*min\(24rem,\s*46dvh\)/);
  assert.match(rule("#desk-play iframe"), /height:\s*100%/);
  assert.match(rule("#desk-play iframe"), /width:\s*100%/);
});

test("the shared divider and resized upper pane apply whenever Workspace is visible", () => {
  assert.match(rule("#desk-resize"), /display:\s*none/);
  assert.match(rule("main:has(> #workspace:not([hidden])) > #desk-resize"), /display:\s*grid/);
  assert.match(rule("main:has(> #workspace:not([hidden])) > #desk-upper"), /flex:\s*0 1 var\(--desk-upper-height, auto\)/);
  assert.match(rule("main:has(> #workspace:not([hidden])) > #desk-upper > #desk-disclosures:has(> #desk-play:not([hidden]) > iframe)"), /max-block-size:\s*none/);
});

test("opening Play reserves its own height and bounds the scrollable upper content", () => {
  const area = "main:has(> #workspace:not([hidden])) > #desk-upper";
  const disclosures = " > #desk-disclosures:has(> #desk-play:not([hidden]) > iframe)";
  assert.match(rule(area + " #desk-play:has(> iframe)"), /flex:\s*1 0 max\(7.5rem, var\(--desk-play-pane-min\)\)/);
  assert.match(rule(area + disclosures), /flex:\s*1 0 auto/);
  assert.match(rule(area + disclosures + " > .desk-panel:not(#desk-play)"), /flex:\s*0 0 var\(--desk-context-band\)/);
  assert.match(rule("#desk-strip:not([hidden]) + " + area + ":has(#desk-play:not([hidden]) > iframe) > #content:not([hidden])"), /max-height:\s*var\(--desk-context-band\)/);
  assert.match(rule(area), /overflow:\s*auto/);
});
