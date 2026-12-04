import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeStageLayout, createClaudeMessagesGate, readClaudeStageExecutable } from "../lib/gomodel-claude-stage.mjs";
import { descendantProcesses, fileIdentity, processIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { startQualification, stopQualification } from "./gomodel-qualification-runtime.mjs";

const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const worker = join(checkout, "scripts/gomodel-claude-stage-worker.mjs");
const refuse = () => new Error("claude_runtime_refused");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

export async function readClaudeCredential(runPath, handle) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(handle)) throw refuse();
  const file = await privateFile(join(runPath, `credential-${handle}`), constants.O_RDONLY);
  try { return (await file.readFile("utf8")).trim(); }
  finally { await file.close(); }
}

async function privateFile(path, flags) {
  if (path !== await realpath(path)) throw refuse();
  const handle = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() ||
        (info.mode & 0o777) !== 0o600 || info.size > 256 * 1024 ||
        fileIdentity(await lstat(path)) !== fileIdentity(info)) throw refuse();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// The pinned site module supplies site-specific native launch and accounting
// handles. This supervisor owns IPC, egress admission, process identity and
// the disposable settings handle.
export function createClaudeRuntime(bytes, openUpstream) {
  let child, launcher, peer, proof, gate, plan, config, settings, direct, runSignal, admitTurn;
  let stopped, stopResult, restorationPid, activeStage, readDirect;
  let settled = false, baseline, launched = false;
  const streams = [];
  const call = (op, input, signal) => peer.call(op, input, 3_600_000, signal);

  async function processMap(locals) {
    const rows = await descendantProcesses(launcher, proof, locals);
    return Object.fromEntries(Object.entries(rows).map(([role, row]) => [role, row.pid]));
  }

  async function prepare(approved, signal) {
    const file = await privateFile(approved.configuration, constants.O_RDONLY);
    try {
      const data = await file.readFile();
      if (sha(data) !== approved.configurationSha256) throw refuse();
      config = JSON.parse(data);
    } finally { await file.close(); }
    const layout = claudeStageLayout(dirname(dirname(approved.configuration)), approved.epoch);
    const { run, base, project, tmp, registry } = layout;
    if (approved.configuration !== layout.configuration || approved.baseline !== layout.baseline ||
        approved.lane.cwd !== project || !["run", "base", "project", "tmp", "registry", "settings"]
          .every(key => config[key] === layout[key])) throw refuse();
    for (const path of [run, base, project, tmp, dirname(layout.settings)]) {
      if (path !== await realpath(path)) throw refuse();
      const info = await lstat(path);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw refuse();
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const exists = await lstat(registry + suffix).then(() => true, error => {
        if (error.code !== "ENOENT") throw error;
        return false;
      });
      if (exists) throw refuse();
    }
    const registryHandle = await privateFile(registry, constants.O_RDONLY);
    try {
      if (fileIdentity(await registryHandle.stat()) !== config.registryIdentity ||
          sha(await registryHandle.readFile()) !== config.registrySha256) throw refuse();
    } finally { await registryHandle.close(); }
    settings = await privateFile(layout.settings, constants.O_RDWR);
    if (fileIdentity(await settings.stat()) !== config.settingsIdentity) throw refuse();
    direct = await privateFile(approved.baseline, constants.O_RDONLY);
    baseline = await direct.readFile();
    if (sha(baseline) !== approved.baselineSha256 || !baseline.equals(await settings.readFile())) throw refuse();
    signal.throwIfAborted();
    const paths = [...new Set([approved.artifacts.t3, approved.artifacts.gateway, approved.artifacts.claude]
      .filter(path => !path.startsWith("/usr/")))];
    child = startQualification(["--fork", "--mount-proc", "/bin/sh", "-c",
      '/usr/bin/ip link set lo up && exec "$@"', "claude-stage", "/usr/bin/bwrap", "--die-with-parent",
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--proc", "/proc", "--dev", "/dev", "--ro-bind", checkout, checkout,
      ...paths.flatMap(path => ["--ro-bind", path, path]), "--bind", base, base, "--bind", tmp, tmp,
      "--ro-bind", registry, registry, "--ro-bind", layout.baseline, layout.baseline,
      "--chdir", project, "/usr/bin/node", worker,
    ], {
      cwd: project, env: { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: tmp, LANG: "C.UTF-8" },
      stdio: ["ignore", "ignore", "ignore", "ipc", settings.fd, direct.fd],
    });
    launched = true;
    child.on("error", () => {});
    const ready = once(child, "message", { signal });
    const exited = once(child, "close").then(() => { throw refuse(); });
    void exited.catch(() => {});
    const identity = await processIdentity(child.pid);
    const [message] = await Promise.race([ready, exited]);
    if (message.type !== "claude-worker-ready") throw refuse();
    launcher = identity;
    proof = message.proof;
    await processMap({});
    peer = createQualificationPeer(child, async (op, input) => {
      if (op === "direct-process" && restorationPid === undefined && stopResult?.nativeStopped) {
        const mapped = await processMap(input);
        if (Object.keys(mapped).length !== 2 || !mapped.t3 || !mapped.claude) throw refuse();
        if (await readClaudeStageExecutable(mapped.t3) !== plan.pins.t3) throw refuse();
        restorationPid = mapped.claude;
        await readDirect(mapped.claude);
        return true;
      }
      throw refuse();
    }, (op, input, signal) => gate.forward(op, input, signal), 20_000);
  }

  return {
    async stage(approved, { admit, signal }) {
      plan = approved;
      runSignal = signal;
      admitTurn = admit;
      await prepare(approved, signal);
      const upstream = await openUpstream(approved);
      const open = async (...args) => {
        const stream = await upstream(...args);
        const observed = { requestId: stream.requestId, complete: false };
        streams.push(observed);
        return { ...stream, body: (async function* () {
          yield* stream.body;
          observed.complete = true;
        })() };
      };
      gate = createClaudeMessagesGate({ plan, admit: admitTurn, open, signal: runSignal,
        observeAttempt: async ({ body, signal }) => {
          const observed = await call("attempt", { body }, signal);
          if (!observed?.runId || !observed?.attemptId) throw refuse();
          const pids = await processMap(observed.pids);
          if (Object.keys(pids).length !== 3 || !pids.t3 || !pids.claude || !pids.gateway) throw refuse();
          activeStage = pids;
          return { runId: observed.runId, attemptId: observed.attemptId,
            tokenReservation: observed.tokenReservation, pids, lane: plan.lane,
            epoch: plan.epoch, configurationSha256: plan.configurationSha256 };
        },
      });
      const result = await call("stage", { plan, config, binding: bytes.toString("base64") }, signal);
      if (result?.upstreamAttempts !== gate.attempts() || streams.length !== gate.attempts() ||
          !streams.every(({ requestId, complete }, index) =>
            complete && requestId && result.turns?.[index]?.wire?.requestId === requestId)) throw refuse();
      return result;
    },
    async stop({ signal }) {
      gate?.stop();
      stopped = true;
      if (!peer) throw refuse();
      const stopStage = await call("stop", null, signal);
      if (!stopStage?.nativeStopped || !stopStage.listenerClosed || stopStage.connections !== 0 ||
          !stopStage.accessRevoked || !stopStage.processGroupExited) throw refuse();
      for (const pid of Object.values(activeStage ?? {})) {
        if (await processIdentity(pid).catch(() => null)) throw refuse();
      }
      stopResult = { ...stopStage, processGroupExited: true };
      return stopResult;
    },
    async restore(_plan, { signal, readClaude }) {
      let exited = false;
      try {
        if (!stopped || !peer) throw refuse();
        readDirect = readClaude;
        const before = gate?.attempts();
        const result = await call("restore", null, signal);
        if (!stopResult || !restorationPid || !result?.directProcessExited ||
            await processIdentity(restorationPid).catch(() => null) || before !== gate?.attempts()) throw refuse();
        const path = config.settings;
        if (path !== await realpath(path) ||
            fileIdentity(await lstat(path)) !== fileIdentity(await settings.stat())) throw refuse();
        const data = Buffer.alloc((await settings.stat()).size);
        await settings.read(data, 0, data.length, 0);
        if (sha(data) !== plan.baselineSha256) throw refuse();
        settled = true;
        return { ...result, baselineSha256: sha(data), otherProvidersUnchanged: true };
      } finally {
        try {
          if (child) {
            const forced = await stopQualification(child);
            exited = true;
            if ((forced || child.exitCode !== 0) && settled) throw refuse();
          }
        } finally {
          try {
            // A failed/forced worker still leaves the disposable settings
            // under our anchored handle. Restore only once the group is gone.
            if (!settled && launched && exited && baseline &&
                config.settings === await realpath(config.settings) && fileIdentity(await lstat(config.settings)) === fileIdentity(await settings.stat())) {
              await settings.write(baseline, 0, baseline.length, 0);
              await settings.truncate(baseline.length);
              await settings.sync();
            }
          } finally {
            await Promise.all([settings?.close(), direct?.close()]);
          }
        }
      }
    },
  };
}
