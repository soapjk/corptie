import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { desktopSsh } from "../src/application/desktopSsh.mjs";
import { openSshTool, sshConnectionArguments } from "../src/runtime/sshWorkspaceTransport.mjs";
import { SshConnectionService } from "../src/application/sshConnectionService.mjs";

const connectionId="ssh-connection:"+randomUUID(),hostIdentity="ssh-host:"+"a".repeat(64);
const key={connectionId,hostIdentity};
const saved={...key,label:"dev",hostAlias:"server",credentialRef:"private",hostKeyAlias:"internal"};
const target={hostname:"host",port:"22",user:"dev"};
const fingerprint="SHA256:"+"a".repeat(43);
function fixture() {
  const calls=[];
  const state={serverId:randomUUID(),hostShares:[]};
  const repository={connection:async()=>saved,listConnections:async()=>[saved],
    removeConnection:async()=>({inUse:true}),registerWorkspace:async()=>({workspaceId:"w"}),location:async()=>({...key})};
  const connections={listAliases:async()=>["server"],inspectAlias:async()=>({target,scanned:false,keys:[{
    algorithm:"ssh-ed25519",fingerprint,publicKey:"private"}]}),testConnection:async args=>{
    assert.deepEqual(args.reviewedTarget,target);return {serviceDetected:true};
  },register:async args=>{calls.push(args);return saved;}};
  const upgrades={currentOperation:async()=>null,inspect:async()=>({state:"available"}),
    run:async(...args)=>{calls.push(args);args[5]({state:"transferring",progress:21});},
    watch:async(...args)=>{calls.push(args);return {state:"completed"};}};
  const relay={ssh:()=>({repository,connections,upgrades,probes:{inspect:async()=>({observation:{rootPath:"/root",worktrees:[{}]}})}}),
    authority:{state,change:async change=>change(state)},list:()=>[],open:async input=>{calls.push(input);return {hostId:"device"};}};
  return {go:(op,fields={})=>desktopSsh(relay,{op,...fields},()=>{}),calls,state};
}
test("SSH desktop exposes fingerprints, never the credential reference, key material or arbitrary commands",async()=>{
  const {go,calls}=fixture();
  const list=await go("list");
  assert.equal(list.connections[0].hostIdentity,hostIdentity);
  assert.doesNotMatch(JSON.stringify(list),/private|internal/);
  const inspection=await go("inspect",{source:"server"});
  assert.doesNotMatch(JSON.stringify(inspection),/private/);
  const args={source:"server",target,fingerprint,confirmed:true};
  await assert.rejects(go("test",{...args,command:"unsupported"}),{code:"SSH_INPUT_INVALID"});
  assert.equal((await go("test",args)).serviceDetected,true);
  assert.equal((await go("save",{...args,label:"dev"})).kind,"saved");
  assert.equal(calls[0].verifyConnection,"yes");
});
test("SSH local opening, disconnection and directory inspection enforce exact host identity",async()=>{
  const {go,state,calls}=fixture();
  const args={...key,confirmed:true};
  await assert.rejects(go("open",{...args,hostIdentity:"ssh-host:"+"c".repeat(64)}),{code:"SSH_HOST_IDENTITY_CHANGED"});
  await assert.rejects(go("open",{...args,deviceId:"another"}));
  await go("open",args);
  assert.deepEqual(calls[0],{connectionId,deviceId:state.serverId});
  const hostId=randomUUID();
  state.hostShares.push({...key,hostId,deviceId:state.serverId,key:"local"},{...key,hostId,deviceId:"other",key:"other"});
  await assert.rejects(go("disconnect",{...args,hostId:randomUUID()}));
  await go("disconnect",{...args,hostId});
  assert.deepEqual(state.hostShares.map(r=>r.key),["other"]);
  await assert.rejects(go("remove",args),{code:"SSH_CONNECTION_IN_USE"});
  await assert.rejects(go("workspace",{...args,rootPath:"/root/../outside"}));
  assert.equal((await go("workspace",{...args,rootPath:"/root"})).count,1);
});
test("SSH upgrade observes the original operation without repeating the transfer or forcing interruption",async()=>{
  const {go,calls}=fixture();
  const operationId=randomUUID(),inspectionId=randomUUID();
  const input={...key,confirmed:true,inspectionId,operationId};
  await assert.rejects(go("upgrade",{...input,workloadPolicy:"interruptAll"}));
  const start=await go("upgrade",input);
  assert.equal(start.active,true);assert.equal(start.progress,21);
  assert.equal(calls[0][4],"interruptPendingApprovals");
  assert.equal((await go("watch",{...key,operationId})).state,"completed");
  assert.equal(calls[0][3],calls[1][2]);
});
test("OpenSSH client is platform-specific, uses strict trust, and refuses a changed reviewed target before login",async()=>{
  assert.match(openSshTool("ssh","win32"),/\\System32\\OpenSSH\\ssh.exe$/i);
  assert.equal(openSshTool("ssh","darwin"),"/usr/bin/ssh");
  assert.throws(()=>openSshTool("arbitrary","win32"));
  const args=sshConnectionArguments({knownHostsPath:"/private/pin",hostKeyAlias:"pin",hostAlias:"host",configPath:"/config"},"true");
  assert.ok(args.includes("StrictHostKeyChecking=yes") && args.includes("ForwardAgent=no"));
  const service=new SshConnectionService({repository:{},referenceDirectory:"/unused"});
  service.inspectAlias=async()=>({hostAlias:"server",target,keys:[{fingerprint}]});
  await assert.rejects(service.testConnection({hostAlias:"server",fingerprint,reviewedTarget:{...target,user:"other"}}),
    {code:"SSH_HOST_IDENTITY_CHANGED"});
  await assert.rejects(service.register({hostAlias:"server",label:"host",fingerprint,reviewedTarget:target}),
    {code:"SSH_TEST_REQUIRED"});
});
