import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { directoryAnchor as anchor, fileIdentity as inode, spendStage, stageWindow } from "./gomodel-stage-supervision.mjs";
import { openAcknowledgementDirectory, readAcknowledgement } from "./gomodel-codex-operator.mjs";

const id = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function requireStage(condition) {
  if (!condition) throw new Error("approved_stage_refused");
}

const fileStamp = ({ dev, ino, size, ctimeNs, mtimeNs }) => [dev, ino, size, ctimeNs, mtimeNs].join(":");

async function stageFileProof(path, { executable = false, proc = false, cached } = {}) {
  requireStage(isAbsolute(path) && (proc || await realpath(path) === path));
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (proc ? 0 : constants.O_NOFOLLOW));
  try {
    const before = await file.stat({ bigint: true });
    requireStage(before.isFile() && (!executable || (before.mode & 0o111n) !== 0n));
    const stamp = fileStamp(before);
    if (cached?.stamp === stamp) return cached;
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await file.stat({ bigint: true });
    requireStage(before.size === after.size && before.ctimeNs === after.ctimeNs);
    return { sha256: hash.digest("hex"), stamp };
  } finally {
    await file.close();
  }
}

export async function stageFileDigest(path, options) {
  return (await stageFileProof(path, options)).sha256;
}

export function stageExecutablePin(path) {
  return stageFileProof(path, { executable: true });
}

export async function readStageExecutable(pid, cached) {
  requireStage(Number.isSafeInteger(pid) && pid > 1);
  const processDir = await open(`/proc/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    requireStage((await processDir.stat()).uid === process.getuid());
    return (await stageFileProof(join(anchor(processDir), "exe"), { executable: true, proc: true, cached })).sha256;
  } finally {
    await processDir.close();
  }
}

export async function withApprovedStage({
  root, runPath, approvalId, epoch, purpose, adapterPath, pins, executableRoles,
  now = Date.now, signal, validatePlan, execute, expireDuringRun = true,
}) {
  requireStage(id(approvalId) && id(epoch) && runPath === join(root, `run-${epoch}`));
  requireStage(root === await realpath(root) && runPath === await realpath(runPath));
  const custody = await openAcknowledgementDirectory(root);
  let run;
  try {
    run = await openAcknowledgementDirectory(runPath);
    const approval = await readAcknowledgement(join(anchor(custody), `approval-${approvalId}.json`));
    const plan = await readAcknowledgement(join(anchor(run), "launch.json"));
    validatePlan(plan);
    const planSha256 = digest(JSON.stringify(plan));
    requireStage(approval?.decision === "approved" && approval.purpose === purpose &&
      approval.id === approvalId && approval.epoch === epoch && approval.planSha256 === planSha256 &&
      approval.custody === inode(await custody.stat()) && approval.run === inode(await run.stat()));
    const { check: checkWindow, lifetime, start, end } = stageWindow(plan.window, now, signal);
    checkWindow();
    requireStage(plan.lane.cwd === await realpath(plan.lane.cwd));
    for (const role of Object.keys(pins)) {
      requireStage(await stageFileDigest(plan.artifacts?.[role], { executable: executableRoles.includes(role) }) === pins[role]);
    }
    requireStage(await stageFileDigest(plan.configuration) === plan.configurationSha256);
    requireStage(await stageFileDigest(plan.baseline) === plan.baselineSha256);
    requireStage(isAbsolute(adapterPath) && adapterPath === await realpath(adapterPath));
    const adapterFile = await open(adapterPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    let bytes;
    try {
      const info = await adapterFile.stat();
      requireStage(info.isFile() && info.size <= 128 * 1024);
      bytes = await adapterFile.readFile();
    } finally {
      await adapterFile.close();
    }
    requireStage(digest(bytes) === plan.adapterSha256);
    requireStage(inode(await run.stat()) === inode(await lstat(runPath)) &&
      inode(await custody.stat()) === inode(await lstat(root)));
    checkWindow();
    await spendStage(custody, approvalId, plan.epoch);
    const active = expireDuringRun ? lifetime() : signal ?? new AbortController().signal;
    return await execute({ bytes, plan, planSha256, checkWindow: expireDuringRun ? checkWindow : () => active.throwIfAborted(),
      start, end, signal: active });
  } finally {
    await Promise.all([run?.close(), custody.close()]);
  }
}
