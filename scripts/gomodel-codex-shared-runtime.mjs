import { once } from "node:events";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { openLoopback, startQualification, stopQualification } from "./gomodel-qualification-runtime.mjs";

const refuse = () => new Error("codex_shared_stage_refused");
const contains = (root, path) => root === path || path.startsWith(root.endsWith("/") ? root : root + "/");
const overlaps = (left, right) => contains(left, right) || contains(right, left);

export async function runNativeSharedStage({ launch, startRelay, runPath, checkout, signal }) {
  const { protectedReference, ...scope } = launch.scope;
  const { t3, codex } = scope.nativeBinding;
  const directHome = join(dirname(runPath), "direct-home");
  const privateSource = await realpath(protectedReference);
  const t3Bundle = dirname(t3);
  if ([checkout, dirname(runPath), "/usr", "/proc", "/dev"].some(path => overlaps(path, t3Bundle))) throw refuse();
  const readonly = ["/usr", checkout];
  const nativeTargets = [t3Bundle, codex];
  const profile = join(runPath, "codex-home");
  const writable = [profile, scope.environment, directHome];
  const outerRoot = dirname(runPath);
  if ([...readonly, ...nativeTargets].some(path => overlaps(path, outerRoot)) ||
      [...readonly, ...nativeTargets, ...writable].some(path => overlaps(path, "/tmp")) ||
      [...readonly, ...writable, t3Bundle].some(path => overlaps(path, codex)) ||
      nativeTargets.some(path => overlaps(path, privateSource)) ||
      writable.some(path => path !== profile && overlaps(path, runPath))) throw refuse();
  for (const path of [...readonly, ...writable]) {
    if ((path !== profile && await realpath(path) !== path) || overlaps(path, privateSource)) throw refuse();
  }
  await launch.checkBinding();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(Math.max(0, launch.deadline - Date.now()))]);
  const started = Promise.withResolvers();
  const incomplete = { event: "codex-shared-stage", result: "incomplete" };
  let child, exited, relay;
  try {
    await mkdir(profile, { mode: 0o700 });
    child = startQualification(["--fork", "--mount", "--mount-proc", "/bin/sh", "-ec", `
      archive_tool=$1
      shift
      /usr/bin/mount -t tmpfs -o size=1g,nosuid,nodev tmpfs /tmp
      /usr/bin/python3 -I -S "$archive_tool" unpack
      exec 4<&-
      /usr/bin/mount -o remount,ro,nosuid,nodev /tmp
      /usr/bin/python3 -I -S "$archive_tool" "$1" "$2" "$3"
      shift 3
      /usr/bin/ip link set lo up
      exec "$@"
    `, "codex-shared", join(checkout, "scripts/gomodel-codex-native-archive.py"),
      basename(t3), launch.nativeRelease.t3Sha256, launch.nativeRelease.codexSha256,
      "/usr/bin/bwrap", "--die-with-parent",
      "--ro-bind", "/tmp/codex-native-release/t3", t3Bundle,
      "--ro-bind", "/tmp/codex-native-release/codex", codex,
      ...readonly.flatMap(path => ["--ro-bind", path, path]),
      "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev",
      ...writable.flatMap(path => ["--bind", path, path]),
      "--remount-ro", "/", "--chdir", scope.projectPath, process.execPath, join(checkout, "scripts/gomodel-codex-shared-worker.mjs"),
    ], { env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "ignore", "ipc", launch.nativeRelease.fd] });
    exited = once(child, "close");
    void exited.catch(() => {});
    const [hello] = await Promise.race([once(child, "message", { signal: lifetime }), exited.then(() => [])]);
    if (hello?.type !== "codex-shared-ready") throw refuse();
    relay = startRelay({ requireNativeScope: true, preparedProfile: true, signal: lifetime, onReady: started.resolve });
    const ready = await Promise.race([relay, started.promise]);
    if (ready.result !== "ready") return incomplete;
    if (await realpath(profile) !== profile) throw refuse();
    const ingress = (await readFile(join(runPath, "ingress.key"), "utf8")).trim();
    if (!ingress) throw refuse();
    let forwarded = false;
    const peer = createQualificationPeer(child, async op => {
      if (op !== "relay-result") throw refuse();
      const { result, slotClosed, ingressRevoked } = await relay;
      return { result, slotClosed, ingressRevoked };
    }, async (op, input, requestSignal) => {
      if (op !== "shared-responses" || forwarded || !input?.body ||
          Buffer.byteLength(JSON.stringify(input.body)) > 128 * 1024) throw refuse();
      forwarded = true;
      const { authorization, userPath, labels } = input;
      const response = await openLoopback("http://127.0.0.1:" + ready.port + "/v1/responses", {
        method: "POST", body: input.body,
        headers: { authorization, "content-type": "application/json",
          "x-gomodel-user-path": userPath, "x-gomodel-labels": labels },
        signal: AbortSignal.any([lifetime, requestSignal]), idleMs: 25_000,
      });
      if (response.statusCode !== 200 || response.headers["content-type"] !== "text/event-stream") {
        response.destroy();
        throw refuse();
      }
      return { type: "text/event-stream", body: response };
    });
    const result = await peer.call("exercise", { scope, launchEpoch: launch.launchEpoch, runPath,
      directHome, ingress, profilePort: ready.port }, 300_000, lifetime);
    lifetime.throwIfAborted();
    const [code, exitSignal] = await Promise.race([exited,
      once(lifetime, "abort").then(() => { throw refuse(); }),
    ]);
    const receipt = await relay;
    if (code !== 0 || exitSignal || result?.qualified !== true ||
        !/^[a-f0-9]{64}$/.test(result.nativeRunSha256 ?? "") || !forwarded || receipt.result !== "pass") return incomplete;
    return { ...receipt, event: "codex-shared-stage", nativeAttribution: scope.userPath,
      nativeRunSha256: result.nativeRunSha256,
      bypass: true, restored: true, addedRoutedTraffic: 0, nativeCleanup: true };
  } catch {
    return incomplete;
  } finally {
    controller.abort();
    try { if (child?.pid && await stopQualification(child)) throw refuse(); }
    finally { await relay; }
  }
}
