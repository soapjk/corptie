import { canRotateBot, rotateBotProfile } from "../feishu/rotateBotProfile.mjs";
import { installDirectMcp, mcpCredentials, mcpFields, mcpWrite, replaceDirectCredentials } from "./desktopMcpConfiguration.mjs";
import { changeGatewayFolder } from "./windowsGatewayWorkspaces.mjs";
import { installationRevision } from "../domain/installationReview.mjs";
import { randomUUID, createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { FORM_DRAFT_SCHEMAS, formDraftInstructions, formDraftPrompt, validateCurrentFormValues, parseGeneratedFormDraft } from "./formDraft.mjs";

const invalid = () => { throw deviceError("INVALID_SETTINGS_INPUT",400); };
const changed = () => { throw deviceError("TARGET_CHANGED",409); };
const check = (input, keys) => {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length!==keys.length ||
      !keys.every(key=>Object.hasOwn(input,key))) invalid();
};
const label = value => typeof value==="string" && value.trim() && value.length<=512 && !/[\x00-\x1f\x7f]/.test(value);
const formKeys = {agent:["name","description","systemPrompt"],project:["name"],workerSession:["title"]};
const digest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");

// Called only by the locally authenticated desktop. No paths, command lines,
// credential values or installation configuration cross to the renderer.
export class DesktopSettings {
  #previews = new Map();
  #drafts = new Map();
  #addingBot = false;
  constructor(services) { Object.assign(this,services); }

  pairing(bot) {
    return {
      assignmentId:bot.assignment?.id ?? null,
      bindings:(bot.bindings??[]).filter(b=>!b.revokedAt && b.botId===bot.id)
        .map(({id,verifiedAt})=>({id,verifiedAt})),
      needsSetup:bot.cardActions?.status==="setup_required",
      ...(bot.connectionStatus==="error" && {connectionFailed:true}),
      ...(canRotateBot(bot) && {rotation:bot.managedProfile?"managed":"external"}),
      revision:digest([bot.id,bot.updatedAt,bot.enabled,bot.profile,bot.appId,bot.managedProfile,bot.brand,bot.remoteOpenId,bot.assignment?.id,bot.bindings?.map(b=>[b.id,b.verifiedAt,b.revokedAt])])
    };
  }

  async run(action,input,deviceId,revalidate) {
    revalidate();
    switch(action) {
      case "assistant": return this.assistant(input,revalidate);
      case "form": return this.form(input,deviceId,revalidate);
      case "cancel-form": {
        check(input,["requestId"]);
        const draft=this.#drafts.get(input.requestId);
        if (draft?.deviceId===deviceId) draft.controller.abort();
        return {requestId:input.requestId};
      }
      case "mcp-register": return installDirectMcp(this,input,revalidate);
      case "mcp-credentials": {
        const review=this.#lookup(input?.token,deviceId,"maintenance");
        this.#previews.delete(input.token);
        return replaceDirectCredentials(this,input,review,revalidate);
      }
      case "inspect": return this.inspect(input,deviceId,revalidate);
      case "maintain": return this.maintain(input,deviceId,revalidate);
      case "scan": return this.scan(input,deviceId,revalidate);
      case "preview": return this.preview(input,deviceId,revalidate);
      case "install": return this.install(input,deviceId,revalidate);
      case "gateway-folder": {
        check(input,["revision","operation","confirmed",input?.operation==="add"?"path":"index"]);
        if (input.confirmed!==true) invalid();
        return changeGatewayFolder(this.settings,input,revalidate);
      }
      case "bot-options": return this.botOptions(input,deviceId,revalidate);
      case "bot-credentials": return this.rotateBot(input,revalidate);
      case "bot-create": return this.createBot(input,deviceId,revalidate);
      case "bot": return this.bot(input,revalidate);
      default: invalid();
    }
  }

  async assistant(input,revalidate) {
    check(input,["requestId","content"]);
    if (!this.assistantService || !label(input.requestId) || typeof input.content!=="string" ||
        !input.content.trim() || input.content.length>4000) invalid();
    // The desktop helper is a local, read-only entry point. Never send its
    // input through the project Session or dispatch mutating assistant tools.
    const {tool}=this.assistantService.parseIntent(input.content);
    let text;
    switch (tool) {
      case "agent.list": {
        const roles=await this.store.listAgents();
        text=roles.length ? "共 "+roles.length+" 个角色。\n"+roles.slice(0,50).map(row=>row.name).join("、")+
          (roles.length>50?"\n可在设置中的角色列表查看全部。":"") : "还没有角色。";
        break;
      }
      case "memory.list": {
        const page=await this.store.readUserMemoryPage({global:true,status:"active",query:"",cursor:null,limit:10});
        const rows=page.items.filter(row=>!row.revoked_at);
        text=rows.length ? "最近生效的全局记忆\n"+rows.map(row=>row.content.slice(0,500)+
          (row.content.length>500?"…":"")).join("\n\n")+"\n\n可在记忆中心查看完整内容。" : "暂无生效的全局记忆。";
        break;
      }
      case "agent.create":
      case "agent.delete":
        text="请在设置的角色管理中确认更改。创建角色时可使用助手填写，回填后仍能修改。"; break;
      case "workerSession.create": text="请在工作台选择目标项目，再新建任务会话。"; break;
      case "project.create": text="请在工作台打开新建项目，选择目录后确认创建。"; break;
      default: text="可输入「列出智能体」「查记忆」「建项目」或「建任务」。这里只查询本机或提示操作入口。";
    }
    revalidate();
    return {requestId:input.requestId,text:text.slice(0,16000)};
  }

  async botOptions(input,deviceId,revalidate) {
    check(input,[]);
    if (!this.gateway.status().cliAvailable) throw deviceError("FEISHU_CLI_MISSING",409);
    const [bots,profiles]=await Promise.all([this.gateway.listBots(),
      this.gateway.listProfiles().catch(()=>{throw deviceError("FEISHU_PROFILE_UNAVAILABLE",409);})]);
    revalidate();
    const counts=new Map();
    for (const profile of profiles) counts.set(profile.name,(counts.get(profile.name)??0)+1);
    const names=new Set(bots.map(b=>b.profile)), apps=new Set(bots.map(b=>b.appId).filter(Boolean));
    const available=profiles.filter(p=>label(p.name) && p.name.trim()===p.name &&
      counts.get(p.name)===1 && !names.has(p.name) && !apps.has(p.appId));
    // Keep profile App IDs on the host. The revision rechecks the whole
    // inventory, including existing registrations that use a different name.
    const revision=digest([deviceId,bots.map(b=>[b.id,b.appId,b.profile]),
      available.map(p=>[p.name,p.appId,p.brand])]);
    return {revision,profiles:available.map(p=>({name:p.name,brand:p.brand==="lark"?"lark":"feishu",
      revision:digest([p.name,p.appId,p.brand])}))};
  }

  async createBot(input,deviceId,revalidate) {
    check(input,["revision","source","confirmed"]);
    if (input.confirmed!==true || typeof input.revision!=="string") invalid();
    if (this.#addingBot) throw deviceError("CONFIGURATION_BUSY",409);
    this.#addingBot=true;
    try {
      const options=await this.botOptions({},deviceId,revalidate);
      if (options.revision!==input.revision) changed();
      const {source}=input;
      let fields, selection;
      if (source?.kind==="profile") {
        check(source,["kind","revision"]);
        selection=options.profiles.find(p=>p.revision===source.revision);
        if (!selection) changed();
        fields={profile:selection.name};
      } else {
        check(source,["kind","brand","appId","appSecret"]);
        if (source.kind!=="credentials" || !["lark","feishu"].includes(source.brand) ||
            typeof source.appId!=="string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(source.appId) ||
            typeof source.appSecret!=="string" || !/^[^\s\x00-\x1f\x7f]{1,1024}$/u.test(source.appSecret)) invalid();
        fields={brand:source.brand,appId:source.appId,appSecret:source.appSecret};
      }
      revalidate();
      let bot;
      try {
        bot=await this.gateway.createBot(fields,profile=>{
          revalidate();
          if (selection && (!profile || digest([profile.name,profile.appId,profile.brand])!==selection.revision)) changed();
        });
      } catch(error) {
        if (error?.code==="TARGET_CHANGED" || error?.code==="DEVICE_AUTH_CHANGED") throw deviceError(error.code,409);
        if (error?.feishuStage==="profile_conflict") throw deviceError("FEISHU_PROFILE_EXISTS",409);
        throw deviceError("FEISHU_SETUP_UNCONFIRMED",409);
      }
      if (!bot?.id || bot.enabled!==false || (selection ? bot.profile!==fields.profile : bot.appId!==fields.appId))
        throw deviceError("FEISHU_SETUP_UNCONFIRMED",409);
      revalidate();
      this.emit("FeishuBotCreated",{bot:{id:bot.id,name:bot.name,enabled:false}});
      return {id:bot.id,enabled:false};
    } finally {this.#addingBot=false;}
  }

  async rotateBot(input,revalidate) {
    check(input,["id","revision","appSecret","confirmed"]);
    if (!label(input.id) || input.confirmed!==true || typeof input.appSecret!=="string" ||
        !/^[^\s\x00-\x1f\x7f]{1,1024}$/u.test(input.appSecret)) invalid();
    if (this.#addingBot) throw deviceError("CONFIGURATION_BUSY",409);
    this.#addingBot=true;
    try {
      const current=async()=>{
        const bot=await this.gateway.getBot(input.id);
        if (bot?.id!==input.id || !canRotateBot(bot) || this.pairing(bot).revision!==input.revision) changed();
        revalidate();
        return bot;
      };
      const result=await rotateBotProfile(this.gateway,await current(),input.appSecret,current);
      this.emit("FeishuBotUpdated",{bot:{id:input.id,enabled:false}});
      revalidate();
      return result;
    } finally { this.#addingBot=false; }
  }

  async bot(input,revalidate) {
    check(input,["id","revision","operation","target","confirmed"]);
    if (!label(input.id) || input.confirmed!==true) invalid();
    const bot=await this.gateway.getBot(input.id);
    if (!bot || this.pairing(bot).revision!==input.revision) changed();
    revalidate();
    if (input.operation==="pair" && input.target===null && bot.enabled && bot.connectionStatus==="connected") {
      const code=await this.gateway.createPairingCode(input.id);
      if (!code) changed();
      return {id:input.id,code:code.code,expiresAt:code.expiresAt};
    }
    if (!label(input.target)) invalid();
    if (input.operation==="release" && bot.assignment?.id===input.target) {
      const previous=await this.gateway.releaseSession(input.id,input.target);
      if (previous?.id!==input.target) changed();
    } else if (input.operation==="unbind" && this.pairing(bot).bindings.some(b=>b.id===input.target)) {
      const binding=bot.bindings.find(b=>b.id===input.target);
      await this.store.revokeFeishuBinding(input.target,{
        botId:bot.id, verifiedAt:binding.verifiedAt, assignmentId:bot.assignment?.id ?? null
      });
      this.emit("FeishuBindingRevoked",{bindingId:input.target,botId:bot.id});
    } else changed();
    return {id:input.id};
  }

  async form(input,deviceId,revalidate) {
    check(input,["requestId","formType","prompt","currentValues"]);
    const {requestId,formType,prompt}=input;
    if (!this.backgroundAgentService || typeof formType!=="string" || !Object.hasOwn(formKeys,formType) || !label(requestId) ||
        typeof prompt!=="string" || !prompt.trim() || prompt.length>4000) invalid();
    const keys=formKeys[formType], schema=FORM_DRAFT_SCHEMAS[formType];
    check(input.currentValues,keys);
    const values=validateCurrentFormValues(input.currentValues,schema);
    if (keys.some(k=>values[k].length>(k==="systemPrompt" ? 65536 : k==="description" ? 8192 : 512))) invalid();
    if (this.#drafts.has(requestId) || this.#drafts.size>=4) throw deviceError("CONFIGURATION_BUSY",409);
    const controller=new AbortController();
    this.#drafts.set(requestId,{deviceId,controller});
    try {
      const cwd=homedir();
      const result=await this.backgroundAgentService.run({
        purpose:"assist-form-draft",priority:"interactive",cwd,allowedRoots:[cwd],permissionProfile:"read-only",
        intent:formType+": "+prompt, preferredReasoning:"low", signal:controller.signal, timeoutMs:120000,
        developerInstructions:formDraftInstructions(formType,schema),prompt:formDraftPrompt(formType,prompt,values,schema)
      });
      revalidate();
      if (controller.signal.aborted) changed();
      const fields=parseGeneratedFormDraft(result.text,schema);
      return {requestId,formType,fields:Object.fromEntries(keys.map(k=>[k,fields[k]]))};
    } finally { this.#drafts.delete(requestId); }
  }

  #reserve(deviceId,data) {
    for (const [key,row] of this.#previews) if (row.expires<=Date.now()) this.#previews.delete(key);
    if (this.#previews.size>=24) this.#previews.delete(this.#previews.keys().next().value);
    const token=randomUUID();
    this.#previews.set(token,{...data,deviceId,expires:Date.now()+300000});
    return token;
  }
  #lookup(token,deviceId,phase) {
    const entry=this.#previews.get(token);
    if (!entry || entry.deviceId!==deviceId || entry.expires<=Date.now() || entry.phase!==phase) changed();
    return entry;
  }

  async inspect(input,deviceId,revalidate) {
    check(input,["kind","id"]);
    const {kind,id}=input;
    if (!["skill","mcp"].includes(kind) || !label(id)) invalid();
    const service=kind==="mcp" ? this.mcp : this.skills;
    const item=await service.get(id);
    if (!item || (kind==="skill" ? item.skillId : item.serverId)!==id) changed();
    const impact=await service.deletionImpact(id);
    const revision=installationRevision(item,impact);
    const roles=kind==="mcp" ? impact.assignedAgents : impact.affectedAgents;
    const detail={
      kind,id,name:item.name,roles:roles.slice(0,30).map(row=>row.name),roleCount:roles.length,
      activeSessions:impact.activeSessionCount??0,managedCopies:impact.managedPackageCopies??0,
      credentialCount:impact.credentialReferences??0,
      removable:kind==="skill" ? impact.canDelete===true : !item.builtin && impact.canRemove===true,
      versions:[],events:[]
    };
    if (kind==="mcp") {
      if (!Number.isSafeInteger(item.configRevision) || item.configRevision!==impact.configRevision) changed();
      detail.server={
        builtin:item.builtin===true,version:item.configRevision,toolCount:item.toolCount??0,
        status:["available","unavailable","authentication_required"].includes(item.lastCheckStatus)
          ? item.lastCheckStatus : "unknown",
        ...(item.sourceKind==="direct" && !item.builtin && {credentials:mcpFields(item)}),
        checkedAt:item.lastCheckedAt??null
      };
      if (["local_package","git_package"].includes(item.sourceKind)) {
        const versions=await service.listPackageVersions(id);
        if (!versions.some(v=>v.current && v.revision===item.configRevision)) changed();
        detail.versions=versions.filter(v=>!v.current).map(v=>({
          revision:v.revision,hash:v.packageHash,retainedAt:v.retainedAt,usesCredentials:!!v.credentialsAvailable
        }));
      }
      detail.events=(await service.runtimeEvents(id,12)).map(({stage,status,createdAt})=>({stage,status,createdAt}));
    }
    revalidate();
    const token=this.#reserve(deviceId,{phase:"maintenance",kind,id,revision,detail});
    return {...detail,token};
  }

  async maintain(input,deviceId,revalidate) {
    check(input,["token","kind","id","operation","targetRevision","confirmed"]);
    if (input.confirmed!==true) invalid();
    const {token,operation,targetRevision}=input;
    const {kind,id,revision,detail}=this.#lookup(token,deviceId,"maintenance");
    if (kind!==input.kind || id!==input.id) changed();
    if (operation!=="rollback" && targetRevision!==null) invalid();
    this.#previews.delete(token);
    revalidate();
    const reply={kind,id,token,operation};
    if (operation==="remove" && detail.removable) {
      if (kind==="skill") {
        const result=await this.skills.remove(id,revision);
        if (!result.ok) changed();
        this.emit("SkillChanged",{action:"deleted",entity:{skillId:id},operation:result.operation});
        for (const {agentId} of result.impact.affectedAgents)
          this.emit("AgentChanged",{action:"skill-unassigned",entity:{agentId,skillId:id}});
      } else {
        const result=await this.mcp.remove(id,revision);
        if (!result.removed) changed();
        this.emit("McpServerChanged",{action:"removed",entity:{serverId:id}});
        reply.cleanupPending=!!result.cleanupPending;
      }
    } else if (kind==="mcp" && operation==="check") {
      const result=await this.mcp.checkInstallation(id,detail.server.version);
      if (result?.serverId!==id || result.configRevision!==detail.server.version) changed();
      this.emit("McpServerChanged",{action:"checked",entity:{serverId:id}});
      reply.available=result.lastCheckStatus==="available";
    } else if (kind==="mcp" && operation==="rollback" && detail.versions.some(v=>v.revision===targetRevision)) {
      const result=await this.mcp.rollbackPackage(id,{expectedConfigRevision:detail.server.version,targetRevision});
      if (result.serverId!==id) changed();
      this.emit("McpServerChanged",{action:"rolled_back",entity:{serverId:id}});
      reply.cleanupPending=!!result.cleanupPending;
    } else invalid();
    return reply;
  }

  async scan(input,deviceId,revalidate) {
    check(input,["kind","source"]);
    const {kind,source}=input;
    if (!["skill","mcp"].includes(kind) || typeof source!=="string" || !isAbsolute(source) ||
        source.length>4096 || source.includes("\0")) invalid();
    const data=kind==="skill" ? await this.skills.discover({source,sourceType:"local",assist:false})
      : await this.mcp.discoverPackage({source,sourceType:"local"});
    revalidate();
    if (!data.candidates.length || data.candidates.length>500) throw deviceError("PACKAGE_SELECTION_REQUIRED",409);
    const candidates=data.candidates.map((c,index)=>{
      const name=kind==="skill"?c.manifestName:c.serverName;
      if (!label(name)) invalid();
      return {index,name,...(kind==="skill"?{location:c.relativePath}:{transport:c.transport,requiresConfiguration:c.requiresConfiguration===true})};
    });
    // Descriptor and program details stay on the host, even for sources
    // with multiple servers. Expose field names only for the selected target.
    const configurations=kind==="mcp" ? data.candidates.map(c=>({
      transport:c.transport,credentialNames:c.credentialNames,url:c.url
    })) : [];
    const token=this.#reserve(deviceId,{phase:"scan",kind,source:kind==="mcp"?(data.source??source):source,
      hash:data.contentHash,candidates,configurations});
    return {kind,token,candidates};
  }

  async preview(input,deviceId,revalidate) {
    check(input,["token","index"]);
    const scan=this.#lookup(input.token,deviceId,"scan");
    if (!Number.isSafeInteger(input.index)) invalid();
    const candidate=scan.candidates[input.index];
    if (!candidate) invalid();
    const fields=scan.kind==="mcp" ? mcpFields(scan.configurations[input.index]) : null;
    if (fields && !!fields.names.length!==candidate.requiresConfiguration) invalid();
    const {kind,source}=scan;
    let existing,version,hash=scan.hash;
    if (kind==="skill") {
      const result=await this.skills.previewInstall({sourceType:"local",source,sourceSubpath:candidate.location,inspectPackage:true});
      if (result.manifestName!==candidate.name || result.existingSkillIds.length>1) changed();
      hash=result.packageHash;
      existing=result.existingSkillIds[0];
      if (existing) {
        const current=await this.skills.get(existing);
        version=current?.packageRevision;
        if (!version || current.sourceType!=="local") changed();
      }
    } else {
      const matches=(await this.mcp.list()).filter(m=>m.name===candidate.name);
      if (matches.length>1) changed();
      const current=matches[0];
      if (current) {
        if (current.sourceKind!=="local_package" || current.sourceLocator!==source ||
            (current.hasCredentials && !fields.names.length) ||
            current.transport!==candidate.transport || !Number.isSafeInteger(current.configRevision))
          throw deviceError("MCP_PACKAGE_CHANGED",409);
        existing=current.serverId;
        version=current.configRevision;
      }
    }
    revalidate();
    if (!/^[a-f0-9]{64}$/.test(hash)) changed();
    const token=this.#reserve(deviceId,{phase:"confirm",kind,source,existing,version,hash,candidate,fields});
    return {kind,token,index:input.index,name:candidate.name,hash,update:!!existing,...(fields && {fields})};
  }

  async install(input,deviceId,revalidate) {
    const {kind,source,candidate,existing,version,hash,fields}=this.#lookup(input?.token,deviceId,"confirm");
    check(input,fields?.names.length ? ["token","kind","confirmed","credentials"] : ["token","kind","confirmed"]);
    if (input.confirmed!==true) invalid();
    if (input.kind!==kind) changed();
    this.#previews.delete(input.token);
    revalidate();
    let id;
    if (kind==="skill") {
      const args={sourceType:"local",source,sourceSubpath:candidate.location,assist:false,
        expectedPackageHash:hash,requestId:input.token};
      const skill=existing ? await this.skills.update(existing,{...args,expectedPackageRevision:version})
        : await this.skills.register(args);
      id=skill.skillId;
      if (!skill.idempotentReplay) this.emit("SkillChanged",{action:existing?"updated":"created",entity:skill});
    } else {
      const args={sourceType:"local",source,serverName:candidate.name,expectedContentHash:hash,
        ...mcpCredentials(fields,input.credentials??[],true)};
      const mcp=await mcpWrite(()=>existing ? this.mcp.updatePackage(existing,{...args,expectedConfigRevision:version})
        : this.mcp.registerPackage({...args,installRequestId:input.token}));
      id=mcp.serverId;
      if (id && !mcp.idempotentReplay) this.emit("McpServerChanged",{action:existing?"updated":"created",entity:{serverId:id}});
    }
    if (!id || (existing && existing!==id)) changed();
    return {kind,id,token:input.token};
  }
}
