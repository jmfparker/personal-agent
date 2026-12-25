import { groqRequest } from "./runtime.js";

const REPO = "jmfparker/personal-agent";
const GH_API = "https://api.github.com";
const MODEL = "openai/gpt-oss-20b";
const ALLOWED_FILES = new Set(["runtime.js","runtime.test.js","app-builder.js","devtools.js","worker.js","README.md","wrangler.jsonc",".github/workflows/main.yml",".github/workflows/deploy.yml"]);
const json = (data,status=200) => Response.json(data,{status,headers:{"cache-control":"no-store"}});
const b64 = value => btoa(String.fromCharCode(...new TextEncoder().encode(value)));
const unb64 = value => new TextDecoder().decode(Uint8Array.from(atob(value.replace(/\s/g,"")),c=>c.charCodeAt(0)));

async function gh(env,path,init={}) {
  if(!env.GITHUB_TOKEN) throw new Error("GitHub is not connected. Configure the GITHUB_TOKEN Worker secret with Actions, Contents, and Pull Requests permissions.");
  const response=await fetch(GH_API+path,{...init,headers:{"Authorization":"Bearer "+env.GITHUB_TOKEN,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","User-Agent":"Aster-DevTools",...(init.headers||{})}});
  const data=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error("GitHub API "+response.status+": "+String(data.message||"request failed").slice(0,240));
  return data;
}
async function groq(env,messages,maxTokens=2500,operation="devtools") {
  const response=await groqRequest(env,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({model:MODEL,messages,temperature:0.1,max_completion_tokens:maxTokens,response_format:{type:"json_object"}})},{operation});
  const data=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error("AI code generation failed (HTTP "+response.status+").");
  const choice=data.choices?.[0];
  if(!choice?.message?.content||choice.finish_reason==="length") throw new Error("Aster's code response was empty or truncated. Narrow the request.");
  try{return JSON.parse(choice.message.content.replace(/^\s*```json\s*/i,"").replace(/\s*```$/,""));}
  catch{throw new Error("Aster returned invalid JSON. No code was executed or saved.");}
}
async function activity(env,type,summary,extra={}) {
  try{const key="ops:activity",items=await env.ASTER_MEMORY.get(key,"json")||[];items.push({id:crypto.randomUUID(),at:new Date().toISOString(),type,summary,...extra});await env.ASTER_MEMORY.put(key,JSON.stringify(items.slice(-150)),{expirationTtl:2592000});}catch{}
}
async function readSource(env,path) {
  const data=await gh(env,"/repos/"+REPO+"/contents/"+path.split("/").map(encodeURIComponent).join("/")+"?ref=main");
  if(data.encoding!=="base64"||!data.content) throw new Error("Could not read source file: "+path);
  return {path,sha:data.sha,content:unb64(data.content)};
}
async function createPullRequest(env,changes,instruction) {
  const base=await gh(env,"/repos/"+REPO+"/git/ref/heads/main");
  const branch="aster/self-improve-"+crypto.randomUUID().slice(0,8);
  await gh(env,"/repos/"+REPO+"/git/refs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ref:"refs/heads/"+branch,sha:base.object.sha})});
  const treeItems=[];
  for(const file of changes){
    const blob=await gh(env,"/repos/"+REPO+"/git/blobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({content:file.content,encoding:"utf-8"})});
    treeItems.push({path:file.path,mode:"100644",type:"blob",sha:blob.sha});
  }
  const tree=await gh(env,"/repos/"+REPO+"/git/trees",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({base_tree:base.object.sha,tree:treeItems})});
  const commit=await gh(env,"/repos/"+REPO+"/git/commits",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({message:"Aster: proposed self-improvement",tree:tree.sha,parents:[base.object.sha]})});
  await gh(env,"/repos/"+REPO+"/git/refs/heads/"+branch,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({sha:commit.sha})});
  const pr=await gh(env,"/repos/"+REPO+"/pulls",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:"Aster self-improvement: "+instruction.slice(0,75),head:branch,base:"main",body:"## Proposed Aster source change\n\n"+instruction+"\n\n### Changed files\n"+changes.map(f=>"- `"+f.path+"`").join("\n")+"\n\n**Safety:** This is a proposal only. CI must pass and the owner must explicitly approve merging. Production is not changed by opening this PR."})});
  const record={number:pr.number,url:pr.html_url,branch,commit:commit.sha,files:changes.map(f=>f.path),createdAt:new Date().toISOString(),status:"awaiting_checks"};
  await env.ASTER_MEMORY.put("dev:pr:"+pr.number,JSON.stringify(record),{expirationTtl:2592000});
  await activity(env,"self_improvement_proposed","Created a source-code proposal PR #"+pr.number,{pr:pr.html_url,files:record.files});
  return record;
}

export async function handlePythonCallback(request,env) {
  try{
    const body=await request.json();
    const id=String(body.requestId||"");
    if(!/^[a-f0-9-]{36}$/.test(id)) return json({error:"Invalid request."},400);
    const key="dev:python:"+id,job=await env.ASTER_MEMORY.get(key,"json");
    const token=(request.headers.get("Authorization")||"").replace(/^Bearer\s+/i,"");
    if(!job||!job.callbackToken||token!==job.callbackToken) return json({error:"Callback not authorized."},401);
    const output=typeof body.output==="string"?body.output.slice(0,16000):"";
    const result={...job,status:"completed",completedAt:new Date().toISOString(),output,exitCode:Number.isInteger(body.exitCode)?body.exitCode:1,timedOut:!!body.timedOut,callbackToken:null};
    await env.ASTER_MEMORY.put(key,JSON.stringify(result),{expirationTtl:86400});
    await activity(env,"python_execution",result.exitCode===0?"Python sandbox run completed":"Python sandbox run finished with an error",{requestId:id,exitCode:result.exitCode});
    return json({ok:true});
  }catch{return json({error:"Invalid callback."},400);}
}

export async function handleDevTools(request,env,url) {
  if(!env.ASTER_MEMORY) return json({error:"Aster storage is unavailable."},503);
  const path=url.pathname;
  if(path==="/dev"&&request.method==="GET") return new Response(DEV_PAGE,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
  if(path==="/dev/python/run"&&request.method==="POST"){
    try{
      if(!env.GITHUB_TOKEN) return json({error:"Python sandbox needs the GITHUB_TOKEN Worker secret with Actions: write permission."},503);
      const body=await request.json();
      const hourKey="dev:python:hour:"+new Date().toISOString().slice(0,13);
      const hourlyRuns=Number(await env.ASTER_MEMORY.get(hourKey)||"0");
      if(hourlyRuns>=3)return json({error:"Python sandbox limit reached: three runs per hour. Try again after the hour resets."},429);
      await env.ASTER_MEMORY.put(hourKey,String(hourlyRuns+1),{expirationTtl:7200});
      const prompt=String(body.prompt||"").trim().slice(0,2500);
      const suppliedCode=String(body.code||"");
      if((!prompt&&!suppliedCode)||suppliedCode.length>18000) return json({error:"Enter a Python task or code sample (maximum 18,000 characters)."},400);
      let code=suppliedCode;
      if(prompt){
        const generated=await groq(env,[{role:"system",content:"Write a single self-contained Python 3.12 script for the user's task. Use only the Python standard library, numpy, and pandas. No network access, subprocesses, filesystem access outside /tmp, credentials, or attempts to escape the sandbox. Print the useful result to stdout. Return JSON {code:string, explanation:string}. Do not use markdown fences."},{role:"user",content:prompt}],2200,"python_code_generation");
        code=String(generated.code||"");
        if(!code||code.length>18000) return json({error:"Generated Python code was empty or too large."},502);
      }
      const id=crypto.randomUUID(),callbackToken=crypto.randomUUID()+crypto.randomUUID();
      const job={requestId:id,status:"queued",createdAt:new Date().toISOString(),callbackToken,code,explanation:prompt||"User-supplied Python script"};
      await env.ASTER_MEMORY.put("dev:python:"+id,JSON.stringify(job),{expirationTtl:86400});
      const dispatch=await fetch(GH_API+"/repos/"+REPO+"/actions/workflows/python-sandbox.yml/dispatches",{method:"POST",headers:{"Authorization":"Bearer "+env.GITHUB_TOKEN,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json","User-Agent":"Aster-Python-Sandbox"},body:JSON.stringify({ref:"main",inputs:{request_id:id,script_b64:b64(code),callback_token:callbackToken}})});
      if(!dispatch.ok){const detail=await dispatch.text();await env.ASTER_MEMORY.delete("dev:python:"+id);throw new Error("Could not start the isolated Python runner (GitHub HTTP "+dispatch.status+"): "+detail.slice(0,250));}
      await activity(env,"python_started","Started isolated Python execution",{requestId:id});
      return json({ok:true,requestId:id,explanation:prompt?"Aster generated a Python script and queued it in the isolated runner.":"Python script queued in the isolated runner.",code},202);
    }catch(error){return json({error:String(error.message||"Could not start Python execution.").slice(0,500)},502);}
  }
  const pythonStatus=path.match(/^\/dev\/python\/([a-f0-9-]{36})$/);
  if(pythonStatus&&request.method==="GET"){
    const job=await env.ASTER_MEMORY.get("dev:python:"+pythonStatus[1],"json");
    if(!job)return json({error:"Python run not found or expired."},404);
    const {callbackToken,...safe}=job;return json({job:safe});
  }
  if(path==="/dev/propose"&&request.method==="POST"){
    try{
      const body=await request.json(),instruction=String(body.instruction||"").trim().slice(0,2200);
      const paths=Array.isArray(body.paths)?body.paths.filter(p=>ALLOWED_FILES.has(p)):["runtime.js","runtime.test.js"];
      const unique=[...new Set(paths)].slice(0,2);
      const symbol=String(body.symbol||"").trim().slice(0,100);
      if(instruction.length<12)return json({error:"Describe the improvement in at least 12 characters."},400);
      if(!unique.length)return json({error:"Choose up to two supported source files."},400);
      if(unique.includes("worker.js")&&!symbol)return json({error:"When editing worker.js, provide a specific function or code symbol to target."},400);
      const sources=await Promise.all(unique.map(p=>readSource(env,p)));
      if(sources.some(f=>f.path!=="worker.js"&&f.content.length>18000))return json({error:"One selected file is too large for a safe one-pass edit. Select a smaller module."},413);
      const modelSources=sources.map(f=>{
        if(f.path!=="worker.js")return f;
        const at=f.content.indexOf(symbol);
        if(at<0)throw new Error("The requested symbol was not found in worker.js.");
        return {path:f.path,mode:"exact_patch",content:f.content.slice(Math.max(0,at-4000),Math.min(f.content.length,at+10000))};
      });
      const generated=await groq(env,[
        {role:"system",content:"You are Aster's cautious self-maintenance engineer. Propose a focused source-code improvement. Return JSON {files:[...],summary:string}. For ordinary files, each entry is {path,content} with complete replacement text. For worker.js, return {path,find,replace}; find must be a short exact unique substring from the supplied context and replace is its replacement. Preserve unrelated behavior. Add or update tests when appropriate. Never introduce secrets, external side effects, hidden telemetry, automatic deployment, or safety bypasses. Do not alter authentication or production secrets. The result will be committed to a separate branch and opened as a pull request; it will not deploy automatically."},
        {role:"user",content:"Improvement request:\n"+instruction+"\n\nCurrent source files:\n"+JSON.stringify(modelSources.map(({path,mode,content})=>({path,mode,content})))}
      ],7000,"self_improvement");
      if(!Array.isArray(generated.files)||!generated.files.length||generated.files.length>2)throw new Error("The proposed file set was invalid.");
      const changes=generated.files.map(f=>{
        const path=String(f.path||"");
        if(path==="worker.js"){
          const source=sources.find(x=>x.path===path),find=String(f.find||""),replace=String(f.replace||"");
          if(!source||!find||find.length>7000||replace.length>10000||!modelSources.find(x=>x.path===path).content.includes(find)||source.content.split(find).length!==2)throw new Error("The worker.js patch was not an exact unique match. Nothing was committed.");
          return {path,content:source.content.replace(find,replace)};
        }
        return {path,content:String(f.content||"")};
      });
      for(const f of changes){
        if(!unique.includes(f.path)||!f.content||f.content.length>145000||/(?:gh[pousr]_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)/.test(f.content))throw new Error("A proposed file failed path, size, or secret validation. Nothing was committed.");
      }
      const pr=await createPullRequest(env,changes,instruction);
      return json({ok:true,proposal:pr,summary:String(generated.summary||"Source changes proposed.")},201);
    }catch(error){return json({error:String(error.message||"Could not prepare a source change.").slice(0,500)},502);}
  }
  const prMatch=path.match(/^\/dev\/pulls\/(\d+)$/);
  if(prMatch&&request.method==="GET"){
    try{
      const number=Number(prMatch[1]),pr=await gh(env,"/repos/"+REPO+"/pulls/"+number),checks=await gh(env,"/repos/"+REPO+"/commits/"+pr.head.sha+"/check-runs");
      return json({pullRequest:{number:pr.number,url:pr.html_url,state:pr.state,merged:pr.merged,headSha:pr.head.sha,checks:(checks.check_runs||[]).map(c=>({name:c.name,status:c.status,conclusion:c.conclusion}))}});
    }catch(e){return json({error:e.message},502);}
  }
  if(path==="/dev/merge"&&request.method==="POST"){
    try{
      const body=await request.json(),number=Number(body.number);
      if(body.confirm!==true||!Number.isInteger(number)||number<1)return json({error:"Explicit merge confirmation and a valid PR number are required."},400);
      const pr=await gh(env,"/repos/"+REPO+"/pulls/"+number);
      if(pr.state!=="open"||pr.base.ref!=="main"||!String(pr.head.ref).startsWith("aster/self-improve-"))return json({error:"Only an open Aster self-improvement PR targeting main can be merged here."},409);
      const checks=await gh(env,"/repos/"+REPO+"/commits/"+pr.head.sha+"/check-runs");
      const runs=checks.check_runs||[];
      if(!runs.length||runs.some(c=>c.status!=="completed"||c.conclusion!=="success"))return json({error:"Merge blocked: all CI checks must finish successfully first.",checks:runs.map(c=>({name:c.name,status:c.status,conclusion:c.conclusion}))},409);
      const merged=await gh(env,"/repos/"+REPO+"/pulls/"+number+"/merge",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({commit_title:"Aster self-improvement #"+number,merge_method:"squash"})});
      if(!merged.merged)throw new Error("GitHub did not confirm the merge.");
      await activity(env,"self_improvement_merged","Merged Aster self-improvement PR #"+number+"; production deployment workflow will run.",{pr:pr.html_url,mergeSha:merged.sha});
      return json({ok:true,mergeSha:merged.sha,message:"Merged. The production deployment workflow should now deploy this commit."});
    }catch(error){return json({error:String(error.message||"Could not merge the proposal.").slice(0,500)},502);}
  }
  if(path==="/dev/rollback"&&request.method==="POST"){
    try{
      const body=await request.json(),sha=String(body.sha||"").trim();
      if(body.confirm!==true||!/^[a-f0-9]{40}$/i.test(sha))return json({error:"Enter a full 40-character commit SHA and explicitly confirm rollback."},400);
      if(!env.GITHUB_TOKEN)return json({error:"GitHub is not connected."},503);
      const response=await fetch(GH_API+"/repos/"+REPO+"/actions/workflows/rollback.yml/dispatches",{method:"POST",headers:{"Authorization":"Bearer "+env.GITHUB_TOKEN,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json"},body:JSON.stringify({ref:"main",inputs:{target_sha:sha}})});
      if(!response.ok)throw new Error("Rollback workflow could not be started (HTTP "+response.status+").");
      await activity(env,"rollback_started","Started an explicit rollback for commit "+sha,{targetSha:sha});
      return json({ok:true,message:"Rollback workflow started. It will revert the selected commit and redeploy if the revert is clean."},202);
    }catch(error){return json({error:String(error.message||"Could not start rollback.").slice(0,400)},502);}
  }
  return json({error:"Not found."},404);
}

export const DEV_PAGE = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101820"><title>Aster Dev Lab</title><style>
:root{color-scheme:dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0b1118;color:#edf2f7}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top,#19333b,#0b1118 60%);min-height:100vh;padding:22px}main{max-width:850px;margin:auto}.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}h1{font-size:24px;margin:8px 0}h2{font-size:18px;margin:0 0 8px}p,.muted{color:#9fb0bd;font-size:13px;line-height:1.5}.panel{background:#13212c;border:1px solid #344a58;border-radius:18px;padding:18px;margin:16px 0;box-shadow:0 14px 40px #0003}textarea,input{width:100%;border:1px solid #344958;border-radius:10px;background:#0c1720;color:#f2f7fa;padding:12px;font:14px/1.5 ui-monospace,monospace}textarea{min-height:150px;resize:vertical}input{margin:8px 0}button{border:1px solid #52716f;border-radius:10px;background:#1d4846;color:#d8fff4;padding:11px 15px;font-weight:700;margin-top:10px}button:disabled{opacity:.5}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#08121a;border-radius:10px;padding:12px;max-height:360px;overflow:auto;color:#cce4dc;font-size:12px}.row{display:flex;gap:10px;flex-wrap:wrap}.row button{flex:1}.status{font-size:12px;color:#a9d9ca;min-height:18px;margin-top:8px}a{color:#a8d9d0}label{display:block;margin:12px 0 6px;font-size:13px;color:#c7d5dd}.warn{color:#f2c98d}.small{font-size:11px}
</style></head><body><main><div class="top"><div><h1>🛠️ Aster Dev Lab</h1><div class="muted">Python sandbox · self-improvement · tests · deployment safety</div></div><a href="/">← Back to chat</a></div>
<section class="panel"><h2>Python execution sandbox</h2><p>Aster can write a script from a task or run code you provide. Execution happens in a temporary container with no network, no production secrets, a read-only filesystem, CPU/memory limits and a 25-second timeout. Approved packages: NumPy and pandas.</p><label for="pythonTask">Tell Aster what to calculate or automate</label><textarea id="pythonTask" placeholder="Example: Use pandas to analyze this small dataset: ..."></textarea><div class="row"><button id="generateRun">Generate Python and run</button></div><label for="pythonCodeInput">Or paste a Python script you already have</label><textarea id="pythonCodeInput" placeholder="print(1 + 1)"></textarea><button id="runCode">Run supplied Python code</button><div class="status" id="pythonStatus"></div><h3 class="small">Generated code</h3><pre id="pythonCode">No code generated yet.</pre><h3 class="small">Execution output</h3><pre id="pythonOutput">No run yet.</pre></section>
<section class="panel"><h2>Improve Aster's own source code</h2><p>Aster creates a separate GitHub pull request. The live Worker is not changed. CI must pass before the merge button becomes available.</p><label for="improveRequest">Describe the improvement</label><textarea id="improveRequest" placeholder="Example: Add a regression test for retry-after HTTP dates and improve the parser."></textarea><label for="sourceFiles">Source files (maximum two; comma-separated)</label><input id="sourceFiles" value="runtime.js, runtime.test.js"><label for="workerSymbol">Target symbol in worker.js (only when selecting worker.js)</label><input id="workerSymbol" placeholder="e.g. runNbaResearch or a function name"><button id="propose">Create reviewed code proposal</button><div class="status" id="proposalStatus"></div><pre id="proposalOutput">No proposal yet.</pre><label for="prNumber">Pull request number</label><input id="prNumber" inputmode="numeric" placeholder="e.g. 123"><div class="row"><button id="checkPr">Check tests</button><button id="mergePr">Merge & deploy (requires confirmation)</button></div><div class="status" id="prStatus"></div></section>
<section class="panel"><h2>Rollback a production change</h2><p class="warn">Rollback creates a Git revert commit and redeploys. It does not erase history. Use the full SHA of the change you want to undo.</p><label for="rollbackSha">Commit SHA</label><input id="rollbackSha" placeholder="40-character commit SHA"><button id="rollback">Start rollback</button><div class="status" id="rollbackStatus"></div></section></main>
<script>
(()=>{const token=sessionStorage.getItem("aster_access")||"";const $=id=>document.getElementById(id);async function api(path,body){const r=await fetch(path,{method:body?"POST":"GET",headers:{"Authorization":"Bearer "+token,...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined,cache:"no-store"});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Request failed (HTTP "+r.status+")");return d;}
$("runCode").onclick=async()=>{const code=$("pythonCodeInput").value;if(!code.trim())return;$("runCode").disabled=true;$("pythonStatus").textContent="Starting isolated Python execution…";$("pythonOutput").textContent="Waiting for runner…";try{const started=await api("/dev/python/run",{code});$("pythonCode").textContent=code;let job;for(let i=0;i<70;i++){await new Promise(r=>setTimeout(r,2500));job=(await api("/dev/python/"+started.requestId)).job;if(job.status==="completed")break;}if(job?.status!=="completed")throw new Error("The runner has not reported back yet. Refresh and check again.");$("pythonOutput").textContent=job.output+"\\n\\nExit code: "+job.exitCode+(job.timedOut?" (timed out)":"");$("pythonStatus").textContent=job.exitCode===0?"Execution completed.":"Execution finished with an error; inspect the output.";}catch(e){$("pythonStatus").textContent=e.message;}finally{$("runCode").disabled=false;}};\n$("generateRun").onclick=async()=>{const prompt=$("pythonTask").value.trim();if(!prompt)return;$("generateRun").disabled=true;$("pythonStatus").textContent="Aster is writing Python and starting the isolated runner…";$("pythonOutput").textContent="Waiting for runner…";try{const started=await api("/dev/python/run",{prompt});$("pythonCode").textContent=started.code||"Code generated.";let job;for(let i=0;i<70;i++){await new Promise(r=>setTimeout(r,2500));job=(await api("/dev/python/"+started.requestId)).job;if(job.status==="completed")break;}if(job?.status!=="completed")throw new Error("The runner has not reported back yet. Refresh this page and check the run again.");$("pythonOutput").textContent=job.output+"\n\nExit code: "+job.exitCode+ (job.timedOut?" (timed out)":"");$("pythonStatus").textContent=job.exitCode===0?"Execution completed.":"Execution finished with an error; inspect the output.";}catch(e){$("pythonStatus").textContent=e.message;}finally{$("generateRun").disabled=false;}};
$("propose").onclick=async()=>{const instruction=$("improveRequest").value.trim(),paths=$("sourceFiles").value.split(",").map(x=>x.trim()).filter(Boolean);if(!instruction)return;$("propose").disabled=true;$("proposalStatus").textContent="Reading source and preparing a separate branch…";try{const d=await api("/dev/propose",{instruction,paths,symbol:$("#workerSymbol").value.trim()});$("proposalOutput").textContent=JSON.stringify(d,null,2);$("prNumber").value=d.proposal.number;$("proposalStatus").textContent="Proposal opened. Review the pull request and wait for CI."; }catch(e){$("proposalStatus").textContent=e.message;}finally{$("propose").disabled=false;}};
$("checkPr").onclick=async()=>{try{const d=await api("/dev/pulls/"+$("prNumber").value);$("proposalOutput").textContent=JSON.stringify(d,null,2);$("prStatus").textContent=d.pullRequest.checks.map(c=>c.name+": "+c.status+" / "+c.conclusion).join("\n");}catch(e){$("prStatus").textContent=e.message;}};
$("mergePr").onclick=async()=>{const n=Number($("prNumber").value);if(!n||!confirm("Merge this Aster source change into production? CI must have passed. This will trigger a Cloudflare deployment."))return;try{const d=await api("/dev/merge",{number:n,confirm:true});$("prStatus").textContent=d.message+" Commit: "+d.mergeSha;}catch(e){$("prStatus").textContent=e.message;}};
$("rollback").onclick=async()=>{const sha=$("rollbackSha").value.trim();if(!confirm("Revert commit "+sha+" and redeploy production?"))return;try{const d=await api("/dev/rollback",{sha,confirm:true});$("rollbackStatus").textContent=d.message;}catch(e){$("rollbackStatus").textContent=e.message;}};
if(!token){$("pythonStatus").textContent="Your Aster login session was not found. Return to chat and unlock Aster first.";}
})();
</script></body></html>`;
