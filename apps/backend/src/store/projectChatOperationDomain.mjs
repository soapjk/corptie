import {ProjectChatContextService} from "./projectChatContextDatabaseService.mjs";
import {creationSelection, taskCreationScene} from "../utils/newSessionDefaults.mjs";
import { projectWorkers } from "./projectWorkspaceDataOwnership.mjs";
import {isMainThread} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {createProjectTaskDatabaseDomain} from './projectTaskDomainCommands.mjs';
import {createProductEventDomain} from './productEventDomain.mjs';
import {runKnowledgeCommand} from './knowledgeDomainReceipts.mjs';
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
const text=(value,field)=>{if(typeof value!=='string'||!value.trim())fail('INVALID_INPUT',`${field} is required.`);return value.trim();};
const patch=value=>{if(!value||typeof value!=='object'||Array.isArray(value))fail('INVALID_INPUT');return value;};
export function createProjectChatOperationDomain(store){
 if(isMainThread)throw new Error('Project Chat operations require the database Worker.');
 const {projectService}=createProjectTaskDatabaseDomain(store),events=createProductEventDomain(store),context=new ProjectChatContextService({store});
 function scope(metadata){
  const id=text(metadata?.sessionId,'sessionId'),route=store.getLogicalSession(id)??store.getLogicalSessionByLegacySessionId(id),session=store.getSession(route?.legacySessionId??id);
  if(!session||session.deletedAt||session.archived||session.sessionKind!=='projectChat'||session.projectId!==metadata?.projectId
    ||!route||route.legacySessionId!==session.id||route.projectId!==session.projectId||route.transitionState||route.archived||route?.deletedAt||route?.activeBinding?.state!=='active'
    ||metadata.logicalSessionId&&metadata.logicalSessionId!==route.logicalSessionId
    ||metadata.routingVersion!=null&&metadata.routingVersion!==route.routingVersion
    ||metadata.providerBindingId&&metadata.providerBindingId!==route.activeBinding.bindingId)fail('PROJECT_CHAT_SCOPE_CHANGED');
  const project=projectService.getProject(session.projectId);
  if(!project.contributorAgentIds.includes(session.agentId))fail('AGENT_OUTSIDE_PROJECT');
  return {project,session,route};
 }
 function taskIn(project,id){const task=projectService.getWorkerSession(text(id,'worker_session_id'));if(task.project_id!==project.id)fail('TASK_OUTSIDE_PROJECT');return task;}
 function roles(project){return project.contributorAgentIds.slice(0,80).map(id=>store.getRole(id)).filter(Boolean).map(role=>({agentId:role.roleId,name:role.name,description:role.description,status:role.status,isContributor:true,canStartTask:role.status==='available'}));}
 function read(metadata,tool,args={}){
  const {project,session,route}=scope(metadata);
  if(tool==='corptie_project_context')return {context:context.build(project.id,session)};
  if(tool==='corptie_project_agents_list')return roles(project);
  if(tool==='corptie_project_tasks_manage'){
   if(args.action==='create')fail('TASK_CREATION_REQUIRES_SESSION_WORKFLOW','Use the authenticated Task-and-Session creation workflow.');
   if(args.action==='get')return taskIn(project,args.worker_session_id);
   if(args.action==='list'){
    const rows=store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t WHERE ${projectWorkers} ORDER BY t.created_at,t.logical_session_id LIMIT 1001`,[project.id]);
    if(rows.length>1000)fail('PROJECT_CHAT_PAGE_REQUIRED');return rows.map(row=>projectService.getWorkerSession(row.id));
   }
  }
  if(tool==='corptie_project_task_start'){
   const task=taskIn(project,args.worker_session_id),agentId=text(args.agent_id,'agent_id');
   if(task.legacy_session_id || task.deletion_status || task.archived)fail('TASK_SESSION_BINDING_CHANGED');
   if(args.resource_version!=null && args.resource_version!==task.ownership_revision)fail('TASK_SESSION_BINDING_CHANGED');
   if(!store.getAgent(agentId))fail('AGENT_NOT_FOUND');
   if(!project.contributorAgentIds.includes(agentId))fail('AGENT_OUTSIDE_PROJECT');
   return {workerSessionId:task.id,assigneeAgentId:agentId,
    providerId:args.provider_id??creationSelection(store.settings().newSessionDefaults,taskCreationScene(task)).providerId??store.defaultProviderId,
    ...(args.title?{title:args.title}:{}),idempotencyKey:text(args.idempotency_key,'idempotency_key'),sourceSessionId:route.logicalSessionId};
  }
  fail('HOST_TOOL_UNSUPPORTED');
 }
 function mutate(metadata,tool,args={}){
  const {project}=scope(metadata);let value,type,id;
  if(tool==='corptie_project_update'){
   const valuePatch=patch(args.patch);
   if(Object.hasOwn(valuePatch,'workspaceId'))fail('UNKNOWN_PATCH_FIELD');
   for(const id of valuePatch.contributorAgentIds??[])if(!store.getAgent(text(id,'contributorAgentIds[]')))fail('AGENT_NOT_FOUND');
   value=projectService.updateProject(project.id,valuePatch);type='ProjectChanged';id=project.id;
  }else if(tool==='corptie_project_tasks_manage'){
   const task=taskIn(project,args.worker_session_id);id=task.id;type='WorkerSessionChanged';
   if(args.action==='update'){
    const valuePatch=patch(args.patch);
    if(valuePatch.mainAgentId!=null){if(!store.getAgent(valuePatch.mainAgentId))fail('AGENT_NOT_FOUND');if(!project.contributorAgentIds.includes(valuePatch.mainAgentId))fail('AGENT_OUTSIDE_PROJECT');}
    value=projectService.updateWorkerSession(task.id,valuePatch);
   }else if(args.action==='delete'){projectService.deleteWorkerSession(task.id);value={deleted:true};}
   else fail('HOST_TOOL_UNSUPPORTED');
  }else fail('HOST_TOOL_UNSUPPORTED');
  events.recordProductEvent({eventId:randomUUID(),createdAt:new Date().toISOString(),type,payload:{[type==='WorkerSessionChanged'?'workerSessionId':'projectId']:id,action:args.action==='delete'?'deleted':'updated'},options:{}});
  return value;
 }
 return {readProjectChatOperation:read,mutateProjectChatOperation:request=>runKnowledgeCommand(store,'mutateProjectChatOperation',request,mutate)};
}
