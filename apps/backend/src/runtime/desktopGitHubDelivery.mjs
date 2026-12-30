import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveExternalCommand, executableFingerprint } from "../utils/externalCommand.mjs";
import { resolveGitHubDestination } from "./gitHubPushManager.mjs";

const oid = /^[0-9a-f]{40}$/;
const maxBytes = 16 * 1024 * 1024;
const fail = code => Object.assign(new Error(code), { code, status:409 });
function check(value, code="GH_OBJECT_UNSUPPORTED") {
  if (!value) throw fail(code);
}
function run(file,args,cwd,stdin,code,timeout) {
  const env = {...process.env, GIT_NO_LAZY_FETCH:"1", GIT_TERMINAL_PROMPT:"0", GIT_OPTIONAL_LOCKS:"0",
    GH_PROMPT_DISABLED:"1", GH_NO_UPDATE_NOTIFIER:"1"};
  for (const name of Object.keys(env)) {
    if (/^(GH_DEBUG|GH_REPO|GIT_(DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|INDEX_FILE|ALTERNATE_OBJECT_DIRECTORIES))$/i.test(name))
      delete env[name];
  }
  return new Promise((resolve,reject)=>{
    const proc = execFile(file,args,{cwd,env,encoding:"buffer",maxBuffer:maxBytes,timeout,windowsHide:true},(error,out,err)=>{
      if (error) {
        const status = err.toString().match(/\bHTTP (401|403|404|409|422)\b/)?.[1];
        reject(fail(error.code==="ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "GH_RANGE_TOO_LARGE" :
          status==="401" ? "GH_AUTH_REQUIRED" : status==="403" ? "GH_WRITE_DENIED" :
          status==="404" && code==="GH_REF_UNAVAILABLE" ? "GH_UPSTREAM_MISSING" :
          status && code==="GH_OUTCOME_UNKNOWN" ? "GH_REF_REJECTED" : code));
      } else resolve(out);
    });
    proc.stdin.on("error",()=>reject(fail(code)));
    proc.stdin.end(stdin);
  });
}

async function commands(cwd, deadline) {
  const git = resolveExternalCommand("git"), gh = resolveExternalCommand("gh");
  check(isAbsolute(git),"GH_GIT_MISSING");
  check(isAbsolute(gh),"GH_CLI_MISSING");
  const tools = await Promise.all([git,gh].map(executableFingerprint));
  check(tools.every(Boolean),"GH_CLI_MISSING");
  function timeout() {
    const remaining = deadline-Date.now();
    check(remaining > 0,"GH_TIMEOUT");
    return Math.min(remaining,20000);
  }
  return {
    toolId:createHash("sha256").update(JSON.stringify(tools)).digest("hex"),
    git:(args,input,code="GH_LOCAL_READ_FAILED") =>
      run(git,["--no-replace-objects",...args],cwd,input,code,timeout()),
    async api(method,path,code,data) {
      const args = ["api","--hostname","github.com","--method",method,path];
      if (data) args.push("--input","-");
      const raw = await run(gh,args,undefined,data && JSON.stringify(data),code,timeout());
      try { return JSON.parse(raw.toString()); } catch { throw fail(code); }
    }
  };
}

function decode(bytes) {
  try { return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes); }
  catch { throw fail("GH_OBJECT_UNSUPPORTED"); }
}
function person(value) {
  const match = /^(.+) <([^<>]+)> (\d+) ([+-])(\d\d)(\d\d)$/.exec(value);
  check(match);
  const [,name,email,seconds,sign,hour,minute] = match;
  const shift = (Number(hour)*60+Number(minute))*(sign==="+"?1:-1);
  const date = new Date((Number(seconds)+shift*60)*1000);
  check(Number.isFinite(date.getTime()) && Number(hour)<24 && Number(minute)<60);
  return {name,email,date:date.toISOString().slice(0,19)+sign+hour+":"+minute};
}

// Preserve existing objects byte-for-byte. Extra commit headers (including
// signatures) cannot be round-tripped reliably by the Git Database API.
function commitObject(bytes) {
  const raw = decode(bytes);
  const split = raw.indexOf("\n\n");
  check(split>0);
  const headers = raw.slice(0,split).split("\n");
  const tree = headers.shift()?.match(/^tree ([0-9a-f]{40})$/)?.[1];
  const parents = [];
  while (headers[0]?.startsWith("parent ")) parents.push(headers.shift().slice(7));
  check(tree && parents.length && parents.every(id=>oid.test(id)) && headers.length===2 &&
    headers[0].startsWith("author ") && headers[1].startsWith("committer "));
  return {tree,parents,author:person(headers[0].slice(7)),committer:person(headers[1].slice(10)),message:raw.slice(split+2)};
}

function treeObject(bytes) {
  const tree = [];
  for (let i=0;i<bytes.length;) {
    const space = bytes.indexOf(32,i), end = bytes.indexOf(0,space+1);
    check(space>i && end>space+1 && end+21<=bytes.length);
    const mode = decode(bytes.subarray(i,space)).padStart(6,"0");
    const path = decode(bytes.subarray(space+1,end));
    check(["040000","100644","100755","120000","160000"].includes(mode) && !/[\/\\\x00-\x1f]/.test(path));
    const type = mode==="040000"?"tree":mode==="160000"?"commit":"blob";
    tree.push({mode,path,type,sha:bytes.subarray(end+1,end+21).toString("hex")});
    check(tree.length<=10000,"GH_RANGE_TOO_LARGE");
    i = end+21;
  }
  return {tree};
}

async function objects({git},base,head) {
  if (base===head) return [];
  await git(["merge-base","--is-ancestor",base,head],undefined,"GH_NOT_FAST_FORWARD");
  const ids = decode(await git(["rev-list","--objects","--no-object-names",base+".."+head])).trim().split("\n");
  check(ids.length<=256,"GH_RANGE_TOO_LARGE");
  check(ids.every(id=>oid.test(id)) && ids.includes(head));
  const batch = await git(["cat-file","--batch"],ids.join("\n")+"\n");
  const map = new Map();
  let offset=0;
  for (const id of ids) {
    const end = batch.indexOf(10,offset);
    check(end>offset);
    const header = decode(batch.subarray(offset,end));
    const [sha,type,size] = header.split(" ");
    check(sha===id && ["commit","tree","blob"].includes(type) && /^\d+$/.test(size));
    const bytes = batch.subarray(end+1,end+1+Number(size));
    offset = end+2+Number(size);
    check(bytes.length===Number(size) && batch[offset-1]===10);
    check(createHash("sha1").update(type+" "+size+"\0").update(bytes).digest("hex")===id);
    const data = type==="commit"?commitObject(bytes):type==="tree"?treeObject(bytes):bytes;
    map.set(id,{sha,type,data});
  }
  // Upload only objects reachable from the reviewed head, dependencies first.
  const ordered = [], seen = new Set();
  function visit(id) {
    const obj = map.get(id);
    if (!obj || seen.has(id)) return;
    seen.add(id);
    if (obj.type==="commit") {
      obj.data.parents.forEach(visit);
      visit(obj.data.tree);
    } else if (obj.type==="tree") {
      for (const item of obj.data.tree) if (item.type!=="commit") visit(item.sha);
    }
    ordered.push(obj);
  }
  visit(head);
  check(ordered.at(-1)?.type==="commit" && seen.size===map.size);
  return ordered;
}

const refPath = branch => "heads/"+branch.split("/").map(encodeURIComponent).join("/");
async function destination(io,tree) {
  const {branchName:branch,headOid:head} = tree;
  check(oid.test(head) && branch && !/[\x00-\x20]/.test(branch),"WORKTREE_HEAD_CHANGED");
  const current = decode(await io.git(["symbolic-ref","--quiet","HEAD"])).trim();
  check(current==="refs/heads/"+branch,"WORKTREE_HEAD_CHANGED");
  const lines = decode(await io.git(["for-each-ref","--format=%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)",current]));
  const [name,local,remote,ref] = lines.trimEnd().split("\n").find(line=>line.startsWith(current+"\0"))?.split("\0") ?? [];
  check(name===current && local===head,"WORKTREE_HEAD_CHANGED");
  check(/^[a-z0-9_][a-z0-9._-]*$/i.test(remote??"") && ref?.startsWith("refs/heads/"),"GH_UPSTREAM_MISSING");
  const upstream = ref.slice(11);
  check(upstream && !upstream.split("/").some(p=>!p || p==="." || p===".."),"GH_UPSTREAM_MISSING");
  const urls = decode(await io.git(["remote","get-url","--push","--all",remote])).trim().split(/\r?\n/);
  check(urls.length===1,"GH_REMOTE_UNSUPPORTED");
  let repo;
  try { repo = resolveGitHubDestination(urls[0]).repository; } catch { throw fail("GH_REMOTE_UNSUPPORTED"); }
  check(/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) && !repo.endsWith("/.") && !repo.endsWith("/.."),"GH_REMOTE_UNSUPPORTED");
  const user = await io.api("GET","user","GH_AUTH_REQUIRED");
  check(Number.isSafeInteger(user?.id) && user.login,"GH_AUTH_REQUIRED");
  const info = await io.api("GET","repos/"+repo,"GH_REPOSITORY_UNAVAILABLE");
  check(info?.full_name?.toLowerCase()===repo.toLowerCase() && Number.isSafeInteger(info.id) &&
    !info.archived && info.permissions?.push===true,"GH_WRITE_DENIED");
  const target = await io.api("GET","repos/"+repo+"/git/ref/"+refPath(upstream),"GH_REF_UNAVAILABLE");
  check(target?.ref===ref && target.object?.type==="commit" && oid.test(target.object.sha),"GH_REF_UNAVAILABLE");
  return {branch,head,remote,upstream,repo,base:target.object.sha,login:user.login,userId:user.id,repoId:info.id,toolId:io.toolId};
}

export class DesktopGitHubDelivery {
  constructor(open=commands) { this.open = open; }

  async inspect(tree,revalidate,deadline) {
    const io = await this.open(tree.path,deadline);
    revalidate();
    const target = await destination(io,tree);
    const batch = await objects(io,target.base,target.head);
    const commits = batch.filter(o=>o.type==="commit").map(o=>({sha:o.sha,subject:o.data.message.split("\n",1)[0].slice(0,256)}));
    return {io,batch,summary:{...target,commits,objectCount:batch.length}};
  }

  async review(tree,revalidate) {
    return (await this.inspect(tree,revalidate,Date.now()+90000)).summary;
  }

  async publish(tree,reviewed,verifyTree,revalidate) {
    const deadline = Date.now()+120000;
    const {io,batch,summary} = await this.inspect(tree,revalidate,deadline);
    check(batch.length && isDeepStrictEqual(summary,reviewed),"GH_REVIEW_CHANGED");
    const root = "repos/"+summary.repo+"/git/";
    for (const {type,sha,data} of batch) {
      revalidate();
      const payload = type==="blob" ? {encoding:"base64",content:data.toString("base64")} : data;
      const result = await io.api("POST",root+type+"s","GH_OBJECT_REJECTED",payload);
      check(result?.sha===sha,"GH_OBJECT_CHANGED");
    }
    await verifyTree();
    const fresh = await this.open(tree.path,deadline);
    const target = await destination(fresh,tree);
    check(isDeepStrictEqual({...summary,...target},reviewed),"GH_REVIEW_CHANGED");
    revalidate();
    const response = await fresh.api("PATCH",root+"refs/"+refPath(target.upstream),"GH_OUTCOME_UNKNOWN",
      {sha:target.head,force:false});
    check(response?.ref==="refs/heads/"+target.upstream && response.object?.sha===target.head,"GH_OUTCOME_UNKNOWN");
  }
}
