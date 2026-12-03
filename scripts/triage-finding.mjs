#!/usr/bin/env node
import { createReviewTriage } from "../lib/decisions/review-triage.mjs";

// Usage: jq .confirmedBug test/fixtures/review-triage.json | node scripts/triage-finding.mjs
const inputCeilingBytes = 8_192;

async function readFinding() {
  if (process.stdin.isTTY || process.argv.length !== 2) return;
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > inputCeilingBytes) return;
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    // The advice will report invalid input without disclosing the payload.
  }
}

const triage = createReviewTriage();
console.log(JSON.stringify(await triage(await readFinding())));
