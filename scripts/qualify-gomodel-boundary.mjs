import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, readlink, realpath, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { buildAttributionHeaders } from "../lib/gomodel-contract.mjs";
import { createGoModelBoundary } from "../lib/gomodel-boundary.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const binarySha = "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c";
const script = fileURLToPath(import.meta.url);
const model = "fixture-model";
const target = { project:"fixture-alpha",role:"worker",provider:"openai",vmodel:"shepherd/worker" };
const alternate = { ...target,project:"fixture-beta" };
const alphaScope = "/projects/fixture-alpha";
const betaScope = "/projects/fixture-beta";
const maxBytes = 65_536;
process.umask(0o077);

function ipc(send, events, dispatch) {
  let id = 0;
  const pending = new Map();
  events.on("message", async message => {
    if (message.type === "reply") {
      const resolver = pending.get(message.id);
      if (resolver) { pending.delete(message.id); resolver(message.result); }
      return;
    }
    if (message.type !== "call") return;
    let result;
    try { result = await dispatch(message.op, message.input); }
    catch { result = { status:502, body:null }; }
    send({ type:"reply", id:message.id, result });
  });
  return (op,input) => new Promise((resolve,reject) => {
    const callId = ++id;
    const timer = setTimeout(() => { pending.delete(callId); reject(new Error("private relay timed out")); }, 5000);
    pending.set(callId,result => { clearTimeout(timer); resolve(result); });
    send({type:"call",id:callId,op,input});
  });
}

async function listen(handler, tls) {
  const dispatch = (req,res) => {
    void Promise.resolve(handler(req,res)).catch(() => answer(res,502,{error:"fixture request failed"}));
  };
  const server = tls ? createHttpsServer(tls,dispatch) : createServer(dispatch);
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  const port = server.address().port;
  return {server,port,url:(tls ? "https" : "http")+"://127.0.0.1:"+port};
}

function answer(res,status,body) {
  res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});
  res.end(JSON.stringify(body));
}

async function json(stream) {
  if (stream === null) return null;
  let total = 0;
  const parts = [];
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("body limit");
    parts.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(parts).toString());
}

async function call(origin,path,{method="GET",token,headers,body}={}) {
  const response = await fetch(origin+path,{
    method, headers:{
      ...(token && {Authorization:"Bearer "+token}),
      ...(body !== undefined && {"Content-Type":"application/json"}),
      ...headers,
    },
    body:body === undefined ? undefined : JSON.stringify(body),
    signal:AbortSignal.timeout(3200),redirect:"error",
  });
  return { status:response.status,body:await json(response.body) };
}

// Trust only the one certificate generated for this synthetic upstream.
function callFixtureHttps(origin, cert, token, body) {
  return new Promise((resolve,reject) => {
    const request = httpsRequest(origin+"/fixture-provider/chat",{
      method:"POST", agent:false, ca:cert, minVersion:"TLSv1.2",
      signal:AbortSignal.timeout(3200),
      headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
    }, async response => {
      try { resolve({status:response.statusCode,body:await json(response)}); }
      catch (error) { reject(error); }
    });
    request.on("error",reject);
    request.end(JSON.stringify(body));
  });
}

async function retry(fn) {
  for (let i=0; i<60; i++) {
    try { const result = await fn(); if (result) return result; } catch {}
    await pause(150);
  }
  throw new Error("fixture condition timed out");
}

async function inner(run, binary, providerKey, master) {
  assert.equal(typeof process.send,"function","private IPC required");
  execFileSync("/usr/bin/ip",["link","set","lo","up"]);
  let gmUrl, inference, reader;
  const relay = ipc(message => process.send(message),process,async (op,input) => {
    if (op === "infer") return infer(input.body,input.headers);
    if (op === "seed-beta") return infer(input,buildAttributionHeaders(alternate));
    if (op === "reader-usage") return call(gmUrl,"/v1/usage",{token:reader});
    if (op === "reader-admin-control") return call(gmUrl,"/admin/usage/summary",{token:reader});
    if (op === "operator-labels") return call(gmUrl,"/admin/usage/labels?user_path="+encodeURIComponent(alphaScope),{token:master});
    if (op === "operator-usage") return call(gmUrl,"/v1/usage",{token:master,headers:{"X-GoModel-User-Path":input}});
    if (op === "inference-usage-control") return call(gmUrl,"/v1/usage",{token:inference,headers:input});
    if (op === "inference-admin-control") return call(gmUrl,"/admin/usage/summary",{token:inference});
    return {status:404,body:null};
  });

  function infer(body, headers) {
    return call(gmUrl,"/v1/chat/completions",{
      method:"POST", token:inference, headers,
      body,
    });
  }
  const egress = await listen(async (req,res) => {
    if (req.url === "/v1/models" && req.method === "GET" && req.headers.authorization === "Bearer "+providerKey) {
      return answer(res,200,{object:"list",data:[{id:model,object:"model",created:1,owned_by:"fixture"}]});
    }
    if (req.url !== "/v1/chat/completions" || req.method !== "POST" ||
        req.headers.authorization !== "Bearer "+providerKey) return answer(res,403,{error:"egress denied"});
    const result = await relay("upstream",await json(req));
    answer(res,result.status,result.body);
  });
  const held = await listen((_req,res) => answer(res,503,{}));
  const port = held.port;
  await new Promise(resolve => held.server.close(resolve));
  gmUrl = held.url;
  const config = {
    server:{port:String(port),master_key:"${GOMODEL_MASTER_KEY}",auth_verify_enabled:true,user_path_header:"X-GoModel-User-Path",
      realtime_enabled:false,enable_passthrough_routes:false},
    offline:true,
    storage:{type:"sqlite",sqlite:{path:join(run,"gomodel.sqlite")}},
    logging:{log_headers:false,log_bodies:false},
    usage:{enabled:true,flush_interval:1}, budgets:{enabled:true},
    tagging:{headers:[{header:"X-GoModel-Labels",delimiter:",",do_not_pass:true}]},
    providers:{openai:{type:"openai",base_url:egress.url+"/v1",api_key:"${OPENAI_API_KEY}",models:[model],models_mode:"allowlist"}},
  };
  await writeFile(join(run,"config.yaml"),JSON.stringify(config),{mode:0o600});
  const child = spawn(binary,[],{
    cwd:run,env:{PATH:"/usr/bin:/bin",HOME:run,TMPDIR:run,GOMODEL_OFFLINE:"true",
      GOMODEL_MASTER_KEY:master,OPENAI_API_KEY:providerKey},
    stdio:["ignore","ignore","ignore"],
  });
  let stop = false;
  async function cleanup() {
    if (stop) return;
    stop = true;
    egress.server.closeAllConnections();
    egress.server.close();
    if (child.exitCode === null) {
      const exited = once(child,"exit");
      child.kill();
      await Promise.race([exited,pause(1800)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    if (process.connected) process.disconnect();
  }
  process.on("disconnect",() => void cleanup());
  process.on("SIGTERM",() => void cleanup());
  try {
    await retry(async () => (await call(gmUrl,"/v1/auth/verify",{token:master})).body?.method === "master_key");
    const issued = await call(gmUrl,"/admin/auth-keys",{method:"POST",token:master,body:{
      name:"fixture-inference",allowed_models:["openai/"],dashboard_access:false,passthrough_access:false,
    }});
    const usageKey = await call(gmUrl,"/admin/auth-keys",{method:"POST",token:master,body:{
      name:"fixture-project-usage",user_path:alphaScope,dashboard_access:false,passthrough_access:false,
    }});
    assert.equal(issued.status,201,"synthetic inference issue");
    assert.equal(usageKey.status,201,"synthetic usage issue");
    assert.equal(issued.body.user_path,undefined);
    assert.equal(usageKey.body.user_path,alphaScope);
    inference = issued.body.value;
    reader = usageKey.body.value;
    process.send({type:"ready",port,egressPort:egress.port,namespace:await readlink("/proc/self/ns/net"),pid:process.pid});
  } catch (error) {
    process.send({type:"failed",stage:error.message});
    await cleanup();
    process.exitCode=1;
  }
}

const makeToken = () => "synthetic-" + randomBytes(24).toString("hex");
const completion = {model:"openai/"+model,messages:[{role:"user",content:"synthetic prompt"}]};
const allowedHeader = token => "Bearer "+token;

function reachable(host,port) {
  return new Promise(resolve => {
    const socket = connect({host,port});
    const done = result => { socket.destroy(); resolve(result); };
    socket.once("connect",() => done(true));
    socket.once("error",() => done(false));
    socket.setTimeout(700,() => done(false));
  });
}

async function host(binaryArg) {
  if (process.platform !== "linux" || process.arch !== "x64" ||
      !isAbsolute(process.env.TMPDIR || "") || !isAbsolute(binaryArg || "")) {
    throw new Error("Require Linux amd64, an absolute external TMPDIR, and the absolute pinned binary path.");
  }
  const scratch = await realpath(tmpdir());
  assert.ok(!(scratch+sep).startsWith(checkout),"scratch must be outside the checkout");
  const binary = await realpath(binaryArg);
  assert.equal(createHash("sha256").update(await readFile(binary)).digest("hex"),binarySha,"pinned release binary hash");
  const run = await mkdtemp(join(scratch,"gomodel-qualify-"));
  try { await exercise(run,binary); }
  finally { await rm(run,{recursive:true,force:true}); }
}

async function exercise(run,binary) {
  const certPath = join(run,"provider.crt"), keyPath = join(run,"provider.key");
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
    "-nodes","-days","1","-subj","/CN=GoModel synthetic fixture","-addext","subjectAltName=IP:127.0.0.1",
    "-keyout",keyPath,"-out",certPath],{stdio:"ignore"});
  const cert = await readFile(certPath), key = await readFile(keyPath);
  const master = makeToken(), providerKey = makeToken(), inferenceToken = makeToken(), deskToken = makeToken();
  let upstreamCalls = 0, tlsObserved = false;
  const upstream = await listen(async (req,res) => {
    if (req.method !== "POST" || req.url !== "/fixture-provider/chat" ||
        req.headers.authorization !== allowedHeader(providerKey)) return answer(res,403,{error:"denied"});
    tlsObserved = req.socket.encrypted && Boolean(req.socket.getProtocol());
    const body = await json(req);
    assert.equal(body.model,model);
    assert.ok(!req.headers["x-gomodel-user-path"] && !req.headers["x-gomodel-labels"]);
    upstreamCalls++;
    answer(res,200,{object:"chat.completion",id:"fixture-completion",created:1,model,
      choices:[{index:0,message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}],
      usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}});
  },{cert,key,minVersion:"TLSv1.2"});
  const child = spawn("/usr/bin/unshare",["--map-root-user","--net","--kill-child",process.execPath,script,"inner",run,binary],{
    env:{PATH:"/usr/bin:/bin",HOME:run,TMPDIR:run,FIXTURE_MASTER:master,FIXTURE_PROVIDER:providerKey},
    stdio:["ignore","ignore","pipe","ipc"],
  });
  const privateCall = ipc(message => child.send(message),child,async (op,input) => {
    if (op !== "upstream") return {status:403,body:null};
    return callFixtureHttps(upstream.url,cert,providerKey,input);
  });
  const exits = once(child,"exit");
  const ready = new Promise((resolve,reject) => {
    child.on("message",message => {
      if (message.type === "ready") resolve(message);
      if (message.type === "failed") reject(new Error(message.stage));
    });
    child.once("exit",() => reject(new Error("namespace process exited during setup")));
  });
  let stderrClass = false;
  child.stderr.on("data",() => { stderrClass = true; });
  let front;
  try {
    const ns = await Promise.race([ready,pause(13000,undefined,{ref:false}).then(() => {throw new Error("namespace startup timeout");})]);
    assert.notEqual(await readlink("/proc/self/ns/net"),ns.namespace,"separate network namespaces");
    await assert.rejects(callFixtureHttps(upstream.url,undefined,providerKey,completion),
      error => error.code === "DEPTH_ZERO_SELF_SIGNED_CERT", "unknown synthetic certificate must be rejected");
    assert.equal(upstreamCalls,0);
    front = await listen(createGoModelBoundary({
      inferenceToken, deskToken, attribution:target, deskProject:target.project, model:completion.model,
      infer: input => privateCall("infer",input),
      readUsage: () => privateCall("reader-usage"),
    }));
    const addresses = new Set(["127.0.0.1","::1", ...Object.entries(networkInterfaces()).flatMap(([name,addresses]) =>
      addresses.filter(address => !address.internal).map(address =>
        address.family === "IPv6" && address.scopeid ? address.address+"%"+name : address.address))]);
    for (const address of addresses) {
      assert.equal(await reachable(address,ns.port),false,"backend TCP must not be reachable on a host address");
      assert.equal(await reachable(address,ns.egressPort),false,"private egress listener must not be reachable from host");
      if (address !== "127.0.0.1") assert.equal(await reachable(address,front.port),false,"front ingress must be IPv4 loopback-only");
    }
    const spoof = {"X-GoModel-User-Path":betaScope,"X-GoModel-Labels":"project:fixture-beta,role:owner"};
    const traffic = await call(front.url,"/v1/chat/completions",{method:"POST",token:inferenceToken,headers:spoof,body:completion});
    assert.equal(traffic.status,200,"GoModel forwards real request to private egress");
    assert.equal(traffic.body.choices[0].message.content,"synthetic answer");
    for (let i=0;i<2;i++) assert.equal((await privateCall("seed-beta",completion)).status,200);
    assert.equal(upstreamCalls,3);
    assert.equal(tlsObserved,true);
    const beforeDenials = upstreamCalls;
    const denied = [
      ["/v1/usage","GET",inferenceToken],["/v1/usage?user_path="+betaScope,"GET",inferenceToken],
      ["/admin/usage/summary","GET",inferenceToken],["/admin/auth-keys","POST",inferenceToken],
      ["/usage","GET",inferenceToken],["/v1/chat/completions","POST",deskToken],
      ["/usage?user_path="+betaScope,"GET",deskToken],["/usage","POST",deskToken],
      ["/v1/usage","GET",deskToken],["/admin/usage/summary","GET",deskToken],["/admin/auth-keys","POST",deskToken],
    ];
    for (const [path,method,token] of denied) {
      assert.equal((await call(front.url,path,{method,token,headers:spoof})).status,403,"denied route "+path);
    }
    assert.equal(upstreamCalls,beforeDenials);
    const beta = await retry(async () => {
      const result = await privateCall("operator-usage",betaScope);
      return result.body?.usage?.total_requests === 2 && result;
    });
    const alpha = await retry(async () => {
      const result = await call(front.url,"/usage",{token:deskToken,headers:spoof});
      return result.body?.requests === 1 && result;
    });
    assert.deepEqual(alpha.body,{scope:alphaScope,requests:1});
    for (const publicReply of [alpha,traffic]) {
      const serialized = JSON.stringify(publicReply);
      assert.ok(!serialized.includes(master) && !serialized.includes(providerKey));
    }
    const labels = await privateCall("operator-labels");
    assert.equal(labels.status,200,"operator label evidence");
    const labelNames = labels.body.map(row => row.label).sort();
    assert.deepEqual(labelNames,["project:fixture-alpha","provider:openai","role:worker","vmodel:shepherd/worker"]);
    assert.equal((await privateCall("reader-admin-control")).status,403);
    assert.equal((await privateCall("inference-admin-control")).status,403);
    const stockChoice = await privateCall("inference-usage-control",spoof);
    const stockDefault = await privateCall("inference-usage-control",{});
    assert.equal(stockChoice.status,200);
    assert.equal(stockChoice.body.user_path,betaScope);
    assert.equal(stockChoice.body.usage.total_requests,2);
    assert.equal(stockDefault.status,200);
    assert.equal(stockDefault.body.user_path,"/");
    assert.equal(stockDefault.body.usage.total_requests,3);
    // Check the exact limitation of an operator-owned unprivileged namespace.
    // No backend request is made here. This tests namespace authority only.
    const joinCheck = spawnSync("/usr/bin/nsenter",["--target",String(ns.pid),"--user","--net","--","readlink","/proc/self/ns/net"],{timeout:2500,encoding:"utf8"});
    const sameUidJoin = joinCheck.status === 0 && joinCheck.stdout.trim() === ns.namespace;
    // This kernel result does not establish a process/credential isolation
    // boundary for a same-UID caller with other local capabilities.
    const joinResult = sameUidJoin ? "joined" : /permission denied|operation not permitted/i.test(joinCheck.stderr)
      ? "kernel denied" : joinCheck.error?.code ?? "unavailable";
    console.log(JSON.stringify({
      distinctNamespace:true,hostAddressesChecked:addresses.size,hostTcpBackendReachable:false,hostTcpPrivateEgressReachable:false,
      publicIngress:"127.0.0.1",disallowedRequests:denied.length,fixtureUpstreamCalls:upstreamCalls,syntheticHttpsEgress:tlsObserved,untrustedFixtureCertificateRejected:true,
      deskScope:alpha.body.scope,deskRequests:alpha.body.requests,otherProjectRequests:beta.body.usage.total_requests,
      inferredLabels:labelNames,stockUnboundUsageCallerScope:stockChoice.body.user_path,stockUnboundUsageDefaultScope:"/",
      stockReadKeyAdminStatus:403,sameUidJoin,joinResult,serviceStartedInDisposableNamespace:true,
    },null,2));
  } catch (error) {
    console.error(JSON.stringify({failure:error.message,namespaceStderrObserved:stderrClass}));
    process.exitCode=1;
  } finally {
    for (const listener of [front,upstream]) {
      listener?.server.closeAllConnections();
      listener?.server.close();
    }
    if (child.connected) child.disconnect();
    await Promise.race([exits,pause(2500)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

if (process.argv[2] === "inner") {
  await inner(process.argv[3],process.argv[4],process.env.FIXTURE_PROVIDER,process.env.FIXTURE_MASTER);
} else {
  await host(process.argv[2]);
}
