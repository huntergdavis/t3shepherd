import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { readFile, readdir, readlink, open, realpath, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { buildAttributionHeaders, VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";
import { GOMODEL_BINARY_SHA256 } from "../lib/gomodel-release.mjs";
import { chatRoute, createFixtureEgress, systemOneRoute, systemOneUpstreamPath } from "../lib/gomodel-egress-relay.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { createGoModelBoundary, decisionsRoute, nativeUsagePath } from "../lib/gomodel-boundary.mjs";
import {
  openLoopback, qualifyThenRemoveScratch, readFixtureJson, requestLoopbackJson, startQualification, stopQualification,
} from "./gomodel-qualification-runtime.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const binarySha = GOMODEL_BINARY_SHA256;
const script = fileURLToPath(import.meta.url);
const model = "fixture-model";
const decisionModel = "gpt-6-luna-decision";
const decisionBody = {model:VIRTUAL_MODELS.decision,input:"Synthetic ticket.",
  questions:[{name:"urgent",type:"predicate",instructions:"Is this urgent?"}]};
const target = { project:"fixture-alpha",role:"worker",provider:"openai",vmodel:"shepherd/worker" };
const alternate = { ...target,project:"fixture-beta" };
const alphaScope = "/projects/fixture-alpha";
const betaScope = "/projects/fixture-beta";
process.umask(0o077);

async function listen(handler, tls) {
  const dispatch = (req,res) => {
    void Promise.resolve().then(() => handler(req,res)).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else answer(res,502,{error:"fixture request failed"});
    });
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

function call(origin,path,{method="GET",token,headers,body}={}) {
  return requestLoopbackJson(origin+path,{
    method, headers:{
      ...(token && {Authorization:"Bearer "+token}),
      ...(body !== undefined && {"Content-Type":"application/json"}),
      ...headers,
    }, body,
  });
}

async function retry(fn) {
  for (let i=0; i<60; i++) {
    try { const result = await fn(); if (result) return result; } catch {}
    await pause(150);
  }
  throw new Error("fixture condition timed out");
}

async function inner(run, binary, providerKey, decisionPlaceholder, master) {
  assert.equal(typeof process.send,"function","private IPC required");
  assert.equal(process.pid,1,"PID namespace init required");
  execFileSync("/usr/bin/ip",["link","set","lo","up"]);
  let gmUrl, inference, reader, decider;
  const relay = createQualificationPeer(process, async (op,input) => {
    if (op === "decide") return call(gmUrl,decisionsRoute,{method:"POST",token:decider,...input});
    if (op === "decision-labels") return call(gmUrl,"/admin/usage/labels?user_path="+
      encodeURIComponent(alphaScope+"/roles/decision-router"),{token:master});
    if (op === "decision-observed") return decisionAuthObserved;
    if (op === "decision-key-controls") {
      const chatKeyDecision = await call(gmUrl,decisionsRoute,{method:"POST",token:inference,body:decisionBody});
      const decisionKeyChat = await call(gmUrl,chatRoute,{method:"POST",token:decider,body:completion});
      const decisionKeyAdmin = await call(gmUrl,"/admin/usage/summary",{token:decider});
      return [chatKeyDecision,decisionKeyChat].every(result =>
        result.status === 400 && result.body?.error?.code === "model_access_denied") && decisionKeyAdmin.status === 403;
    }
    if (op === "infer") return infer(input.body,input.headers);
    if (op === "seed-beta") return infer(input,buildAttributionHeaders(alternate));
    if (op === "placeholder-observed") return placeholderAuthObserved;
    if (op === "reader-usage") {
      const path = nativeUsagePath(input);
      return path ? call(gmUrl,path,{token:reader}) : {status:403,body:null};
    }
    if (op === "reader-admin-control") return call(gmUrl,"/admin/usage/summary",{token:reader});
    if (op === "operator-labels") return call(gmUrl,"/admin/usage/labels?user_path="+encodeURIComponent(alphaScope),{token:master});
    if (op === "operator-usage") return call(gmUrl,"/v1/usage",{token:master,headers:{"X-GoModel-User-Path":input}});
    if (op === "inference-usage-control") return call(gmUrl,"/v1/usage",{token:inference,headers:input});
    if (op === "inference-admin-control") return call(gmUrl,"/admin/usage/summary",{token:inference});
    return {status:404,body:null};
  }, async (op,input,signal) => {
    if (op !== "infer") throw new Error("Unexpected private stream");
    const response = await openLoopback(gmUrl+chatRoute,{
      method:"POST",signal,headers:{...input.headers,Authorization:"Bearer "+inference,"Content-Type":"application/json"},
      body:input.body,
    });
    if (response.statusCode !== 200 || response.headers["content-type"]?.split(";")[0] !== "text/event-stream") {
      response.destroy();
      throw new Error("Gateway stream unavailable");
    }
    return {type:"text/event-stream",body:response};
  });

  function infer(body, headers) {
    return call(gmUrl,"/v1/chat/completions",{
      method:"POST", token:inference, headers,
      body,
    });
  }
  let placeholderAuthObserved = false, decisionAuthObserved = false;
  const egress = await listen(async (req,res) => {
    const systemOne = req.url === systemOneRoute;
    if (req.method !== "POST" || (!systemOne && req.url !== chatRoute) ||
        req.headersDistinct.authorization?.length !== 1 ||
        req.headers.authorization !== "Bearer "+(systemOne ? decisionPlaceholder : providerKey) ||
        req.headers["content-type"]?.split(";")[0] !== "application/json" ||
        req.headers["x-gomodel-user-path"] || req.headers["x-gomodel-labels"]) {
      return answer(res,403,{error:"egress denied"});
    }
    const body = await readFixtureJson(req);
    if (systemOne) {
      if (body.stream !== undefined) return answer(res,403,{error:"egress denied"});
      decisionAuthObserved = true;
      const result = await relay.call("system-one",body);
      return answer(res,result.status,result.body);
    }
    placeholderAuthObserved = true;
    if (body.stream) {
      const abort = new AbortController();
      const cancel = () => { if (!res.writableFinished) abort.abort(); };
      res.once("close",cancel);
      try {
        const result = await relay.stream("upstream",body,abort.signal);
        res.writeHead(200,{"Content-Type":result.type});
        await pipeline(result.body,res,{signal:abort.signal});
      } finally {
        res.off("close",cancel);
        abort.abort();
      }
    } else {
      const result = await relay.call("upstream",body);
      answer(res,result.status,result.body);
    }
  });
  const held = await listen((_req,res) => answer(res,503,{}));
  const port = held.port;
  await new Promise(resolve => held.server.close(resolve));
  gmUrl = held.url;
  const config = {
    server:{port:String(port),master_key:"${GOMODEL_MASTER_KEY}",auth_verify_enabled:true,user_path_header:"X-GoModel-User-Path",
      realtime_enabled:false,enable_passthrough_routes:false},
    offline:true, resilience:{retry:{max_retries:0},circuit_breaker:{enabled:false}},
    storage:{type:"sqlite",sqlite:{path:join(run,"gomodel.sqlite")}},
    logging:{log_headers:false,log_bodies:false},
    usage:{enabled:true,flush_interval:1}, budgets:{enabled:true},
    tagging:{headers:[{header:"X-GoModel-Labels",delimiter:",",do_not_pass:true}]},
    providers:{
      openai:{type:"openai",base_url:egress.url+"/v1",api_key:"${OPENAI_API_KEY}",models:[model],models_mode:"allowlist"},
      "opencode-decisions":{type:"jev",base_url:egress.url,api_key:"${DECISION_API_KEY}",
        models:[decisionModel],models_mode:"allowlist"},
    },
    virtual_models:[{source:VIRTUAL_MODELS.decision,target:"opencode-decisions/"+decisionModel}],
  };
  await writeFile(join(run,"config.yaml"),JSON.stringify(config),{mode:0o600});
  const log = await open(join(run,"gateway.log"),"w",0o600);
  const child = spawn(binary,[],{
    cwd:run,env:{PATH:"/usr/bin:/bin",HOME:run,TMPDIR:run,GOMODEL_OFFLINE:"true",
      GOMODEL_MASTER_KEY:master,OPENAI_API_KEY:providerKey,DECISION_API_KEY:decisionPlaceholder,LOG_LEVEL:"debug"},
    stdio:["ignore",log.fd,log.fd],
  });
  await log.close();
  let stop = false;
  async function cleanup() {
    if (stop) return;
    stop = true;
    egress.server.closeAllConnections();
    egress.server.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child,"exit");
      child.kill();
      await Promise.race([exited,pause(1800,undefined,{ref:false})]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    }
    if (process.connected) process.disconnect();
  }
  process.on("disconnect",() => void cleanup());
  process.on("SIGTERM",() => void cleanup());
  if (!process.connected) return cleanup();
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
    const decisionKey = await call(gmUrl,"/admin/auth-keys",{method:"POST",token:master,body:{
      name:"fixture-decision",allowed_models:[VIRTUAL_MODELS.decision],dashboard_access:false,passthrough_access:false,
    }});
    assert.equal(decisionKey.status,201,"synthetic decision issue");
    assert.deepEqual(decisionKey.body.allowed_models,[VIRTUAL_MODELS.decision]);
    assert.equal(decisionKey.body.user_path,undefined);
    assert.notEqual(decisionKey.body.dashboard_access,true);
    assert.equal(decisionKey.body.passthrough_access,false);
    decider = decisionKey.body.value;
    inference = issued.body.value;
    reader = usageKey.body.value;
    process.send({type:"ready",port,egressPort:egress.port,namespace:await readlink("/proc/self/ns/net"),pid:Number(await readlink("/proc/self"))});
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
  try {
    const evidence = await qualifyThenRemoveScratch(run,() => exercise(run,binary));
    console.log(JSON.stringify(evidence,null,2));
  } catch (error) {
    console.error(JSON.stringify({failure:error.message,scratchRetained:run}));
    process.exitCode=1;
  }
}

async function exercise(run,binary) {
  const certPath = join(run,"provider.crt"), keyPath = join(run,"provider.key");
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
    "-nodes","-days","1","-subj","/CN=GoModel synthetic fixture","-addext","subjectAltName=DNS:fixture-upstream.invalid",
    "-keyout",keyPath,"-out",certPath],{stdio:"ignore"});
  const cert = await readFile(certPath), key = await readFile(keyPath);
  const master = makeToken(), providerKey = makeToken(), placeholder = makeToken();
  const inferenceToken = makeToken(), deskToken = makeToken(), decisionToken = makeToken();
  const decisionCredential = makeToken(), decisionPlaceholder = makeToken();
  const decisionCalls = [];
  let upstreamCalls = 0, tlsObserved = false, redirectHits = 0;
  const startedStreams = new Set(), closedStreams = new Set();
  let idleTimeouts = 0;
  const {promise:releaseStream,resolve:release} = Promise.withResolvers();
  const {promise:releaseEcho,resolve:releaseReflectedFrame} = Promise.withResolvers();
  const upstream = await listen(async (req,res) => {
    if (req.url === systemOneUpstreamPath && req.method === "POST" &&
        req.headers.authorization === allowedHeader(decisionCredential)) {
      assert.equal(req.headers["x-gomodel-user-path"],undefined);
      assert.equal(req.headers["x-gomodel-labels"],undefined);
      const body = await readFixtureJson(req);
      decisionCalls.push(body);
      if (body.state === "Synthetic upstream failure.") return answer(res,500,{error:decisionCredential});
      return answer(res,200,{model:decisionModel,answers:{urgent:{type:"noul",noul:0.75}},
        usage:{input_tokens:9,output_tokens:3}});
    }
    if (req.url === "/redirect-target") redirectHits++;
    if (req.method !== "POST" || req.url !== chatRoute ||
        req.headers.authorization !== allowedHeader(providerKey)) return answer(res,403,{error:"denied"});
    tlsObserved = req.socket.encrypted && Boolean(req.socket.getProtocol());
    const body = await readFixtureJson(req);
    assert.equal(body.model,model);
    assert.ok(!req.headers["x-gomodel-user-path"] && !req.headers["x-gomodel-labels"]);
    const scenario = body.messages[0].content;
    if (scenario === "redirect") {
      res.writeHead(302,{Location:"/redirect-target"}).end(providerKey);
      return;
    }
    if (scenario === "error") return answer(res,500,{error:providerKey});
    if (scenario === "echo") return answer(res,200,{choices:[{message:{content:providerKey}}]});
    if (body.stream) {
      startedStreams.add(scenario);
      const event = (content, finish_reason = null) => "data: "+JSON.stringify({
        object:"chat.completion.chunk",id:"fixture-stream",created:1,model,
        choices:[{index:0,delta:{content},finish_reason}],
      })+"\n\n";
      res.once("close",() => closedStreams.add(scenario));
      res.writeHead(200,{"Content-Type":"text/event-stream"});
      res.write(event("first-fixture-token"));
      if (scenario === "stream-ok") {
        await releaseStream;
        res.end(event("second-fixture-token","stop")+"data: [DONE]\n\n");
      } else if (scenario === "stream-echo") {
        await releaseEcho;
        const echoed = event(providerKey,"stop");
        const split = echoed.indexOf(providerKey) + 7;
        res.write(echoed.slice(0,split));
        res.end(echoed.slice(split));
      }
      return;
    }
    upstreamCalls++;
    answer(res,200,{object:"chat.completion",id:"fixture-completion",created:1,model,
      choices:[{index:0,message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}],
      usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}});
  },{cert,key,minVersion:"TLSv1.2"});
  let child, front, evidence, forcedTeardown, stopping, stage = "namespace startup";
  function stop() {
    if (!stopping) {
      for (const listener of [front,upstream]) {
        listener?.server.close();
        listener?.server.closeAllConnections();
      }
      stopping = child?.pid ? stopQualification(child) : Promise.resolve(false);
    }
    return stopping;
  }
  async function terminate() {
    const phase = stage;
    let outcome;
    try {
      await stop();
      outcome = "namespace exit confirmed";
    } catch (error) {
      outcome = error.message;
    }
    writeSync(2,JSON.stringify({failure:phase+": interrupted; "+outcome,scratchRetained:run})+"\n");
    process.exit(1);
  }
  process.once("SIGTERM",terminate);
  try {
    child = startQualification([process.execPath,script,"inner",run,binary],{
      env:{PATH:"/usr/bin:/bin",HOME:run,TMPDIR:run,FIXTURE_MASTER:master,FIXTURE_PROVIDER:placeholder,FIXTURE_DECISION_PROVIDER:decisionPlaceholder},
      stdio:["ignore","ignore","pipe","ipc"],
    });
    const egress = createFixtureEgress({port:upstream.port,credential:providerKey,ca:cert,idleMs:1800,onIdle:() => idleTimeouts++});
    const decisionEgress = createFixtureEgress({port:upstream.port,credential:decisionCredential,ca:cert,systemOne:true});
    const peer = createQualificationPeer(child, async (op,input) => {
      if (op !== "upstream" && op !== "system-one") return {status:403,body:null};
      const result = op === "system-one" ? await decisionEgress("POST",systemOneRoute,input) : await egress("POST",chatRoute,input);
      let raw = "";
      for await (const chunk of result.body) raw += chunk;
      return {status:200,body:JSON.parse(raw)};
    }, (op,input,signal) => {
      if (op !== "upstream") throw new Error("Unexpected egress stream");
      return egress("POST",chatRoute,input,signal);
    });
    const privateCall = peer.call;
    const ready = new Promise((resolve,reject) => {
      child.on("message",message => {
        if (message.type === "ready") resolve(message);
        if (message.type === "failed") reject(new Error(message.stage));
      });
      child.once("exit",() => reject(new Error("namespace process exited during setup")));
      child.once("error",reject);
    });
    child.stderr.resume();
    const ns = await Promise.race([ready,pause(13000,undefined,{ref:false}).then(() => {throw new Error("namespace startup timeout");})]);
    stage = "loopback ingress and scoped usage";
    assert.notEqual(await readlink("/proc/self/ns/net"),ns.namespace,"separate network namespaces");
    await assert.rejects(requestLoopbackJson(upstream.url+chatRoute,{method:"POST",body:completion}),
      error => error.code === "DEPTH_ZERO_SELF_SIGNED_CERT", "unknown synthetic certificate must be rejected");
    assert.equal(upstreamCalls,0);
    front = await listen(createGoModelBoundary({
      inferenceToken, deskToken, attribution:target, deskProject:target.project, model:completion.model,
      infer: (input,signal) => input.body.stream ? peer.stream("infer",input,signal) : privateCall("infer",input),
      readUsage: days => privateCall("reader-usage",days),
      decision:{token:decisionToken,invoke:input => privateCall("decide",input)},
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
    const seedStarted = new Date().toISOString().slice(0,10);
    const traffic = await call(front.url,"/v1/chat/completions",{method:"POST",token:inferenceToken,headers:spoof,body:completion});
    const seedFinished = new Date().toISOString().slice(0,10);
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
      ["/usage?days=1","GET",inferenceToken],["/usage?days=7","GET",decisionToken],
      ["/usage?days=1&user_path="+betaScope,"GET",deskToken],["/usage?days=0","GET",deskToken],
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
    const usageWindows = {};
    for (const days of [1,7,30]) {
      const startRead = new Date().toISOString().slice(0,10);
      const result = await call(front.url,`/usage?days=${days}`,{token:deskToken,headers:spoof});
      const finishRead = new Date().toISOString().slice(0,10);
      assert.equal(result.status,200);
      const {end_date, total_requests} = result.body;
      assert.ok([startRead,finishRead].includes(end_date));
      const start_date = new Date(Date.parse(end_date) - (days - 1) * 86_400_000).toISOString().slice(0,10);
      // If the seed itself straddled midnight its storage date can be either day.
      if (start_date <= seedStarted) assert.equal(total_requests,1);
      else if (start_date > seedFinished) assert.equal(total_requests,0);
      else assert.ok(total_requests === 0 || total_requests === 1);
      assert.deepEqual(result.body,{
        scope:alphaScope,start_date,end_date,total_requests,
        total_input_tokens:7*total_requests,total_output_tokens:3*total_requests,total_tokens:10*total_requests,
        uncached_input_tokens:7*total_requests,cached_input_tokens:0,cache_write_input_tokens:0,
        total_cost:null,total_billed_cost:null,
      });
      usageWindows[days] = result.body;
    }
    for (const publicReply of [alpha,traffic,usageWindows]) {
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
    assert.equal(await privateCall("placeholder-observed"),true,"actual outbound placeholder/header contract");
    stage = "error and redirect controls";
    for (const scenario of ["redirect","error","echo"]) {
      const result = await call(front.url,chatRoute,{method:"POST",token:inferenceToken,
        body:{...completion,messages:[{role:"user",content:scenario}]}});
      assert.equal(result.status,502);
      assert.ok(!JSON.stringify(result).includes(providerKey));
    }
    assert.equal(redirectHits,0);
    async function streamCase(scenario) {
      const response = await openLoopback(front.url+chatRoute,{
        method:"POST",headers:{Authorization:allowedHeader(inferenceToken),"Content-Type":"application/json"},
        body:{...completion,stream:true,messages:[{role:"user",content:scenario}]},
      });
      assert.equal(response.statusCode,200,scenario);
      const it = response[Symbol.asyncIterator]();
      const first = await it.next();
      assert.match(first.value.toString(),/first-fixture-token/);
      assert.ok(!first.value.toString().includes(providerKey));
      return {response,it};
    }
    stage = "incremental first frame";
    const complete = await streamCase("stream-ok");
    stage = "incremental tail";
    release(); // Upstream cannot send the tail until the client has seen the first frame.
    let tail = "";
    for (let next = await complete.it.next(); !next.done; next = await complete.it.next()) tail += next.value;
    assert.match(tail,/second-fixture-token/);
    assert.match(tail,/\[DONE\]/);
    assert.ok(!tail.includes(providerKey));
    stage = "upstream idle stall";
    const idleBefore = idleTimeouts;
    const stalled = await streamCase("stream-stall");
    async function readTail(it) {
      let rest = "";
      for (let next = await it.next(); !next.done; next = await it.next()) rest += next.value;
      return rest;
    }
    const stallTail = await readTail(stalled.it);
    assert.match(stallTail,/stream_incomplete/);
    assert.ok(!stallTail.includes(providerKey));
    await retry(() => closedStreams.has("stream-stall"));
    assert.equal(idleTimeouts,idleBefore+1,"relay idle timer fired");
    stage = "client abort";
    const abortIdleBefore = idleTimeouts;
    const aborted = await streamCase("stream-abort");
    aborted.response.destroy();
    await retry(() => closedStreams.has("stream-abort"));
    assert.equal(idleTimeouts,abortIdleBefore,"client abort closed provider before idle deadline");
    stage = "stream credential echo";
    const echoed = await streamCase("stream-echo");
    releaseReflectedFrame();
    const echoTail = await readTail(echoed.it);
    assert.match(echoTail,/stream_incomplete/);
    assert.ok(!echoTail.includes(providerKey));
    stage = "native decision route";
    for (const [path,token] of [
      [decisionsRoute,deskToken],[decisionsRoute,inferenceToken],[chatRoute,decisionToken],
      [systemOneRoute,decisionToken],["/v1/usage",decisionToken],["/usage",decisionToken],
      ["/admin/auth-keys",decisionToken],[decisionsRoute+"?scope=/",decisionToken],
    ]) {
      assert.equal((await call(front.url,path,{method:path.includes("usage") ? "GET" : "POST",
        token,headers:spoof})).status,403,path);
    }
    assert.equal(await privateCall("decision-key-controls"),true,"managed key model and admin restrictions");
    assert.equal(decisionCalls.length,0);
    const requestDecision = body => call(front.url,decisionsRoute,{method:"POST",token:decisionToken,headers:spoof,body});
    const decision = await requestDecision(decisionBody);
    assert.equal(decision.status,200);
    assert.deepEqual(decisionCalls[0],{model:decisionModel,state:decisionBody.input,
      questions:{urgent:{type:"noul",instructions:"Is this urgent?"}}});
    assert.equal(decision.body.model,decisionModel);
    assert.deepEqual(decision.body.answers,[{name:"urgent",type:"predicate",probability:0.75}]);
    assert.equal(decision.body.usage.total_tokens,12);
    assert.equal(await privateCall("decision-observed"),true);
    const decisionLabels = await retry(async () => {
      const result = await privateCall("decision-labels");
      return result.body?.length && result.body.map(row => row.label).sort();
    });
    assert.deepEqual(decisionLabels,["project:fixture-alpha","provider:opencode-decisions","role:decision-router","vmodel:shepherd/decision"]);
    assert.ok(!JSON.stringify(decision).includes(decisionCredential));
    const refused = await requestDecision({...decisionBody,input:"Synthetic upstream failure."});
    assert.equal(refused.status,502);
    assert.deepEqual(refused.body,{error:"decision unavailable"});
    assert.ok(!JSON.stringify(refused).includes(decisionCredential));
    assert.equal(decisionCalls.length,2);
    // Check the exact limitation of an operator-owned unprivileged namespace.
    // No backend request is made here. This tests namespace authority only.
    const joinCheck = spawnSync("/usr/bin/nsenter",["--target",String(ns.pid),"--user","--net","--","readlink","/proc/self/ns/net"],{timeout:2500,encoding:"utf8"});
    const sameUidJoin = joinCheck.status === 0 && joinCheck.stdout.trim() === ns.namespace;
    // This kernel result does not establish a process/credential isolation
    // boundary for a same-UID caller with other local capabilities.
    const joinResult = sameUidJoin ? "joined" : /permission denied|operation not permitted/i.test(joinCheck.stderr)
      ? "kernel denied" : joinCheck.error?.code ?? "unavailable";
    evidence = {
      distinctNamespace:true,hostAddressesChecked:addresses.size,hostTcpBackendReachable:false,hostTcpPrivateEgressReachable:false,
      publicIngress:"127.0.0.1",disallowedRequests:denied.length,fixtureUpstreamCalls:upstreamCalls,syntheticHttpsEgress:tlsObserved,untrustedFixtureCertificateRejected:true,
      deskScope:alpha.body.scope,deskRequests:alpha.body.requests,otherProjectRequests:beta.body.usage.total_requests,usageWindows,
      inferredLabels:labelNames,stockUnboundUsageCallerScope:stockChoice.body.user_path,stockUnboundUsageDefaultScope:"/",
      stockReadKeyAdminStatus:403,sameUidJoin,joinResult,serviceStartedInDisposableNamespace:true,
      placeholderAuthVerified:true,redirectRejected:true,credentialEchoAndErrorsRejected:true,streamCredentialEchoRejected:true,
      decisionSystemOnePath:systemOneUpstreamPath,decisionModel:decision.body.model,decisionPredicateProbability:decision.body.answers[0].probability,
      decisionScopedLabels:decisionLabels,decisionKeyCrossUseDenied:true,decisionUpstreamFailureSanitized:true,
      incrementalStream:true,clientAbortClosedUpstream:true,idleStallClosedUpstream:true,
    };
  } catch (error) {
    throw new Error(stage + ": " + error.message + " (started: " + [...startedStreams].join(",") + "; closed: " + [...closedStreams].join(",") + "; idle: " + idleTimeouts + ")");
  } finally {
    stage = "namespace teardown";
    try {
      forcedTeardown = await stop();
    } finally {
      process.removeListener("SIGTERM",terminate);
    }
  }
  // After the confirmed stop, include SQLite/WAL and other gateway files
  // in the custody check. The relay credential was never in the child's env.
  for (const entry of await readdir(run,{recursive:true,withFileTypes:true})) {
    if (entry.isFile()) {
      const bytes = await readFile(join(entry.parentPath,entry.name));
      assert.ok(!bytes.includes(providerKey) && !bytes.includes(decisionCredential),"relay credential in persisted fixture state");
    }
  }
  return { ...evidence, processTreeExitConfirmed:true, forcedTeardown, persistedCredentialAbsent:true };
}

if (process.argv[2] === "inner") {
  await inner(process.argv[3],process.argv[4],process.env.FIXTURE_PROVIDER,process.env.FIXTURE_DECISION_PROVIDER,process.env.FIXTURE_MASTER);
} else {
  await host(process.argv[2]);
}
