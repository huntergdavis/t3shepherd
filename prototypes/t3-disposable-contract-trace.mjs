// Disposable native T3 trace: isolated base dir, loopback ephemeral port, synthetic ids, no live service/credentials.
import {execFile,spawn} from 'node:child_process'; import {createServer} from 'node:net'; import {promisify} from 'node:util'; import {setTimeout as delay} from 'node:timers/promises'; import {join} from 'node:path'; import {mkdtempSync,rmSync} from 'node:fs'; import {tmpdir} from 'node:os';
const bin=process.argv[2], root=mkdtempSync(join(process.argv[3],'t3-trace-')), base=join(root,'state');
const env={PATH:'/usr/bin:/bin',XDG_CONFIG_HOME:join(root,'config'),XDG_DATA_HOME:join(root,'data'),XDG_STATE_HOME:join(root,'xs'),XDG_CACHE_HOME:join(root,'cache'),XDG_RUNTIME_DIR:root,HOME:root};
const l=createServer(); await new Promise(r=>l.listen(0,'127.0.0.1',r)); const port=l.address().port; await new Promise(r=>l.close(r));
const {stdout}=await promisify(execFile)(bin,['auth','session','issue','--base-dir',base,'--scope','orchestration:operate','--scope','orchestration:read','--ttl','5m','--token-only'],{cwd:root,env,timeout:30000});
const token=stdout.trim(); const p=spawn(bin,['serve','--base-dir',base,'--host','127.0.0.1','--port',String(port),'--no-browser'],{cwd:root,env,stdio:'ignore'}); const exited=new Promise(r=>p.once('exit',r));
const origin='http://127.0.0.1:'+port; const out={};
try {
 let d; for(let i=0;i<200&&!d;i++){try{const r=await fetch(origin+'/.well-known/t3/environment',{signal:AbortSignal.timeout(500)}); if(r.ok) d=await r.json();}catch{} if(!d) await delay(125);}
 out.environmentId=!!d?.environmentId;
 const t=await fetch(origin+'/api/auth/websocket-ticket/rpc',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-t3-orchestration-protocol':'2'},body:'{}'}); out.ticketStatus=t.status;
 const {ticket}=await t.json(); const ws=new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2`);
 await new Promise((a,b)=>{ws.onopen=a;ws.onerror=()=>b(Error('ws'));}); const frames=[]; ws.onmessage=e=>{for(const f of [JSON.parse(e.data)].flat()) if(f?._tag==='Exit') frames.push([String(f.requestId),f.exit?._tag,JSON.stringify(f.exit).slice(0,300)]);};
 const cmd={type:'runtime-request.respond',commandId:'synthetic-cmd-1',threadId:'synthetic-absent-thread',requestId:'synthetic-absent-request',decision:'accept'};
 for(const id of ['a','b']) ws.send(JSON.stringify({_tag:'Request',id,tag:'orchestration.dispatchCommand',payload:cmd,headers:[]}));
 await delay(2500); out.frames=frames; ws.close();
} finally { p.kill('SIGTERM'); const w=setTimeout(()=>p.kill('SIGKILL'),5000); await exited; clearTimeout(w); rmSync(root,{recursive:true,force:true}); }
console.log(JSON.stringify(out,null,1));
