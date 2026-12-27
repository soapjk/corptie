import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";
export const MAX_CHILD_TASK_BATCH_SIZE=10;
const fault=(code,message,statusCode=409)=>Object.assign(new Error(message),{code,statusCode});

// Database authorization and mutations are complete named commands. Only file
// inspection and the Provider-neutral startup port execute on this thread.
export class SessionCollaborationService extends AsyncCoordinationPort {
  constructor(options={}){
    super(options);this.projectSessionStartApplicationService=options.projectSessionStartApplicationService;
    this.projectService=options.projectService;this.artifactService=options.artifactService;this.taskCreations=new Map();
    this.revalidate=options.revalidate??(async()=>{});
    if(typeof this.projectSessionStartApplicationService?.start!=="function")throw new TypeError("Session collaboration requires ProjectSessionStartApplicationService.");
  }
  async createWorkerSessionAndSession(metadata,actorId,input={},options={}) {
    // Pin the source before coalescing requests, even when the idempotency key
    // is reused in a different turn on the same binding.
    const preflight = input.parentWorkerSessionId == null
      ? await this.readWorkerSessionCreationPreflight(metadata, actorId, input) : null;
    const key=JSON.stringify([metadata?.sessionId,metadata?.providerBindingId,actorId,preflight?.sourceEventId,input.idempotencyKey]);
    const fingerprint=JSON.stringify([input,options.runtimeConfiguration??null,options.retryStartupOperationId??null]);
    const previous=this.taskCreations.get(key);
    if(previous){if(previous.fingerprint!==fingerprint)throw fault("IDEMPOTENCY_CONFLICT","Task input changed while creation is in progress.");return previous.promise;}
    const entry={fingerprint};
    entry.promise=this.createWorkerSessionAndSessionOnce(metadata,actorId,input,options,preflight);
    this.taskCreations.set(key,entry);
    try{return await entry.promise;}finally{if(this.taskCreations.get(key)===entry)this.taskCreations.delete(key);}
  }
  async createWorkerSessionAndSessionOnce(metadata,actorId,input,options,preflight) {
    try {
      const fileEvidence=input.fileReference?await this.inspectCreationFile(metadata,actorId,input):null;
      preflight ??= await this.readWorkerSessionCreationPreflight(metadata,actorId,input);
      if(preflight.taskInput)await new TaskWorktreeHierarchyService({store:this.store}).validateCreate(preflight.taskInput);
      await this.revalidate(metadata,actorId);
      if(preflight.taskInput?.parentWorkerSessionId) await this.projectService?.prepareParentForChild?.(preflight.taskInput);
      const prepared=await this.prepareWorkerSessionCreation(metadata,actorId,input,{runtimeConfiguration:options.runtimeConfiguration??null,fileEvidence,sourceEventId:preflight.sourceEventId});
      let started=null;
      if(!prepared.existingSessionId){
        await this.revalidate(metadata,actorId);
        started=options.retryStartupOperationId
          ?await this.projectSessionStartApplicationService.resumeWorkerSessionStartup({workerSessionId:prepared.workerSessionId,sourceSessionId:prepared.sourceSessionId,retryStartupOperationId:options.retryStartupOperationId})
          :await this.projectSessionStartApplicationService.start(prepared.startupCommand);
        if(started?.status!=="ready")throw Object.assign(fault(started?.error?.code??"START_NOT_READY",started?.error?.message??"Task creation did not produce a ready Session binding."),{
          creationPending:started?.status==="pending",retryable:started?.status==="pending"||started?.error?.retryable===true,workerSessionId:prepared.workerSessionId,startupOperationId:started?.startupOperationId,stage:started?.error?.stage});
      }
      return await this.completeWorkerSessionCreation(metadata,actorId,input,prepared,started);
    }catch(error){
      // Read durable evidence after a lost reply; never repeat a write or an
      // external startup because its result was not observed.
      try{const recovery=await this.workerSessionCreationRecovery(metadata,actorId,input);if(recovery)error.creationRecovery={...error.creationRecovery,...recovery};}catch{/* Preserve the original unknown outcome. */}
      throw error;
    }
  }
  async inspectCreationFile(metadata,actorId,input) {
    const authority=await this.readCreationFileAuthority(metadata,actorId,input),requestedPath=input.fileReference.path;
    if(typeof requestedPath!=="string"||!isAbsolute(requestedPath))throw fault("INVALID_FILE_REFERENCE","Task file references require an absolute path.",400);
    if(!authority.workspacePath)throw fault("FILE_REFERENCE_WORKSPACE_REQUIRED","The authenticated Session has no active Workspace path.");
    let workspaceRoot,canonicalPath,info;
    try{[workspaceRoot,canonicalPath]=await Promise.all([realpath(authority.workspacePath),realpath(requestedPath)]);info=await stat(canonicalPath);}
    catch(error){throw fault(error.code==="ENOENT"?"FILE_REFERENCE_NOT_FOUND":"FILE_REFERENCE_UNAVAILABLE","Referenced file could not be inspected.",error.code==="ENOENT"?404:400);}
    const relation=relative(workspaceRoot,canonicalPath);
    if(relation===".."||relation.startsWith(`..${sep}`)||isAbsolute(relation))throw fault("FILE_REFERENCE_FORBIDDEN","Referenced file must be inside the authenticated Workspace.",403);
    if(!info.isFile())throw fault("INVALID_FILE_REFERENCE","Referenced path must be a regular file.",400);
    try{await access(canonicalPath,fsConstants.R_OK);}catch{throw fault("FILE_REFERENCE_FORBIDDEN","Referenced file is not readable.",403);}
    return {...authority,requestedPath,workspaceRoot,canonicalPath,byteLength:info.size,modifiedAt:info.mtime.toISOString()};
  }
  async createChildWorkerSessionsBatch(metadata,actorId,input={}) {
    const admission=await this.prepareChildWorkerSessionsBatch(metadata,actorId,input,{ dispatchWorkers: Boolean(this.taskCoordinationService) });
    if(admission.status==="accepted")return admission;
    const results=[];
    for(const [index,item] of admission.items.entries()){
      try{results.push({index,idempotencyKey:item.idempotencyKey,status:"succeeded",result:await this.createWorkerSessionAndSession(metadata,actorId,{...item,...admission.shared,parentWorkerSessionId:admission.parentWorkerSessionId})});}
      catch(error){results.push({index,idempotencyKey:item.idempotencyKey,status:"failed",error:{code:error.code??"TASK_CREATION_FAILED",message:error.message,...(error.creationRecovery?{creationRecovery:error.creationRecovery}:{})}});}
    }
    const succeeded=results.filter(item=>item.status==="succeeded").length;
    return {parentWorkerSessionId:admission.parentWorkerSessionId,total:results.length,succeeded,failed:results.length-succeeded,status:succeeded===results.length?"completed":succeeded===0?"failed":"partial",results};
  }
  async startWorkerSession(metadata,actorId,input={}) {
    const command=await this.prepareWorkerSessionStart(metadata,actorId,input);await this.revalidate(metadata,actorId);
    const started=await this.projectSessionStartApplicationService.start(command);
    return this.completeWorkerSessionStart(metadata,actorId,input,started);
  }
  async requestChildDiscard(metadata,actorId,input={}) {
    const prepared=await this.prepareChildDiscard(metadata,actorId,input),deletion=this.taskCoordinationService?.deletion;
    if(!deletion)throw fault("CAPABILITY_UNAVAILABLE","删除确认暂不可用。",503);
    await this.revalidate(metadata,actorId);
    return input.inspectOnly?{deletion:await deletion.inspect(prepared.workerSessionId,prepared.actor)}:deletion.request(prepared.workerSessionId,prepared.input,prepared.actor);
  }
  async prepareTarget(operation,args) {
    const prepared=await this.store.command(operation,args);
    if(!prepared.startupCommand)return prepared;
    const result=await this.projectSessionStartApplicationService.start(prepared.startupCommand);
    if(result?.status!=="ready")throw Object.assign(fault(result?.error?.code??"CREATED_SESSION_NOT_ACTIVE",result?.error?.message??"The target Session is not ready."),{startup:result});
    const committed=await this.store.command(operation,args);
    if(committed.startupCommand)throw fault("CREATED_SESSION_NOT_ACTIVE","The prepared Session binding changed before routing was committed.");
    return committed;
  }
  prepareChannelRequestTarget(request){return this.prepareTarget("sessionCollaborationPrepareChannelRequestTarget",[request]);}
}
installCoordinationMethods(SessionCollaborationService,"collaboration");

export function collaborationSessionEligibility(store, sessionOrId) {
  return store.query("readCollaborationSessionEligibility", [typeof sessionOrId === "string" ? sessionOrId : sessionOrId?.id]);
}
