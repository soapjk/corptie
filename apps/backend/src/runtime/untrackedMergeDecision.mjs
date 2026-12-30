import { createHash } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, open, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { constants } from "node:fs";
import { tmpdir } from "node:os";

const stale = () => Object.assign(new Error("文件、索引或提交已变化，请刷新原作业并重新选择。"), {code:"COLLISION_DECISION_STALE",statusCode:409});

export async function gitWithLiteralPaths(manager,path,args,names) {
  const dir=await mkdtemp(join(tmpdir(),"corptie-pathspec-"));
  try {
    const list=join(dir,"paths");
    await writeFile(list,names.map(name=>":(literal)"+name+"\0").join(""),{mode:0o600});
    return await manager.runGit(path,[...args,"--pathspec-from-file="+list,"--pathspec-file-nul"]);
  } finally {await rm(dir,{recursive:true,force:true});}
}

export async function inspectCollision(manager, path, source, head, files) {
  const root=await realpath(path), entries=[];
  for (const name of files) {
    const full=resolve(root,name);
    if (!full.startsWith(root+sep) || await realpath(dirname(full)).catch(()=>null)!==dirname(full)) return null;
    const stat=await lstat(full);
    // Special files and directory collisions require a manual merge.
    if(!stat.isFile()) return null;
    const mode=stat.mode & 0o111 ? "100755" : "100644";
    entries.push({name,mode});
  }
  for(let i=0;i<entries.length;i+=64){
    const page=entries.slice(i,i+64);
    const hashes=(await manager.gitOutput(path,["hash-object","--no-filters","--",...page.map(x=>x.name)])).trim().split(/\s+/);
    page.forEach((entry,n)=>entry.oid=hashes[n]);
  }
  const index=await manager.gitOutput(path,["ls-files","--stage","-z"]);
  return {entries, fingerprint:createHash("sha256").update(JSON.stringify([head,source,entries,index])).digest("hex")};
}

export async function readMergeText(manager,review,name) {
  const limit=64*1024, root=await realpath(review.targetPath), path=resolve(root,name);
  if(!path.startsWith(root+sep) || await realpath(dirname(path))!==dirname(path))throw stale();
  const original=await lstat(path);
  if(!original.isFile())throw stale();
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if(stat.dev!==original.dev || stat.ino!==original.ino)throw stale();
    const spec=review.source+":"+name;
    const size=Number((await manager.gitOutput(root,["cat-file","-s",spec])).trim());
    const unavailable=()=>Object.assign(new Error("此文件无法在文本编辑器中合并，请选择文件版本或在工作区合并。"),{code:"COLLISION_TEXT_UNAVAILABLE",statusCode:409});
    if(!stat.isFile() || stat.size>limit || size>limit || !Number.isSafeInteger(size))throw unavailable();
    const bytes=Buffer.alloc(limit+1);
    const count=(await file.read(bytes,0,bytes.length,0)).bytesRead;
    if(count!==stat.size)throw stale();
    // The writer may have replaced a path after the job paused. Never expose
    // different bytes through the preview of an earlier decision.
    let expected=review.parentEntries?.find(entry=>entry.name===name);
    if(!expected && review.fingerprint){
      const head=(await manager.gitOutput(root,["rev-parse","HEAD"])).trim();
      const verified=await inspectCollision(manager,root,review.source,head,review.differentFiles);
      if(verified?.fingerprint!==review.fingerprint)throw stale();
      expected=verified.entries.find(entry=>entry.name===name);
    }
    if(expected){
      const oid=createHash(expected.oid.length===64?"sha256":"sha1").update(`blob ${count}\0`).update(bytes.subarray(0,count)).digest("hex");
      if(oid!==expected.oid || expected.mode!==(stat.mode & 0o111?"100755":"100644"))throw stale();
    }
    const source=(await manager.execFile("git",["-C",root,"cat-file","blob",spec],{encoding:"buffer",maxBuffer:limit+1})).stdout;
    const decode=buffer=>{
      if(buffer.includes(0))throw unavailable();
      try{return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(buffer);}catch{throw unavailable();}
    };
    return {parent:decode(bytes.subarray(0,count)),source:decode(source)};
  } finally { await file.close(); }
}

// Create a descendant of the original source in a private index. The ordinary
// merge path still checks the resulting tree, hooks, target identity and HEAD.
export async function applyCollision(manager,input,review,decision){
  const path=input.mainPath;
  if(!review.fingerprint || review.fingerprint!==decision.fingerprint) throw stale();
  const current=await inspectCollision(manager,path,review.source,input.expectedMainHead,review.differentFiles);
  if(current?.fingerprint!==decision.fingerprint) throw stale();
  const keep=[],incoming=[];
  const choices=new Map(decision.files.map(file=>[file.path,file]));
  for(const entry of current.entries){
    const file=choices.get(entry.name),choice=file?.choice;
    if(choice==='parent')keep.push(entry);
    else if(choice==='source')incoming.push(entry);
    else if(choice==='merged' && typeof file.text==='string'){ keep.push({...entry,text:file.text}); incoming.push(entry); }
    else throw stale();
  }
  let sourceHead=input.sourceHead;
  if(keep.length){
    const dir=await mkdtemp(join(tmpdir(),"corptie-merge-index-"));
    try{
      const indexGit=(args)=>manager.execFile("git",["-C",path,...args],{encoding:"utf8",env:{...process.env,GIT_INDEX_FILE:join(dir,"index")}});
      await indexGit(["read-tree",sourceHead]);
      for(const entry of keep){
        let file=entry.name;
        if(entry.text!==undefined) {
          file=join(dir,"merged");
          await writeFile(file,entry.text,{mode:0o600});
        }
        const oid=(await manager.gitOutput(path,["hash-object","-w","--no-filters","--",file])).trim();
        if(entry.text===undefined && oid!==entry.oid)throw stale();
        await indexGit(["update-index","--add","--cacheinfo",entry.mode,oid,entry.name]);
      }
      const tree=(await indexGit(["write-tree"])).stdout.trim();
      await manager.assertIntegrationTreePolicy(path,tree,input.expectedMainHead);
      sourceHead=(await manager.gitOutput(path,["-c","user.name=Corptie","-c","user.email=integration@corptie.local",
        "-c","commit.gpgsign=false","commit-tree",tree,"-p",sourceHead,"-m",`Resolve reviewed files for ${input.jobId}`])).trim();
    }finally{await rm(dir,{recursive:true,force:true});}
  }
  if(incoming.length){
    // Preserve even ignored untracked files in the stash. Only the selected
    // literal paths are removed. Git retains the original bytes on interruption.
    await gitWithLiteralPaths(manager,path,["stash","push","--all","-m",`Corptie collision ${input.jobId} ${decision.fingerprint}`],incoming.map(file=>file.name));
    for(const entry of incoming){
      const saved=(await manager.gitOutput(path,["ls-tree","-z","stash@{0}^3","--",":(literal)"+entry.name])).split("\t")[0];
      if(saved!==`${entry.mode} blob ${entry.oid}`) throw stale();
    }
  }
  return sourceHead;
}
