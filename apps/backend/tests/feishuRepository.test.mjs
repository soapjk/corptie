import { randomUUID } from "node:crypto";
import { rotateBotProfile } from "../src/feishu/rotateBotProfile.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Feishu repository follows Store connection replacement and outer rollback", async () => {
  const stores = [0, 1].map(() => new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-feishu-repository-config",
    manageProcessEnvironment: false
  }));
  const [store, replacement] = stores;
  let original;
  try {
    for (const item of stores) await item.initialize({ resolveDataPath: false });
    original = store.db;
    store.createFeishuBot({ id: "old", name: "Old", profile: "old", enabled: false });
    const repository = store.feishuRepository;
    store.db = replacement.db;
    assert.equal(store.feishuRepository, repository);
    assert.deepEqual(store.listFeishuBots(), []);
    const failure = new Error("outer rollback");
    assert.throws(() => store.runInTransaction(() => {
      store.createFeishuBot({ id: "rollback", name: "Rollback", profile: "rollback", enabled: false });
      throw failure;
    }), error => error === failure);
    assert.equal(store.getFeishuBot("rollback"), null);
    store.createFeishuBot({ id: "new", name: "New", profile: "new", enabled: false });
    assert.equal(replacement.getFeishuBot("new").name, "New");
    store.db = original;
    assert.equal(store.getFeishuBot("new"), null);
    assert.equal(store.getFeishuBot("old").name, "Old");
  } finally {
    if (original) store.db = original;
    for (const item of stores) await item.close();
  }
});

test("bot rotation stages a verified profile, conditionally swaps in the Store and preserves external profiles",async t=>{
  const store=new CorptieStore({dbPath:":memory:",configPath:"/unused-feishu-rotation",manageProcessEnvironment:false});
  await store.initialize({resolveDataPath:false});
  t.after(()=>store.close());
  const initial=store.createFeishuBot({id:"bot",name:"Demo",profile:"mine",appId:"cli_demo",enabled:false});
  const profiles=new Map([["mine",initial.appId]]);
  const removed=[];
  const gateway={store,cliPath:"fake",identityCliPath:"fake",
    listProfiles:async()=>[...profiles].map(([name,appId])=>({name,appId,brand:"feishu"}))};
  const cli={add:async(_,bot,name,secret)=>{
    assert.equal(secret,"not-returned");
    profiles.set(name,bot.appId);
  },remove:async(_,name)=>{profiles.delete(name);removed.push(name);},identity:async()=>({open_id:"same"})};
  const bot=()=>({...store.getFeishuBot("bot"),runtime:"stopped"});
  const rotate=(row,options={},check=async()=>{})=>rotateBotProfile(gateway,row,"not-returned",check,{...cli,...options});
  await assert.rejects(rotate({...bot(),remoteOpenId:"other"}),{code:"TARGET_CHANGED"});
  assert.equal(profiles.size,1);
  assert.equal(store.getFeishuBot("bot").profile,"mine");
  let count=0;
  await assert.rejects(rotate(bot(),{},async()=>{if(++count===2)store.updateFeishuBot("bot",{enabled:true});}),{code:"TARGET_CHANGED"});
  assert.deepEqual([...profiles.keys()],["mine"]);
  store.updateFeishuBot("bot",{enabled:false});
  assert.deepEqual(await rotate(bot()),{id:"bot",cleanupPending:false});
  const first=bot().profile;
  assert.equal(bot().managedProfile,true);
  assert.equal(bot().enabled,false);
  assert.equal(profiles.has("mine"),true);
  assert.equal(store.updateFeishuBot("bot",{profile:"corptie-"+randomUUID()},initial),null);
  assert.deepEqual(await rotate(bot()),{id:"bot",cleanupPending:false});
  assert.equal(removed.includes("mine"),false);
  assert.equal(removed.at(-1),first);
  assert.equal(profiles.has(first),false);
  const current=bot();
  assert.equal(profiles.get(current.profile),"cli_demo");
  await assert.rejects(rotate(current,{identity:async()=>{throw Error("not-returned");}}),
    e=>e.code==="FEISHU_UPDATE_UNCONFIRMED" && !e.message.includes("not-returned"));
  assert.equal(bot().profile,current.profile);
  const original=gateway.store;
  gateway.store={listFeishuBots:()=>original.listFeishuBots(),updateFeishuBot:()=>{throw Error("transport failure");}};
  await assert.rejects(rotate(current),{code:"FEISHU_UPDATE_UNCONFIRMED"});
  assert.equal(profiles.size,3);
});
