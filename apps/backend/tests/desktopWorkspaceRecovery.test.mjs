import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { desktopWorkspaceRecovery } from "../src/application/desktopWorkspaceRecovery.mjs";

function fixture() {
  const actor={serverId:"server",deviceId:"desktop",desktopOwner:true};
  const owner="session:owner";
  const route={logicalSessionId:owner,historicalSessionId:"stored",isCurrentResource:1,sessionKind:"worker",
    workerSessionId:owner,creationState:"ready",projectId:"work:one",providerId:"engine",activeWorkspaceId:"lost",
    bindingId:"binding",routingVersion:1,bindingRoutingVersion:1,ownershipRevision:4};
  const tree={worktreeId:"other",path:"D:/代码/one",branchName:"next",isMain:false,availability:"available",privateField:"SECRET"};
  const status={orphaned:true,recoveryKind:"gitWorktree",originalPath:"D:/old",originalBranchName:"old",
    canRebuild:true,worktrees:[tree,{...tree,worktreeId:"missing",availability:"missing"}]};
  const writes=[];
  const store={
    getSessionOwnership:async()=>({...route}),
    getLogicalSessionByLegacySessionId:async()=>({logicalSessionId:owner,repositoryId:"repo",activeWorkspaceId:route.activeWorkspaceId})
  };
  const ports={store,supportsSwitch:()=>true,sessionWorkspaceRecoveryStatus:async()=>status,
    switchSessionWorkspace:async(id,target)=>{
      writes.push({id,target});
      route.activeWorkspaceId=target;
      route.bindingRoutingVersion=++route.routingVersion;
      status.orphaned=false;
      return {status:"completed"};
    },
    gitWorkspaces:{restoreMissingWorktree:async input=>{
      writes.push(input);status.orphaned=false;
      return {restored:{worktreeId:"lost"}};
    }}, emitEvent:()=>{}};
  const recover=desktopWorkspaceRecovery(ports);
  const api={messageStore:store,inspector:{readScope:async()=>({sessionId:"stored",logicalSessionId:owner,
    routingVersion:route.routingVersion,session:{sessionPurpose:route.sessionPurpose}})}};
  const query=(input={},write=false,options={})=>recover({api,authenticate:()=>actor,
    runtimeId:"stored",writable:true,input:{owner,...input},write,...options});
  const apply=(token,fields={})=>query({action:"switch",targetWorktreeId:"other",token,confirmed:true,...fields},true);
  return {actor,route,owner,tree,status,writes,ports,query,apply,api,recover};
}

test("an orphaned workspace can be switched or rebuilt once, only for the reviewed owner",async()=>{
  for(const action of ["switch","rebuild"]) {
    const f=fixture();
    const preview=await f.query();
    const second=await f.query();
    assert.equal(preview.worktrees.length,1);
    assert.doesNotMatch(JSON.stringify(preview),/SECRET/);
    const command={action,token:preview.token,confirmed:true,...(action==="switch" && {targetWorktreeId:"other"})};
    assert.equal((await f.query(command,true)).outcome,"recovered");
    assert.deepEqual(f.writes,[action==="switch"?{id:"stored",target:"other"}:{logicalSessionId:f.owner}]);
    await assert.rejects(f.query(command,true),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
    await assert.rejects(f.apply(second.token),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
    const healthy=await f.query();
    assert.equal(healthy.orphaned,false);
    assert.equal(healthy.token,null);
    assert.deepEqual(healthy.worktrees,[]);
  }
});

test("device, binding, branch, session state and candidate list changes invalidate a recovery review",async()=>{
  for(const modify of [
    f=>f.actor.deviceId="other",f=>f.route.bindingId="new",f=>f.route.ownershipRevision++,
    f=>f.route.archived=1,f=>f.route.transitionState="switching",f=>f.route.historicalSessionId="foreign",
    f=>f.status.orphaned=false,f=>f.status.originalBranchName="new",f=>f.tree.path="D:/new",
    f=>f.tree.availability="missing",f=>f.ports.supportsSwitch=()=>false
  ]) {
    const f=fixture();
    const review=await f.query();
    modify(f);
    await assert.rejects(f.apply(review.token),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
    assert.deepEqual(f.writes,[]);
  }
});

test("the local workspace route rejects relays, shadow sessions, arbitrary paths and unavailable providers",async()=>{
  const f=fixture();
  for (const key of ["pairedDevice","cloudWorkspace","sshWorkspace"])
    await assert.rejects(f.query({},false,{authenticate:()=>({...f.actor,[key]:true})}),{code:"LOCAL_USER_REQUIRED"});
  await assert.rejects(f.query({},false,{writable:false}),{code:"CAPABILITY_UNAVAILABLE"});
  const preview=await f.query();
  await assert.rejects(f.apply(preview.token,{confirmed:false}),{code:"INVALID_INPUT"});
  await assert.rejects(f.apply(preview.token,{path:"C:/elsewhere"}),{code:"INVALID_INPUT"});
  await assert.rejects(f.apply(preview.token,{targetWorktreeId:"missing"}),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
  f.ports.supportsSwitch=()=>false;
  assert.equal((await f.query()).token,null);
  f.route.sessionPurpose="coordinationShadow";
  await assert.rejects(f.query(),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
  assert.deepEqual(f.writes,[]);
});

test("a pending switch is not a completed repair, and an unverified host outcome cannot be replayed",async()=>{
  for(const waiting of [true,false]) {
    const f=fixture();
    const review=await f.query();
    f.ports.switchSessionWorkspace=async()=>{
      f.writes.push("attempt");
      await assert.rejects(f.query(),{code:"WORKSPACE_RECOVERY_BUSY"});
      return {status:waiting?"waitingForTurn":"completed"};
    };
    if(waiting)assert.equal((await f.apply(review.token)).outcome,"waiting");
    else await assert.rejects(f.apply(review.token),{code:"WORKSPACE_RECOVERY_UNCERTAIN"});
    await assert.rejects(f.apply(review.token),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
    assert.deepEqual(f.writes,["attempt"]);
  }
});

test("the local gateway accepts only the installed desktop recovery route and a matching confirmation",async()=>{
  const f=fixture();
  let tracked=0;
  const gateway=Object.assign(Object.create(ClientDeviceGateway.prototype),{
    sessionAPI:f.api,resourceWritesAllowed:true,authenticateRequest:()=>f.actor,
    hostRelay:{delegatedGrant:()=>({gatewayId:"foreign",deviceId:"outside"}),track:()=>{tracked++;}},
    desktopWorkspaceRecovery:f.recover
  });
  async function send(body,headers={}) {
    const request=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    request.method=body?"POST":"GET";
    request.url="/client/v1/sessions/stored/workspace-recovery"+(body?"":"?owner=session%3Aowner");
    request.headers={"content-type":"application/json",...headers};
    request.socket={};
    const out={};
    await gateway.handle(request,{
      setHeader:()=>{},writeHead:code=>{out.status=code;},end:data=>{out.body=JSON.parse(data);}
    });
    return out;
  }
  const delegated=await send(undefined,{"x-corptie-host-key":"foreign"});
  assert.equal(tracked,1);
  assert.equal(delegated.status,403);
  assert.equal(delegated.body.code,"CAPABILITY_UNAVAILABLE");
  const preview=await send();
  assert.equal(preview.status,200);
  const response=await send({owner:f.owner,confirmed:true,action:"switch",targetWorktreeId:"other",token:preview.body.token});
  assert.equal(response.status,200);
  assert.equal(response.body.outcome,"recovered");
  assert.equal(f.writes.length,1);
});
