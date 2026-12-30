import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";
import { workspacePath } from "../src/application/hostWorkspaceRelay.mjs";

const desktop = { deviceId: "desktop-session-sync", desktopOwner: true, serverId: "target" };
const remote = { deviceId: "remote", sshWorkspace: true, serverId: "target" };
const root = "/client/v1/sessions/logical:a";
const withdraw = "/messages/message:a/withdraw";

function fixture(identity = desktop) {
  const calls = [];
  const sessionAPI = new ClientSessionAPI({
    store: { getSessionItem: async () => ({ type: "userMessage", withdrawnMessage: { text: "draft",
      images: [{ referenceId: "image:1", originalPath: "private" }] } }) },
    messageStore: { initializeReliableMessageSchema() {} }, imageUploads: {},
    readSession: async id => {
      assert.equal(id, "logical:a");
      return { session: {}, sessionId: "session:a", logical: { logicalSessionId: id, routingVersion: 4 } };
    },
    withdrawUserMessage: async (id, messageId) => {
      calls.push([id, messageId]);
      return { schemaVersion: 1, messageId, status: "withdrawn" };
    },
    manageTurnChanges: async (...args) => { calls.push(args); return { ok: true, tool: "git" }; },
    inspector: { readScope() {}, command: async () => { calls.push("ability"); return { ok: true }; } }
  });
  const gateway = Object.assign(Object.create(ClientDeviceGateway.prototype), {
    authenticateRequest: () => identity, sessionAPI, sockets: new Map(), resourceWritesAllowed: true, inspectorEvents: { invalidate() {} }
  });
  async function dispatch(path, input = {}, method = "POST", headers = {}) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), {
      method, url: root + path, headers: { "content-type": "application/json", ...headers }
    });
    let status, body;
    await gateway.handle(request, { writeHead: code => { status = code; }, end: data => { body = JSON.parse(data); } });
    return { status, body };
  }
  return { dispatch, gateway, sessionAPI, calls };
}

for (const identity of [desktop, remote, { deviceId: "phone", pairedDevice: true, serverId: "target" },
  { deviceId: "cloud", pairedDevice: true, cloudWorkspace: true, serverId: "target" }]) {
  test(identity.deviceId + " uses one owner-bound route for withdrawal, restoration, review and undo", async () => {
    const { dispatch, calls } = fixture(identity);
    assert.equal((await dispatch(withdraw)).body.status, "withdrawn");
    assert.deepEqual(calls[0], ["session:a", "message:a"]);
    assert.deepEqual((await dispatch(withdraw + "n", {}, "GET")).body,
      { schemaVersion: 1, messageId: "message:a", text: "draft", images: [{ referenceId: "image:1" }] });
    for (const action of ["undo", "review"]) {
      const path = "/turns/turn:a/changes/" + action;
      assert.equal(workspacePath("POST", root + path), true);
      assert.equal((await dispatch(path, { expectedRoutingVersion: 3 })).body.code, "STALE_SESSION_ROUTE");
      assert.equal((await dispatch(path, { expectedRoutingVersion: 4 })).body.tool, "git");
      assert.deepEqual(calls.at(-1), ["session:a", "turn:a", action,
        { source: "device", expectedLogicalSessionId: "logical:a", expectedRoutingVersion: 4 }]);
    }
    assert.equal(calls.length, 3);
  });
}

test("relay and gateway reject invalid scope, stale devices, browser writes and preview mutations", async () => {
  assert.equal(workspacePath("POST", root + withdraw), true);
  assert.equal(workspacePath("GET", root + withdraw + "n"), true);
  assert.equal(workspacePath("GET", root + withdraw), false);
  assert.equal(workspacePath("POST", root + "/messages/%2e%2e/withdraw"), false);
  assert.equal(workspacePath("POST", root + "/inspector/commands"), true);
  const { dispatch, gateway, sessionAPI, calls } = fixture(remote);
  const phone = fixture({ deviceId: "paired" });
  assert.equal((await phone.dispatch(withdraw)).status, 403);
  await assert.rejects(sessionAPI.ownerOperation(remote, "logical:a", "message:a", "withdraw", null,
    () => ({ ...remote, serverId: "other" })), { code: "DEVICE_AUTH_CHANGED" });
  sessionAPI.withdrawUserMessage = async () => { throw Object.assign(new Error("dispatched"),
    { code: "MESSAGE_MAY_HAVE_BEEN_RECEIVED", status: 409, statusCode: 409 }); };
  assert.equal((await dispatch(withdraw)).body.code, "MESSAGE_MAY_HAVE_BEEN_RECEIVED");
  gateway.resourceWritesAllowed = false;
  for (const path of [withdraw, "/turns/turn:a/changes/undo", "/inspector/commands", "/composer"]) {
    assert.equal((await dispatch(path)).body.code, "CAPABILITY_UNAVAILABLE");
    assert.equal((await dispatch(path, {}, "POST", { origin: "https://example.invalid" })).body.code, "REQUEST_NOT_ALLOWED");
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(phone.calls, []);
});

test("inline turn review is owner-only and binds undo to a reviewed change", async () => {
  const path = "/turns/turn:a/changes/";
  const request = { expectedRoutingVersion:4 };
  const { dispatch, sessionAPI } = fixture();
  const version = "a".repeat(64);
  assert.equal((await fixture({pairedDevice:true}).dispatch(path+"preview",request)).status,403);
  assert.equal((await dispatch(path+"preview",request)).body.code,"CAPABILITY_UNSUPPORTED");
  sessionAPI.supportsTurnChanges = () => true;
  sessionAPI.manageTurnChanges = async (id, turn, action, context) => {
    assert.equal(id,"session:a");
    assert.equal(context.inline,true);
    context.authorize();
    if (action==="review") return {ok:true,preview:{paths:["a"],changeRevision:version,diff:"changed",
      truncated:false,historical:false,undoAvailable:true,private:"hidden"}};
    assert.equal(context.expectedChangeRevision,version);
    return {ok:true};
  };
  const response = await dispatch(path+"preview",request);
  assert.equal(response.body.changeRevision,version);
  assert.equal(response.body.undoAvailable,true);
  assert.ok(!("private" in response.body));
  assert.equal((await dispatch(path+"undo-reviewed",{...request,expectedChangeRevision:"bad"})).status,400);
  assert.equal((await dispatch(path+"undo-reviewed",{...request,expectedChangeRevision:version})).body.action,"undo-reviewed");
});

test("workspace history is paged, owner only, read only and projects no provider bindings or paths",async()=>{
  const {sessionAPI,dispatch,gateway}=fixture();
  const route="/workspace-history";
  const logicalSession={logicalSessionId:"logical:a",legacySessionId:"session:a",activeBinding:{bindingId:"current"}};
  sessionAPI.store.readClientSessionWorkspaceInventory=async()=>({logicalSession,history:[
    ...Array.from({length:41},(_,i)=>({bindingId:"old:"+i,providerId:"engine",state:"historical",readOnly:true,
      providerThreadId:"PRIVATE",boundCwd:"PRIVATE",createdAt:"today"})),
    {bindingId:"current",state:"active",readOnly:false}
  ]});
  sessionAPI.store.readClientBindingSnapshot=async(session,logical,binding,{before})=>{
    assert.deepEqual([session,logical,binding,before],["session:a","logical:a","old:1","last"]);
    return {bindingId:binding,items:Array.from({length:41},(_,i)=>({id:"message:"+i,type:"agentMessage",text:"ok",rawMetadataJSON:'{"token":"PRIVATE"}'}))};
  };
  const get=path=>dispatch(route+path,{},"GET");
  const list=await get("");
  assert.equal(list.status,200);
  assert.equal(list.body.history.length,40);
  assert.equal(list.body.nextBefore,"old:1");
  assert.doesNotMatch(JSON.stringify(list.body),/current|PRIVATE/);
  assert.equal((await get("?before=old:1")).body.history.length,1);
  const page=await get("?binding=old:1&before=last");
  assert.equal(page.body.items.length,40);
  assert.equal(page.body.nextBefore,"message:1");
  assert.equal(page.body.readOnly,true);
  assert.doesNotMatch(JSON.stringify(page.body),/PRIVATE|rawMetadata/);
  assert.equal((await get("?binding=a&binding=b")).status,400);
  assert.ok((await dispatch(route)).status>=400);
  assert.equal(workspacePath("GET",root+route,false),false);
  assert.equal(workspacePath("GET",root+route,true),true);
  assert.equal(workspacePath("POST",root+route,true),false);
  assert.equal(workspacePath("POST","/client/v1/worktrees/jobs/j/actions/decide-collision",true),true);
  assert.equal(workspacePath("POST","/client/v1/worktrees/jobs/j/actions/decide-collision",false),false);
  gateway.authenticateRequest=()=>({...desktop,desktopOwner:false,pairedDevice:true});
  assert.equal((await get("")).status,403);
  await assert.rejects(sessionAPI.workspaceHistory(desktop,"logical:a",new URLSearchParams(),()=>({...desktop,deviceId:"changed"})),
    error=>error.code==="DEVICE_AUTH_CHANGED");
});

test("local external comparison requires the exact reviewed seat, routing version, file index and tool", async()=>{
  const path="/turns/turn:a/changes/compare-reviewed";
  const input={tool:"vscode",fileIndex:1,expectedChangeRevision:"a".repeat(64),confirmed:true,expectedRoutingVersion:4};
  assert.equal(workspacePath("POST",root+path),false);
  for (const actor of [remote,{...desktop,pairedDevice:true},{...desktop,desktopOwner:false}]) {
    const {dispatch,calls}=fixture(actor);
    assert.equal((await dispatch(path,input)).status,403);
    assert.equal(calls.length,0);
  }
  const {dispatch,sessionAPI}=fixture();
  sessionAPI.supportsTurnChanges=()=>true;
  let calls=0;
  sessionAPI.manageTurnChanges=async(id,turn,action,context)=>{
    calls++;
    assert.equal(id,"session:a");
    assert.equal(action,"review");
    assert.equal(turn,"turn:a");
    assert.equal(context.inline,true);
    assert.equal(context.expectedChangeRevision,input.expectedChangeRevision);
    assert.deepEqual(context.localComparison,{tool:"vscode",fileIndex:1});
    context.authorize();
    return {ok:true,tool:"vscode",secret:"not returned"};
  };
  for(const update of [{tool:"another.exe"},{fileIndex:200},{fileIndex:-1},{confirmed:false},{expectedChangeRevision:"bad"},
    {expectedRoutingVersion:3},{path:"private"}])assert.notEqual((await dispatch(path,{...input,...update})).status,200);
  assert.equal(calls,0);
  assert.deepEqual((await dispatch(path,input)).body,{schemaVersion:1,turnId:"turn:a",action:"compare-reviewed",tool:"vscode",fileIndex:1});
  assert.equal(calls,1);
});
