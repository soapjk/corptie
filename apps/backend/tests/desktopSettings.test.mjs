import { AssistantService } from "../src/application/assistantService.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { ClientManagementSettings } from "../src/application/clientManagementSettings.mjs";

const noop = () => {};
const hash = "a".repeat(64);
function setup(deps) {
  const service = new ClientManagementSettings({
    emit:noop, settings:{settings:()=>({})}, ...deps
  });
  const run = (action, input, id="desktop", revalidate=noop) =>
    service.write(["local",action],input,id,revalidate,true);
  return {run,service};
}

test("desktop-only settings require the authenticated local owner even with a valid token", async () => {
  const {service} = setup({});
  for (const action of ["scan","preview","install","bot","form","cancel-form","inspect","maintain","assistant","mcp-register","mcp-credentials","bot-credentials"]) {
    await assert.rejects(service.write(["local",action],{},"other",noop,false),{code:"CAPABILITY_UNSUPPORTED"});
    await assert.rejects(service.write(["local",action,"unknown"],{},"desktop",noop,true),{code:"CAPABILITY_UNSUPPORTED"});
  }
});

test("a local Skill preview does not grant another device, change package type or repeat an install", async () => {
  const installs = [], events = [];
  const {run} = setup({skills:{
    discover: async () => ({candidates:[{manifestName:"alpha",relativePath:"skills/alpha",secret:"never"}]}),
    previewInstall: async input => {
      assert.equal(input.sourceSubpath,"skills/alpha");
      return {manifestName:"alpha",packageHash:hash,existingSkillIds:["alpha-id"]};
    },
    get: async () => ({sourceType:"local",packageRevision:"revision"}),
    update: async (skillId,input) => { installs.push(input); return {skillId}; }
  },emit:e=>events.push(e)});
  const scan = await run("scan",{kind:"skill",source:tmpdir()});
  assert.deepEqual(scan.candidates,[{index:0,name:"alpha",location:"skills/alpha"}]);
  const selected = {token:scan.token,index:0};
  await assert.rejects(run("preview",selected,"other"),{code:"TARGET_CHANGED"});
  const preview = await run("preview",selected);
  assert.equal(preview.update,true);
  const confirm = {kind:"skill",token:preview.token,confirmed:true};
  await assert.rejects(run("install",{...confirm,kind:"mcp"}),{code:"TARGET_CHANGED"});
  await assert.rejects(run("install",{...confirm,source:"elsewhere"}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(run("install",{...confirm,confirmed:false}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(run("install",confirm,"other"),{code:"TARGET_CHANGED"});
  assert.equal(installs.length,0);
  const receipt = await run("install",confirm);
  assert.deepEqual(receipt,{kind:"skill",id:"alpha-id",token:preview.token});
  await assert.rejects(run("install",confirm),{code:"TARGET_CHANGED"});
  assert.equal(installs.length,1);
  assert.equal(installs[0].expectedPackageRevision,"revision");
  assert.equal(installs[0].expectedPackageHash,hash);
  assert.deepEqual(events,["SkillChanged"]);
});

test("MCP package discovery redacts commands and credentials and pins the local selection", async () => {
  let registration, current = [];
  const {run} = setup({mcp:{
    discoverPackage: async () => ({contentHash:hash,candidates:[
      {serverName:"locked",transport:"http",requiresConfiguration:true,headers:{token:"never"}},
      {serverName:"server",transport:"stdio",command:"never",env:{key:"never"}}
    ]}),
    list: async () => current,
    registerPackage: async input => { registration=input; return {serverId:"server-id"}; }
  }});
  const scan = await run("scan",{kind:"mcp",source:tmpdir()});
  assert.doesNotMatch(JSON.stringify(scan),/never|command|headers|source/);
  await assert.rejects(run("preview",{token:scan.token,index:0}),{code:"INVALID_SETTINGS_INPUT"});
  const selected = {token:scan.token,index:1};
  current=[{name:"server",sourceKind:"local_package",sourceLocator:tmpdir(),hasCredentials:true,transport:"stdio",configRevision:1}];
  await assert.rejects(run("preview",selected),{code:"MCP_PACKAGE_CHANGED"});
  current=[];
  const preview = await run("preview",selected);
  assert.equal(preview.update,false);
  const confirm = {token:preview.token,kind:"mcp",confirmed:true};
  let calls=0;
  await assert.rejects(run("install",confirm,"desktop",()=>{if (++calls>1) throw Error("revoked");}),/revoked/);
  assert.equal(registration,undefined);
  const {token} = await run("preview",selected);
  await run("install",{...confirm,token});
  assert.deepEqual(registration,{source:tmpdir(),sourceType:"local",expectedContentHash:hash,serverName:"server",installRequestId:token});
});

test("bot pairing never exposes account identifiers and changes only the reviewed binding or assignment",async () => {
  const binding = {id:"binding",botId:"bot",openId:"never",chatId:"never",verifiedAt:new Date().toISOString()};
  const bot = {id:"bot",name:"Bot",enabled:true,connectionStatus:"connected",assignment:{id:"assignment"},bindings:[binding]};
  const calls=[];
  const {run,service}=setup({gateway:{
    listBots:async()=>[bot],getBot:async()=>bot,
    releaseSession:async(id,target)=>{calls.push([id,target]);return {id:target};},
    createPairingCode:async()=>({code:"000123",expiresAt:new Date(Date.now()+60000).toISOString(),token:"never"})
  },store:{revokeFeishuBinding:async(...args)=>calls.push(args)}});
  const read=async local=>(await service.read(["gateway"],new URLSearchParams(),local)).bots[0];
  assert.equal((await read(false)).pairing,undefined);
  const {pairing}=await read(true);
  assert.doesNotMatch(JSON.stringify(pairing),/never/);
  const base={id:"bot",revision:pairing.revision,confirmed:true};
  const result=await run("bot",{...base,operation:"pair",target:null});
  assert.equal(result.code,"000123");
  assert.equal(result.token,undefined);
  const release={...base,operation:"release",target:"assignment"};
  await assert.rejects(run("bot",{...release,target:"another"}),{code:"TARGET_CHANGED"});
  await run("bot",release);
  await run("bot",{...base,operation:"unbind",target:"binding"});
  assert.deepEqual(calls,[["bot","assignment"],["binding",{botId:"bot",assignmentId:"assignment",verifiedAt:binding.verifiedAt}]]);
  binding.verifiedAt="new";
  await assert.rejects(run("bot",release),{code:"TARGET_CHANGED"});
});

test("form assistance uses the shared schema and returns editable values without changing privileges", async () => {
  const roles={name:"Writer",description:"Write",systemPrompt:"Help with writing"};
  let response={...roles,capabilities:"never"};
  const {run}=setup({backgroundAgentService:{run:async params=>{
    assert.equal(params.permissionProfile,"read-only");
    assert.equal(params.purpose,"assist-form-draft");
    return {text:JSON.stringify(response)};
  }}});
  const base={requestId:randomUUID(),formType:"agent",currentValues:roles,prompt:"improve"};
  assert.deepEqual((await run("form",base)).fields,roles);
  await assert.rejects(run("form",{...base,currentValues:{...roles,skillIds:[]}}),{code:"INVALID_SETTINGS_INPUT"});
  response={name:"Project",profile:"general",description:"",tags:""};
  const project={...base,formType:"project",currentValues:{name:""}};
  assert.deepEqual((await run("form",project)).fields,{name:"Project"});
  response.profile="invalid";
  await assert.rejects(run("form",project),{code:"INVALID_GENERATED_DRAFT"});
  response={title:"1Invalid"};
  await assert.rejects(run("form",{...base,formType:"workerSession",currentValues:{title:""}}),{code:"INVALID_GENERATED_DRAFT"});
});

test("only the requesting device can cancel a draft and late results are discarded", async () => {
  let finish, signal;
  const {run}=setup({backgroundAgentService:{run:params=>{signal=params.signal;return new Promise(resolve=>{finish=resolve;});}}});
  const requestId=randomUUID();
  const input={requestId,formType:"workerSession",prompt:"plan",currentValues:{title:""}};
  const work=run("form",input);
  await assert.rejects(run("form",input),{code:"CONFIGURATION_BUSY"});
  await run("cancel-form",{requestId},"other");
  assert.equal(signal.aborted,false);
  await run("cancel-form",{requestId});
  assert.equal(signal.aborted,true);
  finish({text:JSON.stringify({title:"Plan"})});
  await assert.rejects(work,{code:"TARGET_CHANGED"});
});

test("desktop assistant reads only active local data and cannot execute mutating intents",async()=>{
  const store={
    listAgents:async()=>[{name:"Designer",systemPrompt:"never"}],
    readUserMemoryPage:async query=>{
      assert.equal(query.global,true);
      assert.equal(query.status,"active");
      return {items:[{content:"visible"},{content:"never",revoked_at:"earlier"}]};
    }
  };
  const assistantService=new AssistantService({store,intentResolver:()=>assert.fail("no remote parsing")});
  assistantService.execute=()=>assert.fail("no dispatch");
  const {run}=setup({assistantService,store});
  const ask=content=>run("assistant",{requestId:randomUUID(),content});
  const roles=await ask("列出智能体");
  assert.match(roles.text,/Designer/);
  assert.doesNotMatch(roles.text,/never/);
  const memory=await ask("查记忆");
  assert.match(memory.text,/visible/);
  assert.doesNotMatch(memory.text,/never/);
  for (const phrase of ["建项目 测试","删除智能体 Designer","创建智能体 Designer"])
    assert.match((await ask(phrase)).text,/确认/);
  await assert.rejects(run("assistant",{requestId:randomUUID(),content:"hello",sessionId:"project"}),{code:"INVALID_SETTINGS_INPUT"});
});

test("installation history includes only safe metadata and permits rollback to displayed revisions",async()=>{
  const calls=[];
  const server={name:"Local MCP",serverId:"local",configRevision:2,sourceKind:"local_package",
    hasCredentials:true,command:"never",lastCheckStatus:"available",toolCount:2};
  const {run}=setup({mcp:{
    get:async()=>server,
    deletionImpact:async()=>({assignedAgents:[{name:"Agent",agentId:"never"}],configRevision:2,canRemove:true,credentialReferences:1}),
    runtimeEvents:async()=>[{createdAt:"today",stage:"tools-list",status:"failed",errorCode:"never",bindingId:"never"}],
    listPackageVersions:async()=>[{revision:2,current:true},{revision:1,packageHash:hash,retainedAt:"today",sourceLocator:"never",credentialsAvailable:true}],
    rollbackPackage:async (id,input)=>{calls.push(input);return server;}
  }});
  const input={id:"local",kind:"mcp"};
  const detail=await run("inspect",input);
  assert.doesNotMatch(JSON.stringify(detail),/never/);
  assert.deepEqual(detail.versions,[{revision:1,hash,retainedAt:"today",usesCredentials:true}]);
  const commit={...input,confirmed:true,token:detail.token,operation:"rollback",targetRevision:1};
  await assert.rejects(run("maintain",{...commit,id:"other"}),{code:"TARGET_CHANGED"});
  await assert.rejects(run("maintain",{...commit,targetRevision:3}),{code:"INVALID_SETTINGS_INPUT"});
  assert.deepEqual(calls,[]);
  const {token}=await run("inspect",input);
  await run("maintain",{...commit,token});
  assert.deepEqual(calls,[{expectedConfigRevision:2,targetRevision:1}]);
  await assert.rejects(run("maintain",{...commit,token}),{code:"TARGET_CHANGED"});
});

test("a running Skill and built-in Computer Use cannot be removed through forged confirmations",async()=>{
  const {run}=setup({
    skills:{get:async()=>({skillId:"test",name:"test"}),deletionImpact:async()=>({
      affectedAgents:[],canDelete:false,activeSessionCount:1})},
    mcp:{get:async()=>({serverId:"test",name:"test",builtin:true,configRevision:1}),
      deletionImpact:async()=>({configRevision:1,canRemove:true,assignedAgents:[]}),runtimeEvents:async()=>[]}
  });
  for(const kind of ["skill","mcp"]){
    const input={kind,id:"test"};
    const {token,removable}=await run("inspect",input);
    assert.equal(removable,false);
    await assert.rejects(run("maintain",{...input,token,operation:"remove",targetRevision:null,confirmed:true}),{code:"INVALID_SETTINGS_INPUT"});
  }
});

test("gateway setup imports only an unused, reviewed CLI profile and leaves it disabled", async()=>{
  const {FeishuGatewayManager}=await import("../src/feishu/feishuGatewayManager.mjs");
  const bots=[{id:"one",profile:"first",appId:"cli_first",enabled:false}];
  const gateway=new FeishuGatewayManager({cliPath:"/not-used",store:{
    createFeishuBot:async input=>{bots.push(input);return input;}
  }});
  const profile={name:"Local",appId:"cli_redacted",brand:"feishu"};
  gateway.listProfiles=async()=>[profile,{name:"alias",appId:"cli_first"},{name:"first",appId:"other"}];
  gateway.listBots=async()=>bots;
  gateway.reconcileBot=async bot=>assert.equal(bot.enabled,false);
  const events=[];
  const {run,service}=setup({gateway,emit:(_,body)=>events.push(body)});
  const options=await run("bot-options",{});
  assert.deepEqual(options.profiles.map(p=>p.name),["Local"]);
  assert.doesNotMatch(JSON.stringify(options),/cli_redacted/);
  const input={revision:options.revision,source:{kind:"profile",revision:options.profiles[0].revision},confirmed:true};
  await assert.rejects(service.write(["local","bot-create"],input,"device",noop,false),{code:"CAPABILITY_UNSUPPORTED"});
  await assert.rejects(run("bot-create",input,"foreign"),{code:"TARGET_CHANGED"});
  await assert.rejects(run("bot-create",{...input,confirmed:false}),{code:"INVALID_SETTINGS_INPUT"});
  profile.appId="cli_new";
  await assert.rejects(run("bot-create",input),{code:"TARGET_CHANGED"});
  profile.appId="cli_redacted";
  const receipt=await run("bot-create",input);
  assert.deepEqual(receipt,{id:bots[1].id,enabled:false});
  assert.equal(bots[1].managedProfile,false);
  assert.equal(bots[1].profile,profile.name);
  assert.doesNotMatch(JSON.stringify(events),/cli_redacted/);
  await assert.rejects(run("bot-create",input),{code:"TARGET_CHANGED"});
  assert.equal(bots.length,2);
});

test("gateway setup redacts credential failures, refuses concurrent registration and verifies the result", async()=>{
  const gateway={status:()=>({cliAvailable:true}),listProfiles:async()=>[],listBots:async()=>[]};
  const {run}=setup({gateway});
  const {revision}=await run("bot-options",{});
  const source={kind:"credentials",appId:"cli_new",appSecret:"no-echo",brand:"lark"};
  const input={revision,source,confirmed:true};
  gateway.createBot=async credentials=>{
    assert.equal(credentials.appSecret,"no-echo");
    await assert.rejects(run("bot-create",input),{code:"CONFIGURATION_BUSY"});
    throw Error(credentials.appSecret);
  };
  await assert.rejects(run("bot-create",input),error=>error.code==="FEISHU_SETUP_UNCONFIRMED" && !error.message.includes("no-echo"));
  await assert.rejects(run("bot-create",{...input,source:{...source,appSecret:"line\nbreak"}}),{code:"INVALID_SETTINGS_INPUT"});
  gateway.createBot=async()=>({id:"bot",appId:"different",enabled:false});
  await assert.rejects(run("bot-create",input),{code:"FEISHU_SETUP_UNCONFIRMED"});
  gateway.createBot=async()=>({id:"bot",appId:source.appId,enabled:false});
  assert.deepEqual(await run("bot-create",input),{id:"bot",enabled:false});
  gateway.status=()=>({cliAvailable:false});
  await assert.rejects(run("bot-options",{}),{code:"FEISHU_CLI_MISSING"});
});

test("gateway folder decisions survive reopening, reject replaced paths, and override recent-session candidates",async t=>{
  const {mkdtemp,realpath,rename,mkdir,rm}=await import("node:fs/promises");
  const {join}=await import("node:path");
  const {StoreSettings}=await import("../src/store/storeSettings.mjs");
  const {permittedGatewayWorkspaces}=await import("../src/application/windowsGatewayWorkspaces.mjs");
  const parent=await realpath(await mkdtemp(join(tmpdir(),"gateway-folders-")));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const path=join(parent,"代码 测试");
  await mkdir(path);
  let config={},persisted={},rejectWrite=false;
  const settings=new StoreSettings({getConfiguration:()=>config,getDataRoot:()=>parent,writeConfig:async next=>{
    if(rejectWrite)throw Error("no space");
    persisted=structuredClone(next);
  }});
  const {run,service}=setup({settings,gateway:{listBots:async()=>[]}});
  const read=local=>service.read(["gateway"],new URLSearchParams(),local);
  const revision=(await read(true)).folders.revision;
  assert.equal((await read(false)).folders,undefined);
  const add={revision,operation:"add",path,confirmed:true};
  const trusted=await run("gateway-folder",add);
  await assert.rejects(run("gateway-folder",add),{code:"TARGET_CHANGED"});
  config=structuredClone(persisted);
  assert.deepEqual((await read(true)).folders.paths,[path]);
  const rows=[{path,favorite:true}];
  assert.deepEqual(await permittedGatewayWorkspaces(rows,settings),rows);
  await rename(path,path+"-old");
  await mkdir(path);
  assert.deepEqual(await permittedGatewayWorkspaces(rows,settings),[]);
  const remove={revision:trusted.revision,index:0,operation:"remove",confirmed:true};
  rejectWrite=true;
  await assert.rejects(run("gateway-folder",remove),/no space/);
  assert.deepEqual((await read(true)).folders.paths,[path]);
  rejectWrite=false;
  const removed=await run("gateway-folder",remove);
  assert.deepEqual(removed.paths,[]);
  config=structuredClone(persisted);
  assert.deepEqual(await permittedGatewayWorkspaces([{path},{path:path+"-old"}],settings),[{path:path+"-old"}]);
  await run("gateway-folder",{...add,revision:removed.revision});
  assert.deepEqual(await permittedGatewayWorkspaces(rows,settings),rows);
});

test("desktop MCP registration isolates user credentials, program arguments and tool discovery",async()=>{
  const calls=[],events=[];
  const {run}=setup({mcp:{list:async()=>[],register:async config=>{
    calls.push(config);
    return {serverId:"one",name:config.name,sourceKind:"direct",transport:config.transport,
      lastCheckStatus:config.transport==="sse"?"authentication_required":"available",credentialRef:"not public"};
  }},emit:(...args)=>events.push(args)});
  const base={name:"Local",confirmed:true,requestId:randomUUID(),credentials:[{name:"TOKEN",value:"never echo"}],
    source:{transport:"stdio",command:"D:\\My App\\agent.exe",args:["param with space"]}};
  const register=payload=>run("mcp-register",payload);
  for(const source of [{...base.source,command:"agent.exe"},{...base.source,command:"D:\\x.cmd"},
    {transport:"http",url:"https://example.test/mcp?secret=never"},
    {transport:"http",url:"https://user:password@example.test"},
    {transport:"sse",url:"http://example.test"}, {...base.source,cwd:"D:\\"}])
    await assert.rejects(register({...base,source}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(register({...base,confirmed:false}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(register({...base,credentials:[...base.credentials,{name:"token",value:"other"}]}),
    {code:"INVALID_SETTINGS_INPUT"});
  assert.equal(calls.length,0);
  const first=await register(base);
  assert.deepEqual(first,{id:"one",requestId:base.requestId,needsAuth:false});
  assert.equal(calls[0].cwd,"D:\\My App");
  assert.deepEqual(calls[0].args,base.source.args);
  assert.deepEqual(calls[0].env,{TOKEN:"never echo"});
  for(const transport of ["http","sse"]){
    const reply=await register({...base,requestId:randomUUID(),source:{transport,url:"https://example.test/mcp"},
      credentials:transport==="http"?[{name:"Authorization",value:"Bearer never"}]:[]});
    assert.equal(reply.needsAuth,transport==="sse");
  }
  assert.deepEqual(calls[1].headers,{Authorization:"Bearer never"});
  assert.doesNotMatch(JSON.stringify(events),/never|agent\.exe|credential|example.test|args/);
});

test("desktop MCP replacement binds the exact service and revision and redacts provider failures",async()=>{
  const server={serverId:"one",sourceKind:"direct",name:"service",url:"https://test.invalid/not-shared",
    transport:"sse",credentialNames:["Authorization"],configRevision:3};
  const calls=[];
  const {run}=setup({mcp:{
    get:async()=>server,
    deletionImpact:async()=>({assignedAgents:[],canRemove:true,configRevision:server.configRevision}),
    runtimeEvents:async()=>[],
    updateConfig:async(id,input)=>{
      calls.push([id,input]);
      if(input.headers.Authorization==="private")throw Error("do not return private");
      return {serverId:id,configRevision:input.expectedConfigRevision+1};
    }
  }});
  const inspect=()=>run("inspect",{id:"one",kind:"mcp"});
  const review=await inspect();
  assert.deepEqual(review.server.credentials,{transport:"sse",names:["Authorization"],origin:"https://test.invalid"});
  assert.doesNotMatch(JSON.stringify(review),/not-shared/);
  const input={id:"one",token:review.token,confirmed:true,credentials:[{name:"Authorization",value:"Bearer testing"}]};
  const submit=async extra=>run("mcp-credentials",{...input,...extra});
  await assert.rejects(run("mcp-credentials",input,"foreign"),{code:"TARGET_CHANGED"});
  server.configRevision++;
  await assert.rejects(submit({}),{code:"MCP_CONFIG_STALE"});
  await assert.rejects(submit({token:(await inspect()).token,id:"other"}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(submit({token:(await inspect()).token,credentials:[{name:"Authorization",value:"split\nheaders"}]}),
    {code:"INVALID_SETTINGS_INPUT"});
  assert.equal(calls.length,0);
  const {token}=await inspect();
  const result=await submit({token});
  assert.deepEqual(result,{id:"one",token});
  assert.deepEqual(calls,[["one",{expectedConfigRevision:4,headers:{Authorization:"Bearer testing"}}]]);
  await assert.rejects(submit({token}),{code:"TARGET_CHANGED"});
  await assert.rejects(submit({token:(await inspect()).token,credentials:[{name:"Authorization",value:"private"}]}),
    e=>e.code==="MCP_SAVE_UNCONFIRMED" && !e.message.includes("private"));
});

test("desktop MCP package credentials must match the chosen descriptor and replace old values explicitly",async()=>{
  let saved;
  const {run}=setup({mcp:{
    discoverPackage:async()=>({contentHash:hash,candidates:[{serverName:"remote",transport:"http",
      url:"https://service.test/hidden",credentialNames:["X-Token"],requiresConfiguration:true}]}),
    list:async()=>[{serverId:"server",name:"remote",transport:"http",sourceKind:"local_package",
      sourceLocator:tmpdir(),configRevision:7,hasCredentials:true}],
    updatePackage:async(id,fields)=>{saved=fields;return {serverId:id};}
  }});
  const scan=await run("scan",{source:tmpdir(),kind:"mcp"});
  assert.doesNotMatch(JSON.stringify(scan),/hidden|X-Token/);
  const select=()=>run("preview",{token:scan.token,index:0});
  const first=await select();
  assert.deepEqual(first.fields,{transport:"http",origin:"https://service.test",names:["X-Token"]});
  const base={kind:"mcp",confirmed:true};
  await assert.rejects(run("install",{...base,token:first.token}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(run("install",{...base,token:first.token,credentials:[{name:"Other",value:"never"}]}),
    {code:"INVALID_SETTINGS_INPUT"});
  assert.equal(saved,undefined);
  const {token}=await select();
  const receipt=await run("install",{...base,token,credentials:[{name:"X-Token",value:"new-value"}]});
  assert.doesNotMatch(JSON.stringify(receipt),/new-value|hidden/);
  assert.equal(saved.expectedContentHash,hash);
  assert.equal(saved.expectedConfigRevision,7);
  assert.deepEqual(saved.headers,{"X-Token":"new-value"});
});

test("desktop credential rotation is hidden outside the owner and invalidated on bot identity or state changes",async()=>{
  const bot={id:"bot",name:"Test",enabled:false,runtime:"stopped",connectionStatus:"disabled",transportType:"lark-cli",
    appId:"cli_local",brand:"feishu",profile:"hidden",updatedAt:"2026-01-02",managedProfile:true};
  const {service,run}=setup({gateway:{getBot:async()=>bot,listBots:async()=>[bot]}});
  const read=async()=> (await service.read(["gateway"],new URLSearchParams(),true)).bots[0].pairing;
  const info=await read();
  assert.equal(info.rotation,"managed");
  assert.doesNotMatch(JSON.stringify(info),/cli_local|hidden/);
  const input={id:bot.id,appSecret:"private",revision:info.revision,confirmed:true};
  await assert.rejects(run("bot-credentials",{...input,appSecret:"line\nbreak"}),{code:"INVALID_SETTINGS_INPUT"});
  await assert.rejects(run("bot-credentials",{...input,confirmed:false}),{code:"INVALID_SETTINGS_INPUT"});
  bot.profile="replaced";
  await assert.rejects(run("bot-credentials",input),{code:"TARGET_CHANGED"});
  bot.profile="hidden";bot.enabled=true;
  assert.equal((await read()).rotation,undefined);
  await assert.rejects(run("bot-credentials",input),{code:"TARGET_CHANGED"});
});
