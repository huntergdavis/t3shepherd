import { once } from "node:events";
import { lstat, mkdir, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { openAcknowledgementDirectory, readAcknowledgement, readPrivateJson } from "../lib/gomodel-codex-operator.mjs";
import { createCodexNativeEgress, chatgptCodexOrigin, codexResponsesPath } from "../lib/gomodel-egress-relay.mjs";
import { directoryAnchor, fileIdentity, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { readIsolatedCodexPlan, requireIsolatedLane } from "./gomodel-codex-isolated-operator.mjs";
import { codexAuthHost, startCodexAuthConnect, startCodexAuthRelay } from "./gomodel-codex-native-auth.mjs";
import { codexNativeModel, nativeCodexPurpose, prepareNativeCodexRelay } from "./gomodel-codex-native-relay.mjs";
import { codexUploadChunkBytes } from "./gomodel-codex-native-upload.mjs";
import { checkStoppedBase, isCodexTurnText, runPrivateCodexOperator } from "./gomodel-codex-private-operator.mjs";
import { submitDurableIntake } from "./gomodel-pi-durable-intake.mjs";
import { piReleaseDigest as releaseDirectoryDigest } from "./gomodel-pi-stage-mounts.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { startQualification, stopQualification } from "./gomodel-qualification-runtime.mjs";

const script = fileURLToPath(import.meta.url);
const release = dirname(dirname(script));
const marker = "codex-native-auth";
const refuse = () => new Error("Codex native enrollment refused");
const requireScope = condition => { if (!condition) throw refuse(); };
const isHttpStatus = status => Number.isInteger(status) && status >= 100 && status <= 599;

async function getPlan(base, pin, host = true) {
  const plan = await readIsolatedCodexPlan(base, pin, nativeCodexPurpose, host);
  requireScope(plan.credentialRoute === "native-login-pass-through" &&
    !Object.hasOwn(plan, "custody") && !Object.hasOwn(plan, "prompt"));
  return plan;
}

async function checkNativeHome(plan) {
  const home = join(plan.lane.base, "codex-home");
  requireScope(home === await realpath(home));
  const dir = await openAcknowledgementDirectory(home);
  try {
    requireScope(fileIdentity(await dir.stat({ bigint: true })) === plan.codexHomeIdentity);
    const info = await lstat(join(directoryAnchor(dir), "auth.json"), { bigint: true });
    // Codex may atomically replace this file while refreshing its login.
    requireScope(info.isFile() && info.uid === BigInt(process.getuid()) &&
      info.nlink === 1n && (info.mode & 0o777n) === 0o600n && info.size > 0n);
  } finally { await dir.close(); }
}

async function workerMounts(plan) {
  const { lane, artifacts, pins } = plan;
  for (const key of ["t3", "codex"]) {
    requireScope(await stageFileDigest(artifacts[key], { executable: true }) === pins[key]);
  }
  const companions = join(dirname(artifacts.t3), "node_modules");
  const exists = await lstat(companions).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (exists) requireScope(exists.isDirectory() && companions === await realpath(companions) &&
    await releaseDirectoryDigest(companions) === pins.t3Companions);
  else requireScope(pins.t3Companions === undefined);
  const readonly = ["/usr", "/etc/passwd", "/etc/group", join(release, "scripts"), join(release, "lib"),
    join(lane.base, "plan.json"), join(lane.base, "roles.sqlite"), join(lane.base, "codex-direct")];
  for (const file of [process.execPath, artifacts.t3, artifacts.codex, ...(exists ? [companions] : [])]) {
    if (!file.startsWith("/usr/")) readonly.push(file);
  }
  return ["--unshare-user", "--disable-userns", "--unshare-pid", "--die-with-parent", "--cap-drop", "ALL",
    "--proc", "/proc", "--dev", "/dev", "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/lib32", "/lib32",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl", "--bind", lane.base, lane.base,
    ...readonly.flatMap(path => ["--ro-bind", path, path]), "--remount-ro", "/", "--chdir", "/"];
}

async function start(base, pin, signal) {
  const plan = await getPlan(base, pin);
  const activation = stageWindow(plan.window, Date.now, signal);
  const approval = { decision: "approved", purpose: nativeCodexPurpose, planSha256: pin };
  requireScope(isDeepStrictEqual(await readAcknowledgement(join(base, "approval.json")), approval));
  await checkNativeHome(plan);
  await checkStoppedBase(base);
  requireIsolatedLane(plan.lane);
  const mounts = await workerMounts(plan);
  activation.check();
  const authDirectory = join(base, marker);
  await mkdir(authDirectory, { mode: 0o700 });
  const closeAuth = await startCodexAuthRelay(authDirectory);
  const stop = new AbortController();
  let child, peer, current, fencing, upstreamStatus, lastTurn = 0, state = "applied";
  function fence() {
    return fencing ??= (async () => {
      state = "revoking";
      stop.abort();
      await Promise.all([closeAuth(), current?.close()]);
      state = "revoked";
      return true;
    })();
  }
  const cancel = () => {
    state = state === "applied" ? "stopping" : state;
    void peer?.call("cancel", { pin }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const appliedAt = new Date(activation.check()).toISOString();
    const hostNetwork = await readlink("/proc/self/ns/net");
    const open = createCodexNativeEgress(codexNativeModel);
    child = startQualification(["--fork", "--mount-proc", "/bin/sh", "-ec",
      '/usr/bin/ip link set lo up && exec "$@"', "codex-native-login", "/usr/bin/bwrap", ...mounts,
      process.execPath, script, "worker", base, pin, hostNetwork], {
      env: { PATH: "/usr/bin:/bin", HOME: base, LANG: "C.UTF-8" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const exited = once(child, "exit");
    void exited.catch(() => {});
    peer = createQualificationPeer(child, async (operation, input) => {
      requireScope(input?.pin === pin);
      if (operation === "status") return { state, planSha256: pin, ...(state === "applied" && { appliedAt }) };
      if (operation === "responses-status") return input.turn === lastTurn ? { httpStatus: upstreamStatus } : {};
      if (operation === "fence") return fence();
      requireScope(operation === "host-stopped" && state === "revoked");
      await checkStoppedBase(base);
      await checkNativeHome(plan);
      return true;
    }, async (operation, input, ioSignal) => {
      const { turn, contentLength, ...request } = input ?? {};
      requireScope(operation === "responses" && state === "applied" && !signal.aborted &&
        (!current || current.finished) && Number.isSafeInteger(turn) && turn === lastTurn + 1 &&
        Number.isSafeInteger(contentLength) && contentLength > 0);
      lastTurn = turn;
      upstreamStatus = undefined;
      const active = AbortSignal.any([stop.signal, ioSignal, AbortSignal.timeout(30_000)]);
      active.throwIfAborted();
      async function* upload() {
        for (let offset = 0; offset < contentLength;) {
          const result = await peer.call("responses-upload", { pin, turn, offset }, 5000, active);
          requireScope(typeof result?.chunk === "string" && result.chunk.length <= Math.ceil(codexUploadChunkBytes / 3) * 4);
          const bytes = Buffer.from(result.chunk, "base64");
          requireScope(bytes.length > 0 && bytes.length <= Math.min(codexUploadChunkBytes, contentLength - offset));
          offset += bytes.length;
          yield bytes;
        }
      }
      const body = { model: codexNativeModel, stream: true, store: false };
      let opening = open("POST", codexResponsesPath, { ...request, body, upload: upload(), contentLength }, active, (event, status) => {
        if (event === "http_status" && isHttpStatus(status)) upstreamStatus = status;
      }), closing;
      const slot = {
        finished: false,
        close: () => closing ??= (async () => {
          try {
            // The TLS opener settles failures and status-only 401s after the
            // request closes. A successful stream transfers that close proof.
            const upstream = await opening.catch(() => undefined);
            if (upstream && upstream.status !== 401) {
              requireScope(typeof upstream.closed?.then === "function");
              upstream.cancel();
              await upstream.closed;
            }
            slot.finished = true;
          } finally {
            opening = undefined;
            active.removeEventListener("abort", abort);
          }
        })(),
      };
      current = slot;
      const abort = () => { void slot.close().catch(() => {}); };
      active.addEventListener("abort", abort, { once: true });
      try {
        const upstream = await opening;
        active.throwIfAborted();
        if (upstream.status === 401) {
          await slot.close();
          return { status: 401 };
        }
        async function* body() {
          try { yield* upstream.body; }
          finally { await slot.close(); }
        }
        return { type: upstream.type, body: body() };
      } catch (error) {
        await slot.close();
        throw error;
      }
    });
    if (signal.aborted) cancel();
    const [code, killed] = await exited;
    const receipt = await readAcknowledgement(join(base, "codex-operator/restored.json"));
    requireScope(code === 0 && killed === null && !await stopQualification(child) && state === "revoked" &&
      receipt?.planSha256 === pin && receipt.baselineSha256 === plan.baselineSha256);
    return { result: "restored", planSha256: pin };
  } finally {
    signal.removeEventListener("abort", cancel);
    try { if (child?.pid) await stopQualification(child); }
    finally { await fence(); }
  }
}

async function worker(base, pin, hostNetwork) {
  requireScope(process.connected && /^net:\[\d+\]$/u.test(hostNetwork ?? "") &&
    await readlink("/proc/self/ns/net") !== hostNetwork);
  const interfaces = (await readFile("/proc/net/dev", "utf8")).trimEnd().split("\n").slice(2)
    .map(line => line.split(":")[0].trim());
  requireScope(isDeepStrictEqual(interfaces, ["lo"]));
  const plan = await getPlan(base, pin, false);
  await checkNativeHome(plan);
  const stop = new AbortController();
  process.once("disconnect", () => stop.abort());
  let activeUpload;
  const peer = createQualificationPeer(process, async (operation, input) => {
    requireScope(input?.pin === pin);
    if (operation === "responses-upload") {
      const current = activeUpload;
      requireScope(current && current.turn === input.turn && !current.signal.aborted &&
        !current.pulling && input.offset === current.offset && current.offset < current.upload.size);
      current.pulling = true;
      try {
        const chunk = await current.upload.read(current.offset);
        requireScope(chunk.length > 0 && activeUpload === current && !current.signal.aborted);
        current.offset += chunk.length;
        if (current.offset === current.upload.size) activeUpload = undefined;
        return { chunk: chunk.toString("base64") };
      } finally { current.pulling = false; }
    }
    requireScope(operation === "cancel");
    stop.abort();
    return true;
  });
  const proxy = await startCodexAuthConnect(join(base, marker));
  const readStatus = signal => peer.call("status", { pin }, 5000, signal);
  let relay;
  try {
    relay = await prepareNativeCodexRelay(plan, pin, { readStatus, stopProxy: proxy.stop, signal: stop.signal,
      openUpstream({ upload, ...request }, signal) {
        activeUpload = { upload, signal, turn: request.turn, offset: 0, pulling: false };
        return peer.stream("responses", { ...request, contentLength: upload.size }, signal, { reportUnauthorized: true });
      },
      async revoke() {
        await peer.call("fence", { pin }).catch(() => {});
        const status = await readStatus();
        return isDeepStrictEqual(status, { planSha256: pin, state: "revoked" });
      },
    });
    await runPrivateCodexOperator(plan, { planSha256: pin, acquireRelay: relay.acquireRelay,
      closeUnacquiredRelay: relay.close, signal: stop.signal,
      checkIsolatedLane: () => requireIsolatedLane(plan.lane),
      nativeLogin: {
        proxyUrl: proxy.url,
        async verifyHostStopped() { requireScope(await peer.call("host-stopped", { pin }) === true); },
        async readFailure() {
          const failure = relay.readFailure();
          if (failure?.stage !== "upstream-response" || failure.httpStatus !== undefined) return failure;
          const observed = await peer.call("responses-status", { pin, turn: failure.turn }, 1000).catch(() => undefined);
          if (!isHttpStatus(observed?.httpStatus)) return failure;
          return { ...failure, httpStatus: observed.httpStatus,
            ...(observed.httpStatus !== 200 && { failureClass: "http-status" }) };
        },
      },
    });
  } finally { await (relay ? relay.close() : proxy.stop()); }
}

async function turn(base, pin, ordinal, input) {
  await getPlan(base, pin);
  const work = join(base, "codex-operator");
  const number = Number(ordinal);
  const ready = await readAcknowledgement(join(work, "ordinary-ready.json"));
  const text = (await readPrivateJson(input, Infinity))?.text;
  requireScope(Number.isSafeInteger(number) && number > 0 && String(number) === ordinal &&
    ready?.planSha256 === pin && ready.turn === number && isCodexTurnText(text));
  await submitDurableIntake(work, { planSha256: pin, turn: number, text });
  return { result: "queued", turn: number, receipt: join(work, number === 1 ? "accounting.json" : "accounting-" + number + ".json") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, base, pin, ...extra] = process.argv.slice(2);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    if (mode === "worker" && extra.length === 1) await worker(base, pin, extra[0]);
    else {
      let receipt;
      if (mode === "start" && !extra.length) receipt = await start(base, pin, stop.signal);
      else if (mode === "turn" && extra.length === 2) receipt = await turn(base, pin, ...extra);
      else if (mode === "target" && !extra.length) {
        const plan = await getPlan(base, pin);
        receipt = { purpose: nativeCodexPurpose, planSha256: pin, lane: plan.lane,
          relayOrigin: plan.relayOrigin, activation: plan.window,
          upstream: chatgptCodexOrigin + codexResponsesPath, authAuthority: codexAuthHost + ":443" };
      } else throw refuse();
      process.stdout.write(JSON.stringify(receipt) + "\n");
    }
  } catch {
    process.stderr.write("Codex native enrollment failed. Retain the private receipts.\n");
    process.exitCode = 1;
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
    if (mode === "worker" && process.connected) process.disconnect();
  }
}
