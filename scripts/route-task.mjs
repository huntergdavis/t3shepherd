#!/usr/bin/env node
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";

// Usage: node scripts/route-task.mjs [repository-relative-path ...]
const recommend = createModelTierRouter();
console.log(JSON.stringify(await recommend(process.argv.slice(2))));
