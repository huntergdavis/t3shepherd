import test from "node:test";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {spawn} from "node:child_process";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
test("Codex balance requires current owner access in the same environment", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "route-"));
  const dir = join(scratch, "t3");
  await mkdir(join(dir, "userdata"), {recursive:true});
  await mkdir(join(scratch, "profile"));
  await writeFile(join(scratch, "profile", "auth.json"), "synthetic");
  await writeFile(join(dir, "userdata", "environment-id"), "B");
  const binary = join(scratch, "fixture-codex");
  await writeFile(binary, `#!/usr/bin/env node
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
   const {id, method} = JSON.parse(line);
   if (!id) return;
   const result = method === "account/read" ? {account:{type:"chatgpt"}} :
     method === "account/rateLimits/read" ? {rateLimits:{credits:{balance:"70.25"}}} : {};
   console.log(JSON.stringify({id,result}));
  });
  `, {mode:0o700});
  await writeFile(join(dir, "userdata", "settings.json"), JSON.stringify({providerInstances:{"pilot-codex-recall":{driver:"codex",config:{binaryPath:binary}}}}));
  let environment = "B", auths = [], afterAuth, revoked = false;
  const upstream = createServer((req, res) => {
    let result = {};
    if (req.url === "/api/auth/session") {
      auths.push(environment);
      const owner = !revoked && req.headers.cookie === "fixture=owner-" + environment;
      result = {authenticated:owner,permissions:owner ? ["access:write"] : []};
      afterAuth?.();
    } else if (req.url === "/.well-known/t3/environment") result = {environmentId:environment};
    else res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const portFinder = createServer().listen(0, "127.0.0.1");
  await once(portFinder, "listening");
  const port = portFinder.address().port;
  await new Promise(resolve => portFinder.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd:new URL("../", import.meta.url),
    env:{PATH: process.env.PATH, HOME: scratch, PORT:String(port), T3_URL:"http://127.0.0.1:" + upstream.address().port,
      DESK_DATA:join(scratch,"desk"), DESK_CODEX_CREDITS_T3_DATA:dir, DESK_CODEX_CREDITS_HOME:join(scratch,"profile")},
    stdio:"ignore",
  });
  try {
    for (let i=0; i<100; i++) {
      try { await fetch(origin + "/"); break; } catch { await delay(50); }
    }
    const get = scope => fetch(origin + "/desk/api/codex-credit-balance", {headers:{cookie:"fixture=owner-"+scope}});
    const positive = await get("B");
    assert.equal(positive.status, 200);
    assert.equal(positive.headers.get("cache-control"), "no-store");
    assert.equal((await positive.json()).usage.balance, "70.25");
    environment = "A";
    const unverified = await get("A");
    assert.equal(unverified.status, 200);
    assert.equal((await unverified.json()).usage.state, "scope-unverified");
    auths = [];
    afterAuth = () => { environment = "B"; };
    const switched = await get("A");
    assert.equal(switched.status, 503);
    assert.doesNotMatch(await switched.text(), /70\.25/);
    assert.deepEqual(auths, ["A"]);
    assert.equal((await get("A")).status, 401);
    afterAuth = () => { if (auths.length === 2) environment = "A"; };
    auths = [];
    const deferredSwitch = await get("B");
    assert.equal(deferredSwitch.status, 503);
    assert.doesNotMatch(await deferredSwitch.text(), /70\.25/);
    environment = "B";
    auths = [];
    afterAuth = () => { revoked = true; };
    const denied = await get("B");
    assert.equal(denied.status, 401);
    assert.doesNotMatch(await denied.text(), /70\.25/);
    assert.deepEqual(auths, ["B", "B"]);
    afterAuth = undefined;
    revoked = false;
    assert.equal((await get("B")).status, 200);
  } finally {
    const exited = once(desk, "exit");
    desk.kill();
    await exited;
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(scratch, {recursive:true,force:true});
  }
});

test("the built-in fallback is qualified against T3's effective config through the real route", async () => {
  const {installBoundWebSocket} = await import("./fixtures/bound-websocket.mjs");
  const scratch = await mkdtemp(join(tmpdir(), "route-builtin-"));
  const dir = join(scratch, "t3");
  await mkdir(join(dir, "userdata"), {recursive:true});
  await mkdir(join(scratch, "profile"));
  await writeFile(join(scratch, "profile", "auth.json"), "synthetic");
  await writeFile(join(dir, "userdata", "environment-id"), "B");
  // Raw settings carry no Codex entry at all: the pilot instance is gone and nothing overrides the built-in.
  await writeFile(join(dir, "userdata", "settings.json"), "{}");
  const binary = join(scratch, "fixture-codex");
  await writeFile(binary, `#!/usr/bin/env node
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
   const {id, method} = JSON.parse(line);
   if (!id) return;
   const result = method === "account/read" ? {account:{type:"chatgpt"}} :
     method === "account/rateLimits/read" ? {rateLimits:{credits:{balance:"70.25"}}} : {};
   console.log(JSON.stringify({id,result}));
  });
  `, {mode:0o700});
  let tickets = true, config = {};
  const upstream = createServer((req, res) => {
    let result = {};
    if (req.url === "/api/auth/session") {
      const owner = req.headers.cookie === "fixture=owner";
      result = {authenticated:owner,permissions:owner ? ["access:write"] : []};
    } else if (req.url === "/.well-known/t3/environment") result = {environmentId:"B"};
    else if (req.url === "/api/auth/websocket-ticket/rpc" && tickets) result = {ticket:"fixture"};
    else res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  installBoundWebSocket(upstream, () => ({environment:{environmentId:"B"}, settings:{providerInstances:{}},
    config:{providers:[{instanceId:"codex",driver:"codex",enabled:true}], ...config}}));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const portFinder = createServer().listen(0, "127.0.0.1");
  await once(portFinder, "listening");
  const port = portFinder.address().port;
  await new Promise(resolve => portFinder.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd:new URL("../", import.meta.url),
    env:{PATH: process.env.PATH, HOME: scratch, PORT:String(port), T3_URL:"http://127.0.0.1:" + upstream.address().port,
      DESK_DATA:join(scratch,"desk"), DESK_CODEX_CREDITS_T3_DATA:dir, DESK_CODEX_CREDITS_HOME:join(scratch,"profile"),
      DESK_CODEX_CREDITS_BINARY:binary},
    stdio:"ignore",
  });
  try {
    for (let i=0; i<100; i++) {
      try { await fetch(origin + "/"); break; } catch { await delay(50); }
    }
    const usage = async () => {
      const response = await fetch(origin + "/desk/api/codex-credit-balance", {headers:{cookie:"fixture=owner"}});
      assert.equal(response.status, 200);
      return (await response.json()).usage;
    };
    assert.equal((await usage()).balance, "70.25");
    // An administrator's policy appears only in T3's effective configuration.
    config = {managedPolicy:{organization:"Example Corp",lockedSettings:["providerInstances.codex.environment"]}};
    const managed = await usage();
    assert.deepEqual([managed.state, managed.balance], ["scope-unverified", undefined]);
    config = {settings:{providerInstances:{codex:{driver:"codex",environment:[{name:"CODEX_HOME",value:"/policy/profile-b"}]}}}};
    assert.equal((await usage()).state, "scope-unverified");
    config = {};
    assert.equal((await usage()).balance, "70.25");
    // T3's effective configuration cannot be read: refuse.
    tickets = false;
    const offline = await usage();
    assert.deepEqual([offline.state, offline.balance], ["scope-unverified", undefined]);
  } finally {
    const exited = once(desk, "exit");
    desk.kill();
    await exited;
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(scratch, {recursive:true,force:true});
  }
});
