import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { desktopProviderSetup } from "../src/application/desktopProviderSetup.mjs";
import { resolveProjectDirectory } from "../src/application/clientProjectDirectories.mjs";
import { captureHostRoots, hostDirectoryPolicy } from "../src/runtime/windowsHostDirectories.mjs";
import { ensureProviderMemoryLink } from "../src/runtime/corptieAgentMemory.mjs";
import { linkSharedAgentConfiguration } from "../src/runtime/sharedAgentConfiguration.mjs";

async function temporary(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "corptie-desktop-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("only local owner may pick a project outside the shared roots", async t => {
  const root = await temporary(t);
  const shared = join(root, "projects");
  await mkdir(shared);
  const store = { hostDirectories: hostDirectoryPolicy(await captureHostRoots([shared])) };
  const owner = await resolveProjectDirectory(root, store, { desktopOwner: true });
  assert.equal(owner.path, root);
  for (const identity of [undefined, { sshWorkspace: true, workspaceOwner: true }, { pairedDevice: true }]) {
    await assert.rejects(resolveProjectDirectory(root, store, identity), { code: "DIRECTORY_OUTSIDE_ROOT" });
    assert.equal((await resolveProjectDirectory(shared, store, identity)).path, shared);
  }
});

test("managed memory and shared configuration work for an ordinary desktop user", async t => {
  const root = await temporary(t);
  const source = join(root, "instructions"), dest = join(root, "provider", "AGENTS.md");
  await writeFile(source, "managed");
  await mkdir(join(root, "provider"));
  await writeFile(dest, "custom");
  assert.equal(await ensureProviderMemoryLink(source, dest), true);
  assert.equal(await readFile(dest + ".pre-unified-memory", "utf8"), "custom");
  assert.equal(await ensureProviderMemoryLink(source, dest), false);
  await writeFile(source, "updated");
  assert.equal(await readFile(dest, "utf8"), "updated");
  const opts = { mainPath: root, targetPath: join(root, "worktree"), paths: ["provider", "instructions"],
    execFile: async () => { throw Error("untracked"); } };
  assert.deepEqual((await linkSharedAgentConfiguration(opts)).linked, opts.paths);
  assert.deepEqual((await linkSharedAgentConfiguration(opts)).alreadyLinked, opts.paths);
});

test("the selected official account is enabled once after login, without leaking profile details", async () => {
  const changes = [];
  let ready = false;
  const setup = { state: { completed: false }, isEnabled: () => !!changes.length,
    async saveSettings(_, { prepare }) { changes.push(await prepare()); },
    async complete() { this.state.completed = true; },
    async accountOperation(provider, input) {
      assert.equal(provider, "codex-app-server");
      const accounts = { accounts: ready ? [{ id: "a", accountLabel: "Alice", isDefault: true,
        canSelect: true, canReauthorize: true, credentialPath: "private" }] : [], candidates: ["private"] };
      if (!input) return accounts;
      if (input.action === "login") return { accounts, flow: { id: "internal", authUrl: "https://auth.openai.com/" } };
      assert.equal(input.loginId, "internal");
      return { accounts, accountId: ready ? "a" : null, flow: { state: ready ? "completed" : "pending" } };
    } };
  const call = desktopProviderSetup(setup);
  assert.equal((await call({ action: "login" })).pending, true);
  assert.equal((await call({ action: "account" })).pending, true);
  assert.deepEqual(changes, []);
  ready = true;
  const state = await call({ action: "account" });
  assert.equal(state.enabled, true);
  assert.equal(state.pending, false);
  assert.equal(state.accounts[0].name, "Alice");
  assert.doesNotMatch(JSON.stringify(state), /private|internal|credential/);
  assert.equal(setup.state.completed, true);
  await call({ action: "account" });
  assert.deepEqual(changes, [{ providers: [{ providerId: "codex-app-server", enabled: true, accountId: "a" }] }]);
});

test("desktop account operations use only confirmed file selections and never change the default implicitly",async()=>{
  const account={id:"other",accountLabel:"Alice",canSelect:true,canReauthorize:true,canDelete:true,
    name:"Local",sessionCount:0,credentialPath:"private",runtimeDirectory:"hidden"};
  const inventory={capabilities:{import:true,rename:true},sourceKinds:["file"],accounts:[account],activeLogin:null};
  const calls=[];
  const call=desktopProviderSetup({
    isEnabled:()=>true,saveSettings:()=>assert.fail("unexpected account selection"),
    async accountOperation(provider,input) {
      assert.equal(provider,"codex-app-server");
      if(!input)return structuredClone(inventory);
      calls.push(input);
      if(input.action==="rename")account.name=input.name;
      if(input.action==="delete")inventory.accounts=[];
      return {accounts:inventory,accountId:account.id};
    }
  });
  const review=()=>call({action:"accountReview"});
  const action=async fields=>call({action:"editAccount",id:account.id,revision:(await review()).revision,confirmed:true,...fields});
  const state=await review();
  assert.equal(state.canImport,true);
  assert.doesNotMatch(JSON.stringify(state),/private|hidden|credentialPath/);
  await action({op:"renameAccount",name:"New name"});
  await assert.rejects(action({op:"removeAccount",revision:state.revision,listingOnly:false}),/ACCOUNT_CHANGED/);
  const path="D:/测试 1/auth.json";
  for(const bad of ["relative.json","//server/login.json","C:/auth.txt","C:/auth.json:secret.json"])
    await assert.rejects(action({op:"importAccount",path:bad}),/CAPABILITY_UNSUPPORTED/);
  await action({op:"importAccount",path});
  await action({op:"importAccount",path,id:null});
  account.isDefault=true;
  await assert.rejects(action({op:"removeAccount",listingOnly:false}),/CAPABILITY_UNSUPPORTED/);
  account.isDefault=false;
  inventory.activeLogin={id:"pending"};
  await assert.rejects(action({op:"removeAccount",listingOnly:false}),/CODEX_LOGIN_PENDING/);
  inventory.activeLogin=null;
  await assert.rejects(action({op:"removeAccount",listingOnly:true}),/CAPABILITY_UNSUPPORTED/);
  await action({op:"removeAccount",listingOnly:false});
  assert.deepEqual(calls,[
    {action:"rename",accountId:"other",name:"New name"},
    {action:"import",source:{kind:"file",path},accountId:"other"},
    {action:"import",source:{kind:"file",path}},
    {action:"delete",accountId:"other"}
  ]);
  assert.equal((await review()).accounts.length,0);
});

test("desktop engine setup binds the reviewed program and uses only supported official sources",async()=>{
  const runtimeSettings={adapters:{"claude-sdk":{sourceKinds:["file","settings"],runtimeDirectory:"C:/Claude"},
    antigravity:{runtimeDirectory:"D:/AG"},openclacky:{runtimeDirectory:"D:/OC"}},sources:{}};
  const writes=[],checks=[];
  let program="C:/engine.exe", enabled=true, checking=false;
  const call=desktopProviderSetup({
    runtimeSettings,
    provider:id=>({id,name:id,probe:()=>{},...(id==="codex-app-server" &&
      {accounts:{},resolveEnvironment:()=>({home:"C:/Codex"})})}),
    row:async p=>({enabled,checkState:checking?"checking":"unchecked",executable:true,path:program,
      runtime:{source:runtimeSettings.sources[p.id]}}),
    saveSettings:async(_,options)=>{
      const {providers:[choice]}=await options.prepare();
      writes.push(choice);
      runtimeSettings.sources[choice.providerId]=choice.source;
    },
    check:async input=>{checks.push(input);return {checkState:"available",message:"PRIVATE",runtime:{source:"PRIVATE"}};}
  });
  for (const providerId of ["codex-app-server","claude-sdk","antigravity","openclacky"]) {
    const request=(op,fields={})=>call({action:"engineSetup",op,providerId,...fields});
    const {directory}=await request("openRuntime");
    assert.ok(directory.endsWith({"codex-app-server":"Codex","claude-sdk":"Claude",antigravity:"AG",openclacky:"OC"}[providerId]));
    const {revision}=await request("review");
    const base={revision,confirmed:true};
    await assert.rejects(request("checkEngine",{...base,confirmed:false}),/TARGET_CHANGED/);
    program="C:/different.exe";
    await assert.rejects(request("checkEngine",base),/TARGET_CHANGED/);
    program="C:/engine.exe";
    assert.deepEqual(await request("checkEngine",base),{outcome:"available"});
    const source={...base,kind:"file",path:"D:/.credentials.json"};
    if(providerId==="claude-sdk") {
      await assert.rejects(request("setSource",{...source,kind:"any"}),/CAPABILITY_UNSUPPORTED/);
      assert.deepEqual(await request("setSource",source),{outcome:"updated"});
      await assert.rejects(request("setSource",source),/TARGET_CHANGED/);
      const next=await request("review");
      await request("setSource",{...source,revision:next.revision,kind:"settings",path:"D:/settings.json"});
    } else await assert.rejects(request("setSource",source),/CAPABILITY_UNSUPPORTED/);
  }
  assert.deepEqual(writes.map(p=>[p.providerId,p.source.kind,p.enabled,p.confirmSource]),
    [["claude-sdk","file",true,true],["claude-sdk","settings",true,true]]);
  assert.equal(checks.length,4);
  assert.ok(checks.every(row=>row.path===program && row.checkId));
  checking=true;
  await assert.rejects(call({action:"engineSetup",op:"review",providerId:"claude-sdk"}),/CONFIGURATION_BUSY/);
  await assert.rejects(call({action:"engineSetup",op:"openRuntime",providerId:"unknown"}),/CAPABILITY_UNSUPPORTED/);
});
