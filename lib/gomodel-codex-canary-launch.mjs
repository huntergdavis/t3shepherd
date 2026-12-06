import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { canaryRefused, codexCanary as canary } from "./gomodel-codex-canary.mjs";
import { isCodexIdentity, openAcknowledgementDirectory, readAcknowledgement } from "./gomodel-codex-operator.mjs";
import { relayAcknowledgementFilename } from "./gomodel-codex-relay-slot.mjs";
import { statusFilename } from "./gomodel-codex-sync.mjs";

const exec = promisify(execFile);
const gitSha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const hexSha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const absolute = value => typeof value === "string" && isAbsolute(value);
const reference = value => typeof value === "string" && value.trim().length > 0;
const anchor = directory => `/proc/self/fd/${directory.fd}`;
const identity = info => `${info.dev}:${info.ino}`;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const launchPlan = "launch.json";
export const codexSharedPurpose = "codex-shared-stage";
const policy = Object.freeze({
  maxAttempts: 1, codexRequestRetries: 0, codexStreamRetries: 0, goModelRetries: 0, directRollbackProof: false,
});

// Linux execute checks and file seals require syscalls unavailable in Node.
// Fd 3 is the input. Additional fds can require execute permission.
const executableSnapshot = `
import fcntl, os, sys

def executable(fd):
    return os.access(f"/proc/self/fd/{fd}", os.X_OK, effective_ids=True)

if not all(executable(int(fd)) for fd in sys.argv[2:]):
    sys.exit(1)

snapshot = os.memfd_create("canary-release", os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
with os.fdopen(3, "rb", closefd=False) as source, os.fdopen(snapshot, "wb", closefd=False) as dest:
    source.seek(0)
    remaining = int(sys.argv[1])
    while remaining:
        chunk = source.read(min(remaining, 1024 * 1024))
        if not chunk:
            sys.exit(1)
        dest.write(chunk)
        remaining -= len(chunk)

os.fchmod(snapshot, 0o500 if len(sys.argv) > 2 else 0o400)
seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
fcntl.fcntl(snapshot, fcntl.F_ADD_SEALS, seals)
if len(sys.argv) > 2 and not executable(snapshot):
    sys.exit(1)

os.write(1, f"{snapshot}\\n".encode("ascii"))
os.close(1)
sys.stdin.buffer.read(1)
`;

async function checkedDirectory(path, expected) {
  if (!absolute(path) || await realpath(path) !== path) throw canaryRefused();
  const directory = await openAcknowledgementDirectory(path);
  try {
    const info = await directory.stat({ bigint: true });
    if ((info.mode & 0o7777n) !== 0o700n || (expected !== undefined && identity(info) !== expected)) {
      throw canaryRefused();
    }
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

async function assertDirectoryAt(path, directory) {
  if (await realpath(path) !== path) throw canaryRefused();
  const named = await lstat(path, { bigint: true });
  if (!named.isDirectory() || named.uid !== BigInt(process.getuid()) || (named.mode & 0o7777n) !== 0o700n ||
      identity(named) !== identity(await directory.stat({ bigint: true }))) throw canaryRefused();
}

async function openReleaseFile(pin) {
  if (!absolute(pin?.path) || !hexSha(pin.sha256) || await realpath(pin.path) !== pin.path) throw canaryRefused();
  const file = await open(pin.path, readFlags);
  try {
    if (!(await file.stat()).isFile()) throw canaryRefused();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function verifyBinaryHash(file, expected) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  if (hash.digest("hex") !== expected) throw canaryRefused();
  return bytes;
}

async function sealReleaseFile(files, bytes, executable = false) {
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", executableSnapshot, String(bytes),
    ...(executable ? files.map((_, index) => String(index + 3)) : [])], {
    env: {},
    stdio: ["pipe", "pipe", "ignore", ...files.map(file => file.fd)],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const exited = once(child, "close").then(([code]) => code === 0, () => false);
  child.stdin.on("error", () => {});
  let snapshot;
  try {
    let reply = "";
    for await (const chunk of child.stdout) {
      reply += chunk.toString("ascii");
      if (reply.length > 10) throw canaryRefused();
    }
    const match = /^([1-9][0-9]{0,8})\n$/.exec(reply);
    if (!child.pid || !match) throw canaryRefused();
    snapshot = await open(`/proc/${child.pid}/fd/${match[1]}`, constants.O_RDONLY);
    child.stdin.end();
    if (!await exited) throw canaryRefused();
    return snapshot;
  } catch {
    await snapshot?.close();
    throw canaryRefused();
  } finally {
    child.stdin.destroy();
    await exited;
  }
}

async function verifyRelease(checkout, release, goModelSha) {
  if (!gitSha(release?.revision) || !gitSha(release.tree) || !/^[1-9][0-9]*$/.test(release.pushCi) ||
      typeof release.pushCi !== "string" || !reference(release.acceptedWiring) ||
      release.goModel?.sha256 !== goModelSha) throw canaryRefused();
  const git = async (...args) => (await exec("/usr/bin/git", ["--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", ...args], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 })).stdout.trimEnd();
  const head = await git("rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}");
  if (head !== [checkout, release.revision, release.tree].join("\n") ||
      await git("status", "--porcelain=v1", "--untracked-files=all")) throw canaryRefused();
  const files = [];
  let snapshot;
  try {
    try {
      for (const pin of [release.t3, release.codex, release.goModel]) files.push(await openReleaseFile(pin));
      const [t3, codex, goModel] = files;
      await verifyBinaryHash(t3, release.t3.sha256);
      await verifyBinaryHash(codex, release.codex.sha256);
      const bytes = await verifyBinaryHash(goModel, goModelSha);
      snapshot = await sealReleaseFile([goModel, t3, codex], bytes, true);
      // The copied bytes have their own digest and stay sealed through exec.
      await verifyBinaryHash(snapshot, goModelSha);
    } finally {
      await Promise.all(files.map(file => file.close()));
    }
    return snapshot;
  } catch (error) {
    await snapshot?.close();
    throw error;
  }
}

async function verifyNativeArchive(pin) {
  const input = await openReleaseFile(pin);
  let archive;
  try {
    const bytes = (await input.stat()).size;
    if (bytes <= 0 || bytes > 1024 ** 3) throw canaryRefused();
    archive = await sealReleaseFile([input], bytes);
    await verifyBinaryHash(archive, pin.sha256);
    return archive;
  } catch (error) {
    await archive?.close();
    throw error;
  } finally {
    await input.close();
  }
}

async function verifyIsolatedSettings(scope, runPath, codexPath) {
  const base = await checkedDirectory(scope.environment);
  try {
    const project = await checkedDirectory(scope.projectPath);
    await project.close();
    const settings = join(anchor(base), "userdata", "settings.json");
    if (await realpath(settings) !== join(scope.environment, "userdata", "settings.json")) throw canaryRefused();
    const file = await open(settings, readFlags);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
          (info.mode & 0o077) !== 0 || info.size > 128 * 1024) throw canaryRefused();
      const bytes = await file.readFile();
      if (createHash("sha256").update(bytes).digest("hex") !== scope.settingsSha256) throw canaryRefused();
      const instance = JSON.parse(bytes).providerInstances?.[scope.providerInstance];
      const config = instance?.config;
      if (instance?.driver !== "codex" || instance.enabled !== true || config?.setupMode !== "existing" ||
          config.binaryPath !== codexPath || config.homePath !== join(runPath, "codex-home") ||
          (config.shadowHomePath ?? "") !== "") throw canaryRefused();
    } finally {
      await file.close();
    }
  } finally {
    await base.close();
  }
}

async function verifySharedRollback(root, scope) {
  const home = join(root, "direct-home");
  const directory = await checkedDirectory(home);
  try {
    const candidates = [
      [join(anchor(directory), "config.toml"), scope.nativeBinding.directProfileSha256],
      [join(scope.environment, "settings.direct.json"), scope.nativeBinding.directSettingsSha256],
    ];
    for (const [path, expected] of candidates) {
      const file = await open(path, readFlags);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
            (info.mode & 0o777) !== 0o600 || info.size > 128 * 1024) throw canaryRefused();
        await verifyBinaryHash(file, expected);
      } finally { await file.close(); }
    }
  } finally { await directory.close(); }
}

function checkScope(scope, { root, launchEpoch, operator, host, destination }) {
  if (scope?.host !== host || scope.operator !== operator || scope.uid !== process.getuid() ||
      scope.project !== "t3shepherd" || scope.role !== "vp-canary" || scope.providerInstance !== "codex" ||
      scope.environment !== join(root, `isolate-${launchEpoch}`) || scope.projectPath !== join(scope.environment, "project") ||
      !isCodexIdentity(scope.thread) || !isCodexIdentity(scope.appServer) || !reference(scope.profile) ||
      !absolute(scope.protectedReference) || scope.stopRestore !== operator || !hexSha(scope.settingsSha256) ||
      scope.model !== canary.selectedModel || scope.userPath !== canary.userPath || scope.prompt !== canary.prompt ||
      scope.method !== "POST" || !isDeepStrictEqual(scope.destination, destination)) throw canaryRefused();
}

function utc(value) {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(at) || new Date(at).toISOString() !== value) throw canaryRefused();
  return at;
}

async function spend(directory, filename, record) {
  const file = await open(join(anchor(directory), filename), "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(record) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  await directory.sync();
}

async function requireUnspent(directory, filename) {
  await lstat(join(anchor(directory), filename)).then(() => { throw canaryRefused(); }, error => {
    if (error.code !== "ENOENT") throw error;
  });
}

// The VP's fixed private record directory is the procedural trust root. Only
// the approved plan is compared to launch facts, and the CLI cannot issue grants.
export async function withCodexCanaryLaunch({
  root, approvalId, runPath, checkout, operator, host, destination, goModelSha, now = Date.now, shared = false,
}, exercise) {
  if (!isCodexIdentity(approvalId) || !absolute(runPath)) throw canaryRefused();
  const custody = await checkedDirectory(root);
  let directory, binary, nativeArchive;
  try {
    const approval = await readAcknowledgement(join(anchor(custody), `approval-${approvalId}.json`));
    if (approval?.version !== 1 || approval.id !== approvalId || approval.decision !== "approved" ||
        approval.purpose !== (shared ? codexSharedPurpose : "codex-relay-canary") || !reference(approval.ownerDecision)) throw canaryRefused();
    const { launchEpoch, run, custodyIdentity, scope, release, window } = approval.target ?? {};
    if (!isCodexIdentity(launchEpoch) || runPath !== join(root, `run-${launchEpoch}`) || run?.path !== runPath ||
        !reference(run.identity) || custodyIdentity !== identity(await custody.stat({ bigint: true })) ||
        !isDeepStrictEqual(approval.target.policy, shared ? { ...policy, directRollbackProof: true } : policy)) throw canaryRefused();
    checkScope(scope, { root, launchEpoch, operator, host, destination });
    if (shared) {
      const binding = scope.nativeBinding;
      if (!binding || binding.t3 !== release?.t3?.path || binding.codex !== release?.codex?.path ||
          !hexSha(binding.directSettingsSha256) || !hexSha(binding.directProfileSha256) ||
          !Array.isArray(binding.mcpArgs) || binding.mcpArgs.length !== 2 ||
          !["sheep-recall", "t3shepard-team"].every(name => binding.mcpArgs.some(arg =>
            typeof arg === "string" && arg.length <= 2048 && arg.startsWith("mcp_servers." + name + "="))) ||
          Object.keys(binding).length !== 5 || !Number.isInteger(scope.directProbePort) ||
          scope.directProbePort < 1024 || scope.directProbePort > 65535) throw canaryRefused();
    }
    const notBefore = utc(window?.notBefore), deadline = utc(window?.deadline);
    let expired = false;
    function timeWithinWindow() {
      const at = now();
      if (!Number.isSafeInteger(at) || at < notBefore || at >= deadline) expired = true;
      return expired ? null : at;
    }
    if (timeWithinWindow() === null) throw canaryRefused();
    const epochMark = `spent-epoch-${launchEpoch}`;
    const approvalMark = `spent-approval-${approvalId}`;
    await requireUnspent(custody, epochMark);
    await requireUnspent(custody, approvalMark);
    directory = await checkedDirectory(runPath, run.identity);
    const state = anchor(directory);
    const plan = await readAcknowledgement(join(state, launchPlan));
    if (!isDeepStrictEqual(await readdir(state), [launchPlan]) || !isDeepStrictEqual(approval.target, plan)) {
      throw canaryRefused();
    }
    binary = await verifyRelease(checkout, release, goModelSha);
    if (shared) nativeArchive = await verifyNativeArchive(release.nativeArchive);
    const checkBinding = async () => {
      await assertDirectoryAt(root, custody);
      await assertDirectoryAt(runPath, directory);
      await verifyIsolatedSettings(scope, runPath, release.codex.path);
    };
    await checkBinding();
    if (shared) await verifySharedRollback(root, scope);
    const claimedAt = timeWithinWindow();
    if (claimedAt === null || deadline - claimedAt > 86_400_000) throw canaryRefused();
    const record = { approvalId, launchEpoch, claimedAt };
    await spend(directory, ".claimed", record);
    await spend(custody, epochMark, record);
    await spend(custody, approvalMark, record);
    await checkBinding();
    if (timeWithinWindow() === null) throw canaryRefused();
    return await exercise(Object.freeze({
      state, launchEpoch, deadline, claimedAt, scope, goModelFd: binary.fd,
      timeWithinWindow, checkBinding,
      ...(shared && { nativeRelease: Object.freeze({ fd: nativeArchive.fd,
        t3Sha256: release.t3.sha256, codexSha256: release.codex.sha256 }) }),
    }));
  } finally {
    await Promise.all([binary?.close(), nativeArchive?.close(), directory?.close(), custody.close()]);
  }
}

export async function confirmedCanaryApply({ launch, relayDir, relay, slotScope, applied }) {
  const directory = await openAcknowledgementDirectory(relayDir);
  try {
    const expected = {
      destination: launch.scope.destination, relay, state: launch.launchEpoch,
      directory: identity(await directory.stat({ bigint: true })),
    };
    const { epoch, ...binding } = slotScope;
    const saved = await readAcknowledgement(join(anchor(directory), relayAcknowledgementFilename));
    const status = await readAcknowledgement(join(anchor(directory), statusFilename));
    const appliedAt = Date.parse(applied?.lastSyncedAt);
    const now = launch.timeWithinWindow();
    if (now === null || !isCodexIdentity(epoch) || epoch === launch.launchEpoch ||
        !isDeepStrictEqual(binding, expected) || !["ok", "expiring_soon"].includes(applied?.status) ||
        applied.error !== null || !Number.isSafeInteger(appliedAt) || appliedAt < launch.claimedAt ||
        appliedAt > now || !isDeepStrictEqual(status, applied) ||
        saved?.version !== 1 || saved.epoch !== epoch || saved.status !== "saved" || !hexSha(saved.digest) ||
        saved.digest.slice(0, 12) !== status.tokenSha256Prefix || !isDeepStrictEqual(saved.binding, expected)) {
      throw canaryRefused();
    }
    return { epoch, appliedAt: applied.lastSyncedAt };
  } finally {
    await directory.close();
  }
}
