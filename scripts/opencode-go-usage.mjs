#!/usr/bin/env node
import { readOpenCodeGoUsage } from "../lib/opencode-go-usage.mjs";

const args = process.argv.slice(2);
if (args.includes("--help") || args.some(arg => arg !== "--json")) {
  console.log("Usage: node scripts/opencode-go-usage.mjs [--json]");
  process.exitCode = args.includes("--help") ? 0 : 2;
} else {
  const usage = await readOpenCodeGoUsage();
  if (args.includes("--json")) console.log(JSON.stringify(usage, null, 2));
  else if (usage.unavailable) console.error(usage.unavailable);
  else {
    console.log("OpenCode Go shared allowance · checked " + usage.checkedAt);
    for (const [name, label] of [["rolling", "Rolling 5-hour"], ["weekly", "Weekly"], ["monthly", "Monthly"]]) {
      const window = usage.windows[name];
      console.log(label + ": " + (window
        ? window.usedPercent + "% used · " + Number(window.remainingPercent.toFixed(2)) + "% left" +
          (window.resetsAt ? " · resets " + window.resetsAt : " · reset time unavailable")
        : "Unavailable"));
    }
  }
  if (usage.unavailable) process.exitCode = 1;
}
