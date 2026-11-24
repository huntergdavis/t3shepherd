#!/usr/bin/env node
// `gh` stand-in for CLI end-to-end tests: loads state from FAKE_GH_STATE, runs, writes it back.
import { readFileSync, writeFileSync } from "node:fs";
import { createFakeGh } from "./fake-gh.mjs";

const file = process.env.FAKE_GH_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
try {
  const out = await createFakeGh(state)(process.argv.slice(2));
  writeFileSync(file, JSON.stringify(state));
  process.stdout.write(out);
} catch (error) {
  writeFileSync(file, JSON.stringify(state));
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
