import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { DesktopRepositoryDelivery } from "../src/application/desktopRepositoryDelivery.mjs";
import { createMarkdownArtifactDecision, MarkdownCommitPolicyService } from "../src/application/markdownCommitPolicyService.mjs";
import { DesktopGitHubDelivery } from "../src/runtime/desktopGitHubDelivery.mjs";

const device = {serverId:"host",deviceId:"desktop",desktopOwner:true};
const hash = "a".repeat(64);
const owner = {projectId:"p",title:"Work"};
const target = {repositoryId:"r",tree:"t",branch:"main",head:"0".repeat(40)};
const file = {path:"资料/版本.md",contentHash:hash,supportedActions:["ignore","delete","artifact","track"]};
const decision = {path:file.path,action:"track"};
const applied = (token,choice)=>({op:"applyDelivery",repositoryId:"r",token,confirmed:true,choice});
function setup() {
  let now=0;
  const tree = {worktreeId:"t",headOid:target.head,branchName:"main",availability:"available",path:"private",dirty:true};
  const commits=[];
  const worktrees = {
    repository:async()=>({repository:{id:"r"},inventory:{worktrees:[tree]}}),
    worktreeDiff:async()=>({files:[{path:file.path,status:"A"}]}),
  };
  const repositoryApplicationService = {async runWorkspaceAction(repo,workspace,action,input,authority){
    assert.equal(repo,"r");
    assert.equal(workspace,"t");
    assert.equal(authority.kind,"local_user");
    assert.equal(authority.actorId,"user:local-windows");
    if(action==="commit-prepare") return {result:{reviewId:"review",requiresDecision:true,
      protectedPaths:["local"],commitPolicyBlocker:{id:"review",branchName:"main",worktreeId:"t",files:[file],artifactOwners:[owner]}}};
    assert.equal(action,"commit");
    commits.push(input);
    return {result:{committed:true}};
  }};
  const desktop = new DesktopRepositoryDelivery({worktrees,repositoryApplicationService,now:()=>now});
  const go=(input,d=device)=>desktop.perform(input,d,()=>{});
  return {desktop,go,worktrees,commits,tree,expire:()=>{now+=301000;},review:()=>go({op:"reviewCommit",...target})};
}

test("local delivery rejects a paired device, redirected request, disabled writes and mid-body revocation",async()=>{
  const fake = new ClientDeviceGateway({state:{serverId:device.serverId}});
  let calls=0;
  fake.worktreeAPI={desktop:{perform:async()=>{calls++;return {ok:true};}}};
  async function invoke(identity,enabled=true) {
    fake.authenticateRequest=identity;
    fake.resourceWritesAllowed=enabled;
    const req=Readable.from([Buffer.from("{}")]);
    Object.assign(req,{socket:{},method:"POST",url:"/client/v1/worktrees/local",headers:{"content-type":"application/json"}});
    let status;
    await fake.handle(req,{writeHead:s=>{status=s;},end:()=>{}});
    return status;
  }
  for(const partial of [{pairedDevice:true},{sshWorkspace:true},{cloudWorkspace:true},{desktopOwner:false}])
    assert.equal(await invoke(()=>({...device,...partial})),403);
  assert.equal(await invoke(()=>device,false),403);
  let pass=0;
  assert.equal(await invoke(()=>++pass<3?device:{...device,serverId:"other"}),403);
  assert.equal(await invoke(()=>device),200);
  assert.equal(calls,1);
});

const commit={kind:"commit",decisions:[decision],projectId:"p",privateFilesDecision:"ignore",message:"Title"};
test("local delivery commits exactly once against the selected project and reviewed paths",async()=>{
  const {go,review,commits}=setup();
  const result=await review();
  assert.equal(result.files[0].contentHash,hash);
  assert.equal(JSON.stringify(result).includes("private"),false);
  const input=applied(result.token,commit);
  await assert.rejects(go(input,{...device,deviceId:"another"}),{code:"COMMIT_REVIEW_EXPIRED"});
  await assert.rejects(go({...input,repositoryId:"other"}),{code:"COMMIT_REVIEW_EXPIRED"});
  const [first,second]=await Promise.allSettled([go(input),go(input)]);
  assert.equal(first.value.committed,true);
  assert.equal(second.reason.code,"COMMIT_REVIEW_EXPIRED");
  assert.deepEqual(commits,[{reviewId:"review",expectedBranchName:"main",commitMessage:"Title",
    decisions:[decision],artifactProjectId:"p",privateFilesDecision:"ignore"}]);
});
test("local delivery fails closed on stale head, ownership, file set, unsupported fields or expired review",async()=>{
  const {go,review,tree,expire,commits}=setup();
  for (const edit of [{decisions:[]},{decisions:[decision,decision]},{projectId:"other"},
    {decisions:[{...decision,path:"invented.md"}]},{privateFilesDecision:undefined},{actorId:"user:x"},{kind:"push"}])
    await assert.rejects(go(applied((await review()).token,{...commit,...edit})));
  const input=applied((await review()).token,commit);
  expire();
  await assert.rejects(go(input),{code:"COMMIT_REVIEW_EXPIRED"});
  const next=await review();
  tree.headOid="new";
  await assert.rejects(go(applied(next.token,commit)),{code:"WORKTREE_HEAD_CHANGED"});
  Object.assign(tree,{headOid:target.head,workerSessionId:"managed"});
  await assert.rejects(review(),{code:"WORKTREE_HEAD_CHANGED"});
  assert.equal(commits.length,0);
});
test("artifact conversion and promotion preserve the Windows actor, reviewed path and exact stored version",async()=>{
  const traces=[];
  const apply=createMarkdownArtifactDecision({store:{},gitWorkspaces:{
    async readIntegrationMarkdownFile(input){assert.equal(input.expectedContentHash,hash);return {
      repositoryRoot:"root",relativePath:file.path,content:"test",contentHash:hash};},
    async deleteIntegrationMarkdownFile(){traces.push("delete");}
  },artifactService:{
    async create(ctx){assert.equal(ctx.actorId,"user:local-windows");traces.push("created");return {artifactId:"a",currentVersion:3};},
    async promoteExistingRepositoryFileFromUserDecision(ctx,id,input){
      assert.equal(ctx.actorId,"user:local-windows");assert.equal(id,"a");
      assert.deepEqual(input,{repositoryPath:"root",path:file.path,version:3,contentHash:hash,decisionId:"d"});
      traces.push("track");
    }
  }});
  const args={item:{path:"root"},owner,actorId:"user:local-windows",relativePath:file.path,expectedContentHash:hash,decisionId:"d"};
  await apply(args,{removeSource:true,allowTracking:false});
  await apply(args,{removeSource:false,allowTracking:true});
  assert.deepEqual(traces,["created","delete","created","track"]);
});
test("review from a different local actor cannot be redeemed by another commit route",async()=>{
  const service=new MarkdownCommitPolicyService({store:{readMarkdownCommitOwners:()=>[owner]},gitWorkspaces:{
    inspectWorktreeCommitPolicy:()=>({repositoryRoot:"root",files:[file],violations:[]})}});
  const context={repository:{id:"r"},workspace:{worktreeId:"t",path:"root"}};
  const review=await service.inspectCommitPolicy({...context,authority:{kind:"local_user",actorId:"user:local-windows"}});
  await assert.rejects(service.commit(context,{reviewId:review.reviewId,commitMessage:"x"}),{code:"COMMIT_REVIEW_SCOPE_MISMATCH"});
});

for (const mode of ["integration","residue"]) test("local "+mode+" pins job version, owner and current hash",async()=>{
  const {go,worktrees}=setup();
  const blocker={id:"b",worktreeId:"t",...(mode==="integration"?{files:[file],version:1}:
    {paths:[file.path],supportedActions:["keep_ignore","track"]})};
  const job={id:"job",repositoryId:"r",planFingerprint:"fp",updatedAt:"stamp",status:"paused",
    plan:{mainPath:"target",items:[{worktreeId:"t",branchName:"topic"}]},
    ...(mode==="integration"?{commitPolicyBlocker:blocker,availableActions:["resolve_commit_policy"]}:
      {commitPolicyResidue:blocker,availableActions:["resolve_commit_policy_residue"]})};
  let binding={projectId:"p",sessionId:"s"};
  let currentHash=hash;
  Object.assign(worktrees,{get:async()=>job,store:{readCommitPolicyArtifactBinding:()=>({...binding})},
    inspectCommitPolicyFiles:()=>[{...file,contentHash:currentHash}],
    [mode==="integration"?"resolveCommitPolicy":"resolveCommitPolicyResidue"]:async(id,input,authorization)=>{
      assert.equal(id,"job");assert.deepEqual(input.decisions,[decision]);assert.equal(authorization.actorId,"user:local-windows");
      assert.throws(()=>authorization.check(job,blocker,binding,file.path,"different"));
      authorization.check(job,blocker,binding,file.path,hash);
      return {status:"queued"};
    }});
  const review=()=>go({op:"reviewJobFiles",repositoryId:"r",jobId:"job",fingerprint:"fp",updatedAt:"stamp",blockerId:"b"});
  const apply=ticket=>go(applied(ticket.token,{kind:mode,projectId:"p",decisions:[decision]}));
  const initial=await review();
  binding={...binding,sessionId:"other"};
  await assert.rejects(apply(initial),{code:"COMMIT_POLICY_BLOCKER_CHANGED"});
  const stale=await review();
  if (mode==="integration") blocker.version++; else currentHash="b".repeat(64);
  await assert.rejects(apply(stale),{code:"COMMIT_POLICY_BLOCKER_CHANGED"});
  currentHash=hash;
  assert.equal((await apply(await review())).job.status,"queued");
});

// Construct an in-memory batch using the documented Git object framing. No
// checkout, shell, network, user credentials or repository operations.
function remote() {
  const batch=[], writes=[];
  function add(type,data) {
    const bytes=Buffer.from(data);
    const id=createHash("sha1").update(type+" "+bytes.length+"\0").update(bytes).digest("hex");
    batch.push({id,type,bytes});
    return id;
  }
  const base="1".repeat(40);
  const blob=add("blob",[0,255,42]);
  const tree=add("tree",Buffer.concat([Buffer.from("100644 a.txt\0"),Buffer.from(blob,"hex")]));
  const person="User <user@example.invalid> 1700000000 +0800";
  const head=add("commit","tree "+tree+"\nparent "+base+"\nauthor "+person+"\ncommitter "+person+"\n\nTitle\n");
  const state={base,userId:1,write:true,remote:"origin",changeSha:false};
  const io={toolId:"tool",git:async(args)=>{
    switch(args[0]){
      case "symbolic-ref": return Buffer.from("refs/heads/dev\n");
      case "for-each-ref": return Buffer.from("refs/heads/dev\0"+head+"\0"+state.remote+"\0refs/heads/main\n");
      case "remote": return Buffer.from("git@github.com:example/repo.git");
      case "merge-base": return Buffer.alloc(0);
      case "rev-list": return Buffer.from(batch.map(b=>b.id).join("\n"));
      case "cat-file": return Buffer.concat(batch.flatMap(b=>[Buffer.from(b.id+" "+b.type+" "+b.bytes.length+"\n"),b.bytes,Buffer.from("\n")]));
      default: assert.fail(args.join(" "));
    }
  },api:async(method,path,code,payload)=>{
    if(method==="GET"){
      if(path==="user")return {id:state.userId,login:"example"};
      if(path==="repos/example/repo")return {id:7,full_name:"example/repo",permissions:{push:state.write}};
      assert.equal(path,"repos/example/repo/git/ref/heads/main");
      return {ref:"refs/heads/main",object:{type:"commit",sha:state.base}};
    }
    writes.push({method,path,payload});
    if(method==="PATCH")return {ref:"refs/heads/main",object:{sha:head}};
    return {sha:state.changeSha?"wrong":batch.find(b=>path.endsWith("/"+b.type+"s")).id};
  }};
  const service=new DesktopGitHubDelivery(async()=>io);
  const item={headOid:head,branchName:"dev",path:"unused"};
  const review=()=>service.review(item,()=>{});
  return {state,writes,review,head,publish:(summary,verify=async()=>{})=>service.publish(item,summary,verify,()=>{})};
}
test("gh delivery inspects without writing and only advances an exact verified, non-forced ref",async()=>{
  const {writes,review,head,publish}=remote();
  const summary=await review();
  assert.deepEqual(summary.commits,[{sha:head,subject:"Title"}]);
  assert.equal(writes.length,0);
  await publish(summary);
  assert.deepEqual(writes.map(w=>w.method),["POST","POST","POST","PATCH"]);
  assert.equal(writes[0].payload.content,"AP8q");
  assert.equal(writes[1].payload.tree[0].path,"a.txt");
  assert.equal(writes[2].payload.author.date,"2023-11-15T06:13:20+08:00");
  assert.deepEqual(writes.at(-1),{method:"PATCH",path:"repos/example/repo/git/refs/heads/main",payload:{sha:head,force:false}});
});
test("gh delivery stops on changed identity, permissions, missing upstream or changed remote before update",async()=>{
  const {state,writes,review,head,publish}=remote();
  const summary=await review();
  state.userId++;
  await assert.rejects(publish(summary),{code:"GH_REVIEW_CHANGED"});
  state.write=false;
  await assert.rejects(review(),{code:"GH_WRITE_DENIED"});
  state.write=true;state.remote="";
  await assert.rejects(review(),{code:"GH_UPSTREAM_MISSING"});
  assert.equal(writes.length,0);
  state.remote="origin";state.userId--;
  await assert.rejects(publish(summary,async()=>{state.base=head;}),{code:"GH_REVIEW_CHANGED"});
  assert.equal(writes.some(w=>w.method==="PATCH"),false);
});
test("gh delivery never updates a ref when any object is normalized or rejected",async()=>{
  const {state,writes,review,publish}=remote();
  state.changeSha=true;
  await assert.rejects(publish(await review()),{code:"GH_OBJECT_CHANGED"});
  assert.equal(writes.length,1);
  assert.equal(writes[0].method,"POST");
});
