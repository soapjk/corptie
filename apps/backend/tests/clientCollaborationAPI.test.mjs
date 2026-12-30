import assert from "node:assert/strict";
import test from "node:test";
import { desktopCollaboration, localCollaboration } from "../src/application/clientCollaborationAPI.mjs";

function fixture() {
  const owner = "logical:current";
  const runtimeId = "runtime:one";
  const actor = {desktopOwner:true,deviceId:"local"};
  const calls = [];
  const current = {logicalSessionId:owner,workerSessionId:owner,sessionKind:"worker",historicalSessionId:runtimeId,routingVersion:7,isCurrentResource:true};
  const msg = {messageId:"message:1",canHandle:true,state:"pending",body:"instruction",token:"private",cursor:"8"};
  const store = {
    getSessionOwnership:async () => current,
    async query(method,args) {
      calls.push({method,args});
      if (method === "sessionMailboxRows") return {messages:[{...msg,body:undefined,preview:"summary"}],hasMore:true,beforeCursor:"8",pendingCount:2,unreadCount:1,paused:true};
      if (method === "sessionMailboxGet") return msg;
      if (method === "sessionChannelListChannels") return {channels:[{sessionAId:owner,sessionBId:"logical:other",channelId:"c",status:"active",token:"private"}],next:null};
      if (method === "sessionChannelGetChannel") return {sessionAId:"unrelated",sessionBId:"someone"};
      throw Error(method);
    },
    async command(method,args) {
      calls.push({method,args});
      if (method === "sessionMailboxSetPaused") return {paused:args[1]};
      if (method === "sessionMailboxMutate") return {...msg,canHandle:false};
      throw Error(method);
    }
  };
  const api = {messageStore:store,inspector:{readScope:async () => ({sessionId:runtimeId,logicalSessionId:owner,routingVersion:7})}};
  const call = (input,write=false,options={}) => localCollaboration({api,runtimeId,write,input:{owner,...input},writable:true,
    authenticate:() => actor,...options});
  return {call,calls,owner,current};
}

test("local mailbox is read-only until an explicit command and returns only projected product fields",async () => {
  const {call,calls,owner} = fixture();
  const page = await call({op:"mailbox",filter:"pending",cursor:"20"});
  assert.equal(page.logicalSessionId,owner);
  assert.equal(page.next,"8");
  assert.equal(page.messages[0].preview,"summary");
  assert.ok(!JSON.stringify(page).includes("private"));
  assert.equal(calls[0].method,"sessionMailboxRows");
  assert.deepEqual(calls[0].args,[owner,{filter:"pending",beforeCursor:"20",limit:30}]);
  const result = await call({op:"mailDetail",messageId:"message:1"});
  assert.equal(result.message.body,"instruction");
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(calls.length,2);
  await call({op:"mailPause",before:true,paused:false},true);
  assert.deepEqual(calls.at(-1).args,[owner,false,true]);
  await call({op:"mailAction",messageId:"message:1",action:"read"},true);
  assert.deepEqual(calls.at(-1).args,[owner,"message:1","read"]);
});

test("paired, forwarded, stale, malformed, read-only and shadow requests cannot operate on the host mailbox",async () => {
  const {call,calls,current} = fixture();
  const input = {op:"mailAction",messageId:"m",action:"process"};
  for (const actor of [{pairedDevice:true},{cloudWorkspace:true},{sshWorkspace:true},{desktopOwner:true,pairedDevice:true}])
    await assert.rejects(call(input,true,{authenticate:()=>actor}),{code:"LOCAL_USER_REQUIRED"});
  await assert.rejects(call(input,true,{writable:false}),{code:"CAPABILITY_UNAVAILABLE"});
  await assert.rejects(call({...input,owner:"logical:other"},true),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
  await assert.rejects(call({...input,action:"adopt"},true),{code:"INVALID_COLLABORATION_QUERY"});
  await assert.rejects(call({...input,recipientId:"logical:other"},true),{code:"INVALID_COLLABORATION_QUERY"});
  let attempts = 0;
  await assert.rejects(call(input,true,{authenticate:()=>({desktopOwner:++attempts===1})}),{code:"LOCAL_USER_REQUIRED"});
  current.routingVersion++;
  await assert.rejects(call(input,true),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
  current.sessionPurpose = "coordinationShadow";
  await assert.rejects(call(input,true),{code:"SESSION_RESOURCE_BINDING_CHANGED"});
  assert.deepEqual(calls,[]);
});

test("channels are scoped to current membership and history refuses an unrelated channel",async () => {
  const {call,calls} = fixture();
  const page = await call({op:"channels"});
  assert.deepEqual(page.channels,[{channelId:"c",peer:"logical:other",status:"active"}]);
  assert.ok(calls[0].args[1].memberOnly);
  await assert.rejects(call({op:"channelHistory",channelId:"other"}),{code:"CHANNEL_ACCESS_DENIED"});
  assert.equal(calls.length,2);
});

test("mailbox source filters apply before pagination and reject unrecognized values",async () => {
  const {call,calls} = fixture();
  for (const sourceType of ["channel","automation","background","system"]) {
    await call({op:"mailbox",filter:"all",sourceType,cursor:"21"});
    assert.deepEqual(calls.at(-1).args[1],{filter:"all",sourceType,beforeCursor:"21",limit:30});
  }
  await assert.rejects(call({op:"mailbox",filter:"pending",sourceType:"untrusted"}),{code:"INVALID_COLLABORATION_QUERY"});
  assert.equal(calls.length,4);
});

test("desktop overview is local-only and drops service endpoints, metadata, prompts and raw delivery details",async()=>{
  const channel={channelId:"c",sessionAId:"session:a",sessionBId:"session:b",status:"active",private:"secret"};
  const api={messageStore:{command:async()=>assert.fail("read only"),query:async(method,args)=>{
    if (method==="readCollaborationOverview") return {agents:[{name:"Role",agentId:"r",systemPrompt:"secret",status:"available"}],
      services:[{name:"Service",endpoint:"secret",metadata:"secret",status:"ready",serviceId:"s"}],channels:[channel]};
    if (method==="sessionChannelGetChannel") return channel;
    assert.equal(method,"sessionChannelListMessagePage");
    assert.deepEqual(args,["c","session:a",{beforeCursor:"80",limit:20}]);
    return {messages:[{messageId:"m",body:"hello",delivery:{status:"queued",details:"secret"}}],hasMore:true,beforeCursor:"60"};
  }}};
  const user={desktopOwner:true,deviceId:"user",serverId:"s"};
  const call=(input,actor=user)=>desktopCollaboration({api,input,authenticate:()=>actor});
  for (const key of ["sshWorkspace","pairedDevice","cloudWorkspace"]) await assert.rejects(call({},{...user,[key]:true}),{code:"LOCAL_USER_REQUIRED"});
  await assert.rejects(call({channelId:"c",senderSessionId:"session:a"}),{code:"INVALID_COLLABORATION_QUERY"});
  const directory=await call({});
  assert.equal(directory.roles[0].roleId,"r");
  const page=await call({channelId:"c",cursor:"80"});
  assert.equal(page.next,"60");
  assert.equal(JSON.stringify([directory,page]).includes("secret"),false);
});
