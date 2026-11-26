import {WorkChatContextService} from "./workChatContextDatabaseService.mjs";
import {isMainThread} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {createWorkTaskDatabaseDomain} from './workTaskDomainCommands.mjs';
import {createProductEventDomain} from './productEventDomain.mjs';
import {runKnowledgeCommand} from './knowledgeDomainReceipts.mjs';
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
const text=(value,field)=>{if(typeof value!=='string'||!value.trim())fail('INVALID_INPUT',`${field} is required.`);return value.trim();};
const patch=value=>{if(!value||typeof value!=='object'||Array.isArray(value))fail('INVALID_INPUT');return value;};
export function createWorkChatOperationDomain(store){
 if(isMainThread)throw new Error('Work Chat operations require the database Worker.');
 const {workService}=createWorkTaskDatabaseDomain(store),events=createProductEventDomain(store),context=new WorkChatContextService({store});
 function scope(metadata){
  const id=text(metadata?.sessionId,'sessionId'),route=store.getLogicalSession(id)??store.getLogicalSessionByLegacySessionId(id),session=store.getSession(route?.legacySessionId??id);
  if(!session||session.deletedAt||session.archived||session.sessionKind!=='workChat'||session.workId!==metadata?.workId
    ||route?.archived||route?.deletedAt||route?.activeBinding?.state!=='active'
    ||metadata.logicalSessionId&&metadata.logicalSessionId!==route.logicalSessionId
    ||metadata.providerBindingId&&metadata.providerBindingId!==route.activeBinding.bindingId)fail('WORK_CHAT_SCOPE_CHANGED');
  const work=workService.getWork(session.workId);
  if(!work.contributorAgentIds.includes(session.agentId))fail('AGENT_OUTSIDE_WORK');
  return {work,session,route};
 }
 function taskIn(work,id){const task=workService.getTask(text(id,'task_id'));if(task.work_id!==work.id)fail('TASK_OUTSIDE_WORK');return task;}
 function roles(work){return work.contributorAgentIds.slice(0,80).map(id=>store.getRole(id)).filter(Boolean).map(role=>({agentId:role.roleId,name:role.name,description:role.description,status:role.status,isContributor:true,canStartTask:role.status==='available'}));}
 function read(metadata,tool,args={}){
  const {work,session}=scope(metadata);
  if(tool==='corptie_work_context')return {context:context.build(work.id,session)};
  if(tool==='corptie_work_agents_list')return roles(work);
  if(tool==='corptie_work_tasks_manage'){
   if(args.action==='create')fail('TASK_CREATION_REQUIRES_SESSION_WORKFLOW','Use the authenticated Task-and-Session creation workflow.');
   if(args.action==='get')return taskIn(work,args.task_id);
   if(args.action==='list'){
    const rows=store.selectAll("SELECT id FROM tasks WHERE work_id=? AND COALESCE(deletion_status,'')<>'deleted' AND creation_state='ready' ORDER BY created_at,id LIMIT 1001",[work.id]);
    if(rows.length>1000)fail('WORK_CHAT_PAGE_REQUIRED');return rows.map(row=>workService.getTask(row.id));
   }
  }
  if(tool==='corptie_work_task_start'){
   const task=taskIn(work,args.task_id),agentId=text(args.agent_id,'agent_id');
   if(!work.contributorAgentIds.includes(agentId))fail('AGENT_OUTSIDE_WORK');
   if(!Number.isInteger(args.resource_version)||args.resource_version<1)fail('TASK_VERSION_CONFLICT');
   return {taskId:task.id,assigneeAgentId:agentId,expectedTaskVersion:args.resource_version,
    providerId:args.provider_id??store.settings().newSessionDefaults?.taskCreation?.providerId??store.defaultProviderId,
    ...(args.title?{title:args.title}:{}),idempotencyKey:text(args.idempotency_key,'idempotency_key'),sourceSessionId:session.id};
  }
  fail('HOST_TOOL_UNSUPPORTED');
 }
 function mutate(metadata,tool,args={}){
  const {work}=scope(metadata);let value,type,id;
  if(tool==='corptie_work_update'){
   const valuePatch=patch(args.patch);
   if(Object.hasOwn(valuePatch,'workspaceId'))fail('UNKNOWN_PATCH_FIELD');
   for(const id of valuePatch.contributorAgentIds??[])if(!store.getAgent(text(id,'contributorAgentIds[]')))fail('AGENT_NOT_FOUND');
   value=workService.updateWork(work.id,valuePatch);type='WorkChanged';id=work.id;
  }else if(tool==='corptie_work_tasks_manage'){
   const task=taskIn(work,args.task_id);id=task.id;type='TaskChanged';
   if(args.action==='update'){
    const valuePatch=patch(args.patch);
    if(valuePatch.mainAgentId!=null){if(!store.getAgent(valuePatch.mainAgentId))fail('AGENT_NOT_FOUND');if(!work.contributorAgentIds.includes(valuePatch.mainAgentId))fail('AGENT_OUTSIDE_WORK');}
    value=workService.updateTask(task.id,valuePatch);
   }else if(args.action==='delete'){workService.deleteTask(task.id);value={deleted:true};}
   else fail('HOST_TOOL_UNSUPPORTED');
  }else fail('HOST_TOOL_UNSUPPORTED');
  events.recordProductEvent({eventId:randomUUID(),createdAt:new Date().toISOString(),type,payload:{[type==='TaskChanged'?'taskId':'workId']:id,action:args.action==='delete'?'deleted':'updated'},options:{}});
  return value;
 }
 return {readWorkChatOperation:read,mutateWorkChatOperation:request=>runKnowledgeCommand(store,'mutateWorkChatOperation',request,mutate)};
}
