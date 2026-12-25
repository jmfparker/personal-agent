import { groqRequest } from "./runtime.js";
const MODEL = "openai/gpt-oss-20b";
const GH_API = "https://api.github.com";
const json = (data, status=200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const slugify = value => String(value || "aster-app").toLowerCase().replace(/[^a-z0-9-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,45) || "aster-app";
async function gh(env, path, init={}) {
  const response = await fetch(GH_API + path, {
    ...init,
    headers: {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Aster-App-Builder",
      ...(init.headers || {})
    }
  });
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error("GitHub API " + response.status + ": " + (data.message || "request failed"));
  return data;
}
async function groq(env, messages, maxTokens=1800, operation="app_builder") {
  const response = await groqRequest(env, {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({model:MODEL,messages,temperature:0.1,max_completion_tokens:maxTokens,response_format:{type:"json_object"}})
  }, {operation});
  const data=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(response.status===429?"Groq usage limit reached or Aster's safety budget is exhausted.":"AI request failed (HTTP "+response.status+").");
  const choice=data.choices?.[0];
  if(!choice?.message?.content) throw new Error("Groq returned an empty app-building response. Try again with a smaller first version.");
  if(choice.finish_reason==="length") throw new Error("Aster's app-generation response hit Groq's output limit before it finished. Nothing was saved. Try a smaller first version with fewer features, or split the requested app into milestones.");
  return choice.message.content;
}
function parseJson(text, stage="app generation") {
  const cleaned=String(text).replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,"").trim();
  try { return JSON.parse(cleaned); }
  catch(error) {
    const position=Number(error.message.match(/position\s+(\d+)/i)?.[1]);
    const nearby=Number.isFinite(position) ? cleaned.slice(Math.max(0,position-90),Math.min(cleaned.length,position+90)) : "";
    throw new Error("Aster received malformed JSON during "+stage+" (response length "+cleaned.length+" characters"+(Number.isFinite(position)?", parser position "+position:"")+"). The AI response may have been cut off or contained unescaped code. No generated files were saved. Try again with a smaller first version."+(nearby?" Near the error: "+nearby.replace(/[\r\n]+/g," "):""));
  }
}
async function readProject(env,id) { return await env.ASTER_MEMORY.get("studio:project:"+id,"json"); }
async function saveProject(env,p) {
  p.updatedAt=new Date().toISOString();
  await env.ASTER_MEMORY.put("studio:project:"+p.id,JSON.stringify(p),{expirationTtl:60*60*24*180});
  const ids=await env.ASTER_MEMORY.get("studio:project-ids","json")||[];
  if(!ids.includes(p.id)) { ids.unshift(p.id); await env.ASTER_MEMORY.put("studio:project-ids",JSON.stringify(ids.slice(0,40)),{expirationTtl:60*60*24*180}); }
}
export async function handleStudio(request,env,url) {
  if(!env.ASTER_MEMORY) return json({error:"Project storage is unavailable."},503);
  const path=url.pathname;
  if(path==="/studio" && request.method==="GET") {
    const ids=await env.ASTER_MEMORY.get("studio:project-ids","json")||[];
    const projects=(await Promise.all(ids.map(id=>readProject(env,id)))).filter(Boolean).map(p=>({id:p.id,name:p.name,description:p.description,status:p.status,updatedAt:p.updatedAt,repoUrl:p.repoUrl||null,pullRequestUrl:p.pullRequestUrl||null}));
    let githubUser=null;
    if(env.GITHUB_TOKEN) { try { const u=await gh(env,"/user"); githubUser=u.login; } catch {} }
    return json({projects,githubConnected:!!githubUser,githubUser,githubSetupRequired:!env.GITHUB_TOKEN});
  }
  if(path==="/studio/projects" && request.method==="POST") {
    try {
      const body=await request.json();
      const name=String(body.name||"").trim().slice(0,80);
      const description=String(body.description||"").trim().slice(0,5000);
      if(name.length<2||description.length<10) return json({error:"Give the app a name and at least a sentence describing what it should do."},400);
      const planText=await groq(env,[
        {role:"system",content:"You are a senior product engineer. Convert the app idea into a practical, buildable product brief. Return ONLY valid JSON with keys: summary (string), stack (string), features (array of 4-8 strings), milestones (array of 4-8 objects with title and detail), dataModel (array of strings), risks (array of strings). Prefer a simple, inexpensive web stack. Do not promise integrations that require credentials."},
        {role:"user",content:"App name: "+name+"\nIdea: "+description}
      ],1600,"app_builder_plan");
      const plan=parseJson(planText,"product planning");
      const project={id:crypto.randomUUID(),name,slug:slugify(name),description,plan,status:"planned",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),draftFiles:[],versions:[]};
      await saveProject(env,project);
      return json({ok:true,project});
    } catch(e) { return json({error:e.message||"Could not create project."},500); }
  }
  const match=path.match(/^\/studio\/projects\/([a-f0-9-]+)(?:\/(generate|publish))?$/);
  if(!match) return json({error:"Not found."},404);
  const [,id,action]=match;
  const project=await readProject(env,id);
  if(!project) return json({error:"Project not found."},404);
  if(!action && request.method==="GET") return json({project});
  if(action==="generate" && request.method==="POST") {
    try {
      const body=await request.json().catch(()=>({}));
      const extra=String(body.instructions||"").slice(0,3000);
      const generated=await groq(env,[
        {role:"system",content:"You are Aster's senior full-stack engineer. Generate a complete, runnable first version of the requested web app. Return ONLY valid JSON: {files:[{path:string,content:string}],notes:string}. Include package.json, README.md, source files, and a GitHub Actions CI workflow at .github/workflows/ci.yml that runs npm ci (or npm install if no lockfile), npm test when a test script exists, npm run build when a build script exists, and uploads dist/build as a 7-day artifact when present. Use a small, secure, maintainable stack; avoid unnecessary dependencies. Include useful tests. Never include secrets, credentials, real personal data, or destructive scripts. Keep each file under 25000 characters and total generated output concise enough to review. Do not claim tests were run. For a browser app, ensure it can be built by GitHub Actions."},
        {role:"user",content:"Build the first working version of this app.\nName: "+project.name+"\nDescription: "+project.description+"\nApproved product brief: "+JSON.stringify(project.plan)+"\nAdditional instructions: "+extra}
      ],6500,"app_builder_generate");
      const parsed=parseJson(generated,"source-code generation");
      if(!Array.isArray(parsed.files)||parsed.files.length<2||parsed.files.length>25) return json({error:"The generated file set was incomplete or too large. Try again with a smaller first milestone."},502);
      if(parsed.files.some(f=>!f||typeof f.path!=="string"||typeof f.content!=="string")) return json({error:"The AI returned an invalid file entry. No files were saved; try generating a smaller first version."},502);
      if(parsed.files.some(f=>!f||typeof f.path!=="string"||typeof f.content!=="string")) return json({error:"The AI returned an invalid file entry. No files were saved; try generating a smaller first version."},502);
      const files=parsed.files.map(f=>({path:String(f.path||""),content:String(f.content||"")})); 
      for(const f of files) {
        if(!f.path||f.path.startsWith("/")||f.path.includes("..")||f.path.length>180||f.content.length>25000) return json({error:"A generated file failed path or size validation. No files were saved."},502);
      }
      const ciWorkflow = `name: App checks
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - name: Install dependencies
        run: if [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; else echo "No package.json"; fi
      - name: Run tests
        run: if node -e "process.exit(require('./package.json').scripts?.test ? 0 : 1)" 2>/dev/null; then npm test; else echo "No test script"; fi
      - name: Build
        run: if [ -f package.json ]; then npm run build --if-present; fi
      - name: Save preview artifact
        if: success()
        uses: actions/upload-artifact@v4
        with:
          name: app-preview
          path: |
            dist/
            build/
          if-no-files-found: ignore
          retention-days: 7
`;
      const ciIndex=files.findIndex(f=>f.path===".github/workflows/ci.yml");
      if(ciIndex<0) files.push({path:".github/workflows/ci.yml",content:ciWorkflow});
      else files[ciIndex].content=ciWorkflow;
      project.draftFiles=files;
      project.draftNotes=String(parsed.notes||"").slice(0,3000);
      project.status="awaiting_approval";
      project.versions=[...(project.versions||[]),{at:new Date().toISOString(),fileCount:files.length,notes:project.draftNotes}].slice(-10);
      await saveProject(env,project);
      return json({ok:true,project});
    } catch(e) { return json({error:e.message||"Code generation failed."},500); }
  }
  if(action==="publish" && request.method==="POST") {
    try {
      const body=await request.json().catch(()=>({}));
      if(body.approved!==true) return json({error:"Explicit approval is required before sending code to GitHub."},400);
      if(!env.GITHUB_TOKEN) return json({error:"GitHub is not connected yet. Add a GITHUB_TOKEN Worker secret with repo creation, contents write, and pull-request permissions, then try again."},503);
      if(!Array.isArray(project.draftFiles)||!project.draftFiles.length||project.status!=="awaiting_approval") return json({error:"There is no code draft awaiting approval."},409);
      const me=await gh(env,"/user");
      const repoName=project.slug+"-"+project.id.slice(0,5);
      const repo=await gh(env,"/user/repos",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:repoName,description:"Built with Aster: "+project.name,private:true,auto_init:true,has_issues:true,has_projects:false,has_wiki:false})});
      const main=await gh(env,"/repos/"+me.login+"/"+repoName+"/git/ref/heads/main");
      const baseCommit=await gh(env,"/repos/"+me.login+"/"+repoName+"/git/commits/"+main.object.sha);
      const branch="aster/initial-build";
      await gh(env,"/repos/"+me.login+"/"+repoName+"/git/refs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ref:"refs/heads/"+branch,sha:baseCommit.sha})});
      const treeItems=[];
      for(const file of project.draftFiles) {
        const blob=await gh(env,"/repos/"+me.login+"/"+repoName+"/git/blobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({content:file.content,encoding:"utf-8"})});
        treeItems.push({path:file.path,mode:"100644",type:"blob",sha:blob.sha});
      }
      const tree=await gh(env,"/repos/"+me.login+"/"+repoName+"/git/trees",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({base_tree:baseCommit.tree.sha,tree:treeItems})});
      const commit=await gh(env,"/repos/"+me.login+"/"+repoName+"/git/commits",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({message:"Aster: initial app implementation",tree:tree.sha,parents:[baseCommit.sha]})});
      await gh(env,"/repos/"+me.login+"/"+repoName+"/git/refs/heads/"+branch,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({sha:commit.sha})});
      const pr=await gh(env,"/repos/"+me.login+"/"+repoName+"/pulls",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:"Aster app build: "+project.name,head:branch,base:"main",body:"## Aster-generated implementation\n\n"+(project.draftNotes||"Initial implementation.")+"\n\n**Review required:** inspect the code and CI checks before merging. Aster has not deployed this app."})});
      project.repoUrl=repo.html_url;
      project.pullRequestUrl=pr.html_url;
      project.status="pull_request_open";
      project.githubRepo=repo.full_name;
      project.publishedAt=new Date().toISOString();
      await saveProject(env,project);
      return json({ok:true,repoUrl:repo.html_url,pullRequestUrl:pr.html_url,status:project.status});
    } catch(e) { return json({error:e.message||"GitHub publishing failed. Check the GitHub token permissions and whether the repository name is available."},502); }
  }
  return json({error:"Method not allowed."},405);
}
