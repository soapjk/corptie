import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as next } from "node:timers/promises";
import { ConversationPersistence, writeConversationFact } from "../src/application/conversationPersistence.mjs";
import { readProviderIngressContext } from "../src/application/persistProviderFact.mjs";
import { createSessionChannelDeliveryOperation } from "../src/application/sessionChannelDeliveryOperation.mjs";

async function fixture(t, commands = {}) {
  const root = await mkdtemp(join(tmpdir(),"corptie-facts-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const reference = {sessionId:"chat", bindingId:"binding", routingVersion:1};
  const store = {dbPath:join(root,"test.sqlite"), ...commands};
  const warnings = [];
  const options = {root, activeReference: () => reference, warn: code => warnings.push(code)};
  const writes = store.conversationPersistence = new ConversationPersistence(store,options);
  return {store,writes,root,options,warnings,reference};
}
const busy = () => Object.assign(new Error("database unavailable"), {code:"STORE_WRITE_NOT_COMMITTED"});
const event = {bindingId:"binding", routingVersion:1, turnId:"A", type:"assistant.message.completed",
  payload:{item:{id:"final",type:"agentMessage",text:"answer",status:"completed"}}};

test("normal persistence uses the existing request ID once with no receipt read, timer or file write", async t => {
  let commands = 0;
  const {store,writes,root} = await fixture(t,{command(method,args,options) {
    assert.equal(method,"ingestProviderEvent");
    assert.equal(args[0],event);
    assert.ok(options.requestId);
    commands++;
    return {status:"applied"};
  }});
  assert.deepEqual(await writeConversationFact(store,"ingestProviderEvent",[event]),{status:"applied"});
  assert.equal(commands,1);
  assert.equal(writes.pending.size,0);
  assert.equal(writes.timer,undefined);
  assert.deepEqual(await readdir(root),[]);
});

test("one real operation probes a failed database, including pending ingress reads, beyond five minutes", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const attempts = [];
  let offline = true;
  const {store,writes,reference} = await fixture(t,{
    readProviderIngressContext() { attempts.push("context"); if(offline) throw busy(); return {ok:true}; },
    command(method,args) { attempts.push(args[0].type); return "saved"; }
  });
  const record = writes.stageEvent(event,reference);
  const context = readProviderIngressContext(store,"test","thread",true);
  await next();
  const save = writes.commit(record,context);
  const other = writeConversationFact(store,"ingestProviderEvent",[{...event,type:"turn.completed"}]);
  await writes.saving;
  const files = await readdir(writes.directory);
  assert.equal(files.length,2);
  assert.equal((await stat(join(writes.directory,files[0]))).mode & 0o777,0o600);
  assert.equal(writes.live("chat").length,1);
  reference.routingVersion++;
  assert.deepEqual(writes.live("chat"),[]);
  for (const seconds of [1,2,4,8,...Array(21).fill(15)]) {
    const before = attempts.length;
    t.mock.timers.tick(seconds*1000-1);
    await next();
    assert.equal(attempts.length,before);
    t.mock.timers.tick(1);
    await next();
    assert.equal(attempts.length,before+1);
    assert.equal(attempts.at(-1),"context");
  }
  offline = false;
  t.mock.timers.tick(15_000);
  await Promise.all([context,save,other]);
  assert.equal(writes.pending.size,0);
  assert.deepEqual(await readdir(writes.directory),[]);
  const count = attempts.length;
  t.mock.timers.tick(300_000);
  assert.equal(attempts.length,count);
});

test("an unknown acknowledgement is verified on the same receipt and never reissued after commit", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  let id, calls = 0, lookups = 0;
  const {writes,store} = await fixture(t,{
    command(method,args,{requestId}) {
      id = requestId;
      calls++;
      throw Object.assign(new Error("lost acknowledgement"),{requestId,code:"STORE_UNAVAILABLE",causeCode:"STORE_READ_TIMEOUT"});
    },
    readStoreWriteReceipt(requestId) {
      assert.equal(requestId,id);
      lookups++;
      return {method:"ingestProviderEvent",resultJson:JSON.stringify({value:{status:"applied"}})};
    }
  });
  const saving = writeConversationFact(store,"ingestProviderEvent",[event]);
  await next();
  await writes.saving;
  t.mock.timers.tick(1000);
  assert.deepEqual(await saving,{status:"applied"});
  assert.deepEqual([calls,lookups],[1,1]);
  assert.deepEqual(await readdir(writes.directory),[]);
});

test("file failure keeps memory available and restart ignores foreign methods and database paths", async t => {
  const {writes,root,store,options,warnings,reference} = await fixture(t);
  await writeFile(writes.directory,"disk unavailable");
  const record = writes.stageEvent(event,reference);
  await writes.close();
  assert.equal(writes.pending.size,1);
  assert.equal(warnings.length,1);
  await rm(writes.directory);
  await writes.close();
  const id = record.requestId;
  await writeFile(join(writes.directory,"1-1-"+id+".json"),JSON.stringify({method:"sendMessage",args:[],requestId:id}));
  const different = new ConversationPersistence({...store,dbPath:join(root,"other")},options);
  await different.restore();
  assert.equal((await readdir(writes.directory)).length,2);
  let commands = 0;
  const restored = new ConversationPersistence({...store,readStoreWriteReceipt:()=>null,command(method) {
    commands++; assert.equal(method,"ingestProviderEvent");
  }},options);
  await restored.restore();
  assert.equal(commands,1);
  assert.deepEqual(warnings.slice(1),["RECOVERY_RECORD_INVALID"]);
});

test("a collaboration result survives an outage after submission without preparing or sending a second time", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  let sent = 0, settled = 0, claimed = 0;
  const {store, writes, reference} = await fixture(t,{
    query:()=> "idle",
    command(method, args) {
      if(method==="prepareSessionChannelDeliveryDispatch"){
        claimed++;
        assert.equal(args[2],true);
        return {text:"work",metadata:{deliveryId:"msg"},effectId:"effect",claimId:"claim"};
      }
      assert.equal(method,"settleCoordinationDeliveryDispatch");
      assert.equal(args[0].turnId,"A");
      if (++settled===1) throw busy();
      return {status:"delivered"};
    }
  });
  const operation=createSessionChannelDeliveryOperation({store,now:()=>"time",readySession:()=>({reference}),
    sendMessage:async (id,text,source,options)=>{
      assert.equal(options.activeAdmission.reference,reference);
      sent++;
      options.onChannelAccepted("A");
      return {result:{turnId:"A"}};
    }});
  const sending = operation.dispatchSessionChannelDelivery("msg",{providerSessionId:"chat"});
  await next();
  await writes.saving;
  assert.equal(sent,1);
  assert.equal((await readdir(writes.directory)).length,1);
  t.mock.timers.tick(1000);
  assert.equal((await sending).status,"delivered");
  assert.deepEqual([sent,claimed,settled],[1,1,2]);
});

test("legacy queued messages for a removed session are retired and new queues follow the selected root", async t => {
  const {store,writes,reference,options,root} = await fixture(t);
  writes.stageEvent(event,reference);
  await writes.close();
  const directory = join(root,"volume","state","PendingMessages");
  const current = new ConversationPersistence({...store,readStoreWriteReceipt:()=>null,command() {
    throw Object.assign(new Error("gone"),{code:"SESSION_NOT_FOUND"});
  }}, {...options,directory});
  await current.restore();
  assert.deepEqual(await readdir(writes.directory),[]);
  assert.equal(current.pending.size,0);
  const next = current.stageEvent(event,reference);
  await current.close();
  assert.ok((await readdir(directory)).some(file => file.endsWith(next.requestId + ".json")));
});
