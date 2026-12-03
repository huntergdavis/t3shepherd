#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { buffer } from "node:stream/consumers";
import { evaluateReviewTriage } from "../lib/decisions/review-triage-evaluation.mjs";

const corpus = new URL("../test/fixtures/review-triage-severity.json", import.meta.url);
const corpusCeilingBytes = 16 * 1024;

if (process.argv.length !== 2) {
  console.error("Usage: node scripts/evaluate-review-triage.mjs");
  process.exitCode = 2;
} else {
  try {
    // The stream's end offset is inclusive, so read at most one byte past the ceiling.
    const bytes = await buffer(createReadStream(corpus, { end: corpusCeilingBytes }));
    if (bytes.length > corpusCeilingBytes) throw new Error("Synthetic corpus exceeds byte ceiling");
    const cases = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    console.log(JSON.stringify(await evaluateReviewTriage(cases)));
  } catch {
    console.error("Cannot evaluate the checked-in synthetic review-triage corpus.");
    process.exitCode = 1;
  }
}
