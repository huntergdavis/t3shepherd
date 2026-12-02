import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFixtureRotator, inspectCodexAuth, statusFilename } from "../lib/gomodel-codex-sync.mjs";

const epoch = Date.parse("2050-01-01T00:00:00Z");
const day = 24 * 60 * 60 * 1000;
const encode = data => Buffer.from(JSON.stringify(data)).toString("base64url");
const wrap = token => JSON.stringify({ tokens: { access_token: token } });

function fixture(exp = (epoch + 2 * day) / 1000) {
  const signature = randomBytes(16).toString("base64url");
  const token = [encode({ alg: "RS256" }), encode({ exp }), signature].join(".");
  return { token, auth: wrap(token) };
}

function noLeaks(value, ...secrets) {
  for (const secret of secrets) assert.equal(value.includes(secret), false, "secret leaked");
}

test("fresh rotation, unchanged skip, force, and a new token use the pinned admin contract", async () => {
  const first = fixture();
  const second = fixture(); // Same expiry, different bytes.
  const masterKey = randomBytes(20).toString("hex");
  let expectedToken = first.token;
  let calls = 0;
  let now = epoch;
  const rotate = createFixtureRotator({
    masterKey,
    now: () => now,
    send(request) {
      calls++;
      const valid = request.method === "PUT" &&
        request.path === "/admin/provider-credentials" &&
        request.headers.authorization === `Bearer ${masterKey}` &&
        request.headers["content-type"] === "application/json" &&
        request.body === JSON.stringify({ name: "chatgpt", type: "chatgpt", api_keys: [expectedToken] });
      // Keep assertion failures outside the fixture's transport exception handler.
      return valid ? 200 : 400;
    },
  });
  const fresh = await rotate(first.auth);
  noLeaks(JSON.stringify(fresh), first.token, masterKey);
  assert.deepEqual(fresh, {
    status: "ok",
    expiresAt: "2050-01-03T00:00:00.000Z",
    lastSyncedAt: "2050-01-01T00:00:00.000Z",
    tokenSha256Prefix: createHash("sha256").update(first.token).digest("hex").slice(0, 12),
    error: null,
  });

  now += 1000;
  const unchanged = await rotate(first.auth);
  noLeaks(JSON.stringify(unchanged), first.token, masterKey);
  assert.deepEqual(unchanged, fresh);
  assert.equal(calls, 1);
  const forced = await rotate(first.auth, { force: true });
  assert.equal(calls, 2);
  assert.equal(forced.lastSyncedAt, "2050-01-01T00:00:01.000Z");

  expectedToken = second.token;
  const rotated = await rotate(second.auth);
  assert.equal(calls, 3);
  assert.equal(rotated.status, "ok");
  assert.notEqual(rotated.tokenSha256Prefix, fresh.tokenSha256Prefix);
  noLeaks(JSON.stringify({ fresh, forced, rotated }), first.token, second.token, masterKey);
});

test("expiry is re-evaluated on skips and force cannot send expired or malformed input", async () => {
  const { token, auth } = fixture((epoch + day) / 1000);
  const [header, payload, signature] = token.split(".");
  let now = epoch;
  let calls = 0;
  const rotate = createFixtureRotator({
    masterKey: randomBytes(20).toString("hex"),
    now: () => now,
    send() { calls++; return 204; },
  });
  assert.equal((await rotate(auth)).status, "ok");
  now++;
  assert.equal((await rotate(auth)).status, "expiring_soon");
  now = epoch + day;
  assert.equal((await rotate(auth, { force: true })).status, "expired");

  for (const input of [
    "{", "null", "{}", JSON.stringify({ access_token: token }), wrap("opaque"),
    wrap(`${header}.${payload}.`), wrap(`${header}.${payload}.${signature}=`),
    wrap(`${encode({ alg: "none" })}.${payload}.${signature}`),
    fixture(String(epoch)).auth, fixture(null).auth, fixture(8.65e12).auth,
  ]) {
    const invalid = await rotate(input, { force: true });
    assert.equal(invalid.status, "error");
    assert.equal(invalid.error, "invalid_auth");
    assert.equal(invalid.tokenSha256Prefix, null);
  }
  assert.equal(calls, 1);
});

test("transport exception and rejection are sanitized and only acknowledgement advances sync", async () => {
  const first = fixture();
  const next = fixture();
  const masterKey = randomBytes(20).toString("hex");
  let now = epoch;
  let calls = 0;
  const rotate = createFixtureRotator({
    masterKey,
    now: () => now,
    send() {
      calls++;
      if (calls === 2) throw new Error(next.token + masterKey);
      if (calls === 3) return 503;
      return 200;
    },
  });
  const original = await rotate(first.auth);
  now += 1000;
  const unavailable = await rotate(next.auth);
  const rejected = await rotate(next.auth);
  assert.equal(unavailable.error, "gateway_unavailable");
  assert.equal(rejected.error, "gateway_rejected");
  assert.equal(unavailable.lastSyncedAt, original.lastSyncedAt);
  assert.equal(rejected.lastSyncedAt, original.lastSyncedAt);
  const retry = await rotate(next.auth);
  assert.equal(retry.lastSyncedAt, "2050-01-01T00:00:01.000Z");
  const unchanged = await rotate(next.auth);
  noLeaks(JSON.stringify({ unavailable, rejected, retry, unchanged }), first.token, next.token, masterKey);
  assert.deepEqual(unchanged, retry);
  assert.equal(calls, 4);
});

test("overlapping fixture runs never send a second update while the first is pending", async () => {
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  const rotate = createFixtureRotator({
    masterKey: randomBytes(20).toString("hex"),
    now: () => epoch,
    send() { calls++; return promise; },
  });
  const pending = rotate(fixture().auth);
  const concurrent = await rotate(fixture().auth, { force: true });
  assert.equal(concurrent.error, "sync_in_progress");
  assert.equal(calls, 1);
  resolve(200);
  assert.equal((await pending).status, "ok");
});

test("offline monitor reports expiry without crediting a sync", () => {
  const { token, auth } = fixture((epoch + day) / 1000);
  assert.equal(inspectCodexAuth(auth, { now: epoch }).status, "ok");
  const soon = inspectCodexAuth(auth, { now: epoch + 1 });
  assert.equal(soon.status, "expiring_soon");
  assert.equal(soon.lastSyncedAt, null);
  assert.equal(inspectCodexAuth(auth, { now: epoch, force: true }).error, "rotation_unavailable");
  noLeaks(JSON.stringify(soon), token);
});

test("CLI requires explicit private input and writes an atomic 0600 status with sanitized failures", async t => {
  const dir = await mkdtemp(join(tmpdir(), "gomodel-codex-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { token, auth } = fixture();
  const masterKey = randomBytes(20).toString("hex");
  const script = fileURLToPath(new URL("../scripts/gomodel-codex-sync.mjs", import.meta.url));
  const source = join(dir, "auth.json");
  const output = join(dir, statusFilename);
  const status = async () => {
    const raw = await readFile(output, "utf8");
    noLeaks(raw, token, masterKey);
    return JSON.parse(raw);
  };
  const run = (...args) => {
    const child = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { GOMODEL_MASTER_KEY: masterKey },
    });
    noLeaks(child.stdout, token, masterKey);
    noLeaks(child.stderr, token, masterKey);
    assert.equal(child.stdout, "");
    return child;
  };
  const command = ["--auth-file", source, "--status-dir", dir];
  assert.equal(run().status, 2);

  await writeFile(source, auth, { mode: 0o600 });
  const other = join(dir, "status-link-target");
  await writeFile(other, "keep", { mode: 0o600 });
  await symlink(other, output);
  assert.equal(run(...command).status, 0);
  const info = await lstat(output);
  assert.equal(info.isFile(), true);
  assert.equal(info.mode & 0o777, 0o600);
  const target = await readFile(other, "utf8");
  noLeaks(target, token, masterKey);
  assert.equal(target, "keep");
  const monitored = await status();
  assert.equal(monitored.status, "ok");
  assert.equal(monitored.lastSyncedAt, null);
  assert.equal(run(...command, "--force").status, 1);
  assert.equal((await status()).error, "rotation_unavailable");

  await writeFile(source, fixture(1).auth);
  assert.equal(run(...command, "--force").status, 1);
  assert.equal((await status()).status, "expired");
  await writeFile(source, "{" + auth);
  assert.equal(run(...command).status, 1);
  assert.equal((await status()).error, "invalid_auth");

  await chmod(source, 0o644);
  assert.equal(run(...command).status, 1);
  assert.equal((await status()).error, "auth_unreadable");
  const link = join(dir, "auth-link");
  await chmod(source, 0o600);
  await writeFile(source, auth);
  await symlink(source, link);
  assert.equal(run("--auth-file", link, "--status-dir", dir).status, 1);
  assert.equal((await status()).error, "auth_unreadable");

  await writeFile(source, Buffer.alloc(64 * 1024 + 1));
  assert.equal(run(...command).status, 1);
  assert.equal((await status()).error, "auth_unreadable");
  await writeFile(source, auth);
  assert.equal(run("--auth-file", source, "--status-dir", join(dir, masterKey)).status, 1);

  const statusParent = join(dir, "selected");
  const safe = join(statusParent, "safe");
  const safeAlias = join(dir, "safe-status-link");
  await mkdir(statusParent, { mode: 0o700 });
  await mkdir(safe, { mode: 0o700 });
  await symlink(safe, safeAlias);
  const selected = statusDir => run("--auth-file", source, "--status-dir", statusDir);
  assert.equal(selected(safeAlias).status, 0);
  const safeOutput = join(safe, statusFilename);
  const safeInfo = await lstat(safeOutput);
  assert.equal(safeInfo.isFile(), true);
  assert.equal(safeInfo.mode & 0o777, 0o600);
  noLeaks(await readFile(safeOutput, "utf8"), token, masterKey);
  assert.deepEqual(await readdir(safe), [statusFilename]);

  function assertWriteFailure(destination) {
    const failure = selected(destination);
    assert.equal(failure.status, 1);
    assert.equal(failure.stderr, "gomodel-codex-sync: status_write_failed\n");
  }
  const unwritable = join(dir, "unsafe-status-directory");
  const unsafeAlias = join(dir, "unsafe-status-link");
  await mkdir(unwritable, { mode: 0o700 });
  await chmod(unwritable, 0o777);
  await symlink(unwritable, unsafeAlias);
  assertWriteFailure(unwritable);
  assertWriteFailure(unsafeAlias);
  assertWriteFailure(source);
  assert.deepEqual(await readdir(unwritable), []);

  // A directory at the status filename makes rename fail after staging.
  await rm(safeOutput);
  await mkdir(safeOutput, { mode: 0o700 });
  assertWriteFailure(safeAlias);
  assert.equal((await lstat(safeOutput)).isDirectory(), true);
  assert.deepEqual(await readdir(safe), [statusFilename]);
  assert.equal((await readdir(dir)).some(name => name.startsWith(".gomodel-codex-sync-")), false);
});
