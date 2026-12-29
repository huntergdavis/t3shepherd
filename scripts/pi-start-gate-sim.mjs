#!/usr/bin/env node
// pi-start-gate simulation (#599): how many of S simultaneous Pi starts reach
// ready within T3's 60 s new_session limit, with no cap and with a cap of
// 2, 3 or 4 concurrent starts (waits counted against the same 60 s, a waiter
// gives up at the gate's 50 s budget). Pure arithmetic; burns no CPU.
//
// Two contention models:
//  - share: processor sharing. Each start needs `cpu` CPU-seconds; with `bg`
//    other runnable tasks on `cores` cores, each active start runs at
//    min(1, cores / (bg + active)) CPU-seconds per second.
//  - additive (review Sol, #600): a start takes `base` seconds plus `step`
//    seconds for each concurrently active start beyond two, fixed when it
//    starts.
const DEADLINE = 60, BUDGET = 50, DT = 0.01;

function share({ starts, cap, cpu, bg, cores }) {
  const left = Array(starts).fill(cpu), began = Array(starts).fill(null), done = Array(starts).fill(null), gaveUp = Array(starts).fill(false);
  for (let t = 0; t <= 120; t += DT) {
    let active = 0;
    for (let i = 0; i < starts; i++) if (began[i] !== null && done[i] === null) active++;
    for (let i = 0; i < starts; i++) {
      if (began[i] !== null || gaveUp[i]) continue;
      if (cap === 0 || active < cap) { began[i] = t; active++; } else if (t >= BUDGET) gaveUp[i] = true;
    }
    const rate = Math.min(1, cores / (bg + active));
    for (let i = 0; i < starts; i++) {
      if (began[i] === null || done[i] !== null) continue;
      left[i] -= rate * DT;
      if (left[i] <= 0) done[i] = t;
    }
  }
  return done.filter((t) => t !== null && t <= DEADLINE).length;
}

function additive({ starts, cap, base, step }) {
  const finish = [];
  const begun = [];
  let ok = 0;
  for (let i = 0; i < starts; i++) {
    // Earliest time a slot is free for start i (all arrive at t = 0).
    let t = 0;
    if (cap !== 0 && i >= cap) {
      const ends = finish.slice().sort((a, b) => a - b);
      t = ends[i - cap];
      if (t > BUDGET) continue;
    }
    const concurrent = begun.filter((s, j) => s <= t && finish[j] > t).length + 1;
    const end = t + base + step * Math.max(0, concurrent - 2);
    begun.push(t);
    finish.push(end);
    if (end <= DEADLINE) ok++;
  }
  return ok;
}

const caps = [0, 2, 3, 4];
const label = (cap) => cap === 0 ? "no cap" : `cap ${cap}`;
const row = (name, f) => console.log(`| ${name} | ${caps.map((cap) => f(cap)).join(" | ")} |`);
console.log(`| scenario | ${caps.map(label).join(" | ")} |`);
console.log(`|---|${caps.map(() => "---").join("|")}|`);
for (const [name, p] of [
  ["share: 5 starts, 8 s CPU, bg 4 (low)", { starts: 5, cpu: 8, bg: 4, cores: 8 }],
  ["share: 5 starts, 8 s CPU, bg 20 (today's load)", { starts: 5, cpu: 8, bg: 20, cores: 8 }],
  ["share: 10 starts, 8 s CPU, bg 30 (burst)", { starts: 10, cpu: 8, bg: 30, cores: 8 }],
  ["share: 10 starts, 25 s CPU, bg 20 (old bundle)", { starts: 10, cpu: 25, bg: 20, cores: 8 }],
  ["share: 5 starts, 14 s CPU, 1 core, bg 0 (harness)", { starts: 5, cpu: 14, bg: 0, cores: 1 }],
]) row(name, (cap) => `${share({ ...p, cap })}/${p.starts}`);
for (const [name, p] of [
  ["additive: 5 starts, 23 s + 4 s (Sol)", { starts: 5, base: 23, step: 4 }],
  ["additive: 5 starts, 10 s + 4 s", { starts: 5, base: 10, step: 4 }],
  ["additive: 10 starts, 23 s + 4 s", { starts: 10, base: 23, step: 4 }],
]) row(name, (cap) => `${additive({ ...p, cap })}/${p.starts}`);
