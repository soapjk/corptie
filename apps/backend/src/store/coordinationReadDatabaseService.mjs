import { requireAccess, isDescendant } from "../domain/sessionAuthorization.mjs";
import { unstartedChildFailure } from "./unstartedChildCreation.mjs";
import { childCreationSource } from "./childCreationSource.mjs";
import { isMainThread } from "node:worker_threads";
import { manualChildHold } from "../application/manualChildStop.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { COORDINATION_READ_QUERY_SCHEMA, COORDINATION_READ_TOOLS } from "../domain/coordinationReadContract.mjs";
const tools=COORDINATION_READ_TOOLS;
const fail=code=>{throw Object.assign(new Error(code),{code,statusCode:403});};
function position(value){
  if(!value)return null;
  let p;try{p=JSON.parse(value);}catch{fail("COORDINATION_READ_CURSOR_INVALID");}
  if(!p || typeof p.id!=="string" || p.id.length>512 || typeof p.createdAt!=="string" || p.createdAt.length>64)fail("COORDINATION_READ_CURSOR_INVALID");
  return {id:p.id,createdAt:p.createdAt};
}
const page=(items,limit)=>({items:items.slice(0,limit),truncated:items.length>limit,
  nextCursor:items.length>limit ? JSON.stringify({id:items[limit-1].id,createdAt:items[limit-1].createdAt}):null});
const bounded=(value,n=2000)=>String(value??"").slice(0,n);

// Application-owned read port of the authenticated parent Session. It has no
// shell, Provider calls, lifecycle mutations, read acknowledgements or polling.
export class CoordinationReadDatabaseService {
  constructor({store,mailbox,contextRead=null,artifacts=null,checklists=null,verificationBudget=null}){if(isMainThread)throw new Error("Coordination reads require the central database Worker.");Object.assign(this,{store,mailbox,contextRead,artifacts,checklists,verificationBudget});}
  execute(reference,rootTaskId,input,{rootPlanId}={}){
    const {source,route,root}=this.scope(reference,rootTaskId);
    if(!tools.includes(input.tool))fail("COORDINATION_READ_TOOL_UNSUPPORTED");
    if(['read_checklist','read_continuations','read_decisions'].includes(input.tool)){
      const task=this.task(root,input.taskId);
      // Undefined keeps general browsing. Null explicitly means this shadow
      // inspection owns no parent plan. A read must never select the latest one.
      const scoped = rootPlanId !== undefined;
      if(input.tool==='read_decisions'){
        const owner=coordinationDelegation(this.store,route.logicalSessionId)?.mainSessionId??route.logicalSessionId;
        const rows=this.store.selectAll(`SELECT body_json FROM coordination_decisions WHERE main_session_id=? AND status='pending'
          ${scoped ? "AND plan_id IS ?" : ""} ORDER BY created_at LIMIT ?`,[owner,...(scoped?[rootPlanId]:[]),input.limit??6]);
        return {tool:input.tool,referenceOnly:true,items:rows.map(row=>({...JSON.parse(row.body_json),alreadyPresented:true,waitResource:{kind:'decision',id:JSON.parse(row.body_json).id}}))};
      }
      const parentRead = scoped && task.id === root.id;
      if (parentRead && (!rootPlanId || input.targetId && input.targetId !== rootPlanId))
        return {tool:input.tool,referenceOnly:true,plan:null,runtime:null,waits:[],reason:"No matching parent checklist for this inspection."};
      const planId = parentRead ? rootPlanId : input.targetId;
      const plan = this.checklists?.read(task.id,planId?{planId}:{});
      return {tool:input.tool,referenceOnly:true,plan:plan?this.checklists.display(plan):null,
        runtime:plan?this.checklists.repository.runtime(plan.planId):null,waits:plan?this.checklists.repository.waits(plan.planId):[]};
    }
    if(input.tool==='read_resource'||input.tool==='search_resources') {
      return {coordinationReadPort:input.tool==='read_resource'&&input.targetType==='artifact'&&input.section==='body'?'artifact':'context',
        source:{sessionId:source.id,logicalSessionId:route.logicalSessionId,providerBindingId:reference.bindingId},
        root:{id:root.id,projectId:root.project_id,revision:root.revision,resourceVersion:root.resource_version},
        authority:{bindingId:route.activeBinding.bindingId,routingVersion:route.routingVersion,rootRevision:root.revision,rootResourceVersion:root.resource_version}};
    }
    const task=this.task(root,input.taskId);
    const limit=Math.max(1,Math.min(12,input.limit??6));
    const before=input.tool === "read_mailbox" ? null : position(input.cursor);
    let result;
    if(input.tool==="list_children"){
      const query=bounded(input.query,200).replaceAll("\\","\\\\").replaceAll("%","\\%").replaceAll("_","\\_");
      result=page(this.store.selectAll(`SELECT ${childCreationSource} AS createdBySessionId,id,title,lifecycle_state AS state,execution_status AS executionStatus,
        creation_state AS creationState,current_session_id AS sessionId,archived,created_at AS createdAt
        FROM task_presentation AS tasks WHERE parent_task_id=? AND project_id=? AND COALESCE(deletion_status,'')<>'deleted'
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=tasks.id AND ${unstartedChildFailure})
        ${query?"AND title LIKE ? ESCAPE '\\'":""}
        ${before?"AND (created_at < ? OR (created_at=? AND id<?))":""}
        ORDER BY created_at DESC,id DESC LIMIT ?`,[task.id,task.project_id,...(query?[`%${query}%`]:[]),
        ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]),limit);
    }else if(input.tool==="read_task"){
      result={task:{createdBySessionId:this.store.selectOne(`SELECT ${childCreationSource} AS source FROM tasks WHERE id=?`,[task.id])?.source ?? null,id:task.id,parentTaskId:task.parent_task_id??null,title:task.title,

        state:task.lifecycle_state,executionStatus:task.execution_status,creationState:task.creation_state,delivery:this.delivery(task),
        archived:Boolean(task.archived),deletionStatus:task.deletion_status,sessionId:task.current_session_id},
        truncated:false};
    }else if(input.tool==="read_execution"){
      const session=this.session(task,input.sessionId,input.taskId);
      result=this.executionSnapshot(session.taskId===task.id ? task : this.store.getTask(session.taskId),session);
    }else if(input.tool==="list_sessions"){
      result=page(this.store.selectAll(`SELECT id,title,status,archived,created_at AS createdAt FROM sessions
        WHERE task_id=? AND project_id=? AND deleted_at IS NULL
        ${before?"AND (created_at < ? OR (created_at=? AND id<?))":""}
        ORDER BY created_at DESC,id DESC LIMIT ?`,[task.id,task.project_id,
        ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]),limit);
    }else if(input.tool==="read_dispatches"){
      result=page(this.store.selectAll(`SELECT source_session_id AS sourceSessionId,dispatch_id AS id,target_task_id AS targetTaskId,status,error_code AS errorCode,
        progress_batch_id AS batchId,json_extract(request_json,'$.action') AS action,json_extract(request_json,'$.creation.title') AS title,
        substr(error_message,1,500) AS errorMessage,created_at AS createdAt,updated_at AS updatedAt
        FROM task_coordination_dispatches WHERE ${task.id===root.id?"parent_task_id=?":"target_task_id=?"}
        ${before?"AND (created_at < ? OR (created_at=? AND dispatch_id<?))":""}
        ORDER BY created_at DESC,dispatch_id DESC LIMIT ?`,[task.id,
        ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]),limit);
    }else{
      const session=this.session(task,input.sessionId,input.taskId);
      if(input.tool==="read_messages"){
        if(input.query?.trim()){
          const query=input.query.trim(),like=`%${query.replaceAll("\\","\\\\").replaceAll("%","\\%").replaceAll("_","\\_")}%`;
          // Return a snippet at the actual match, including hits beyond a long
          // message's initial excerpt. Selection is bounded in SQL.
          const items=this.store.selectAll(`SELECT id,turn_id AS turnId,type,created_at AS createdAt,
            max(0,instr(lower(text),lower(?))-301) AS offset,length(text) AS totalCharacters,
            substr(text,max(1,instr(lower(text),lower(?))-300),800) AS text
            FROM session_items WHERE session_id=? AND type IN ('userMessage','agentMessage')
            AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning') AND text LIKE ? ESCAPE '\\'
            ${before?"AND (created_at < ? OR (created_at=? AND id<?))":""}
            ORDER BY created_at DESC,id DESC LIMIT ?`,[query,query,session.id,like,
            ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]);
          result=page(items.map(item=>({...item,textTruncated:item.offset>0 || item.totalCharacters>Array.from(item.text).length})),limit);
        }else{
          const resultPage=this.store.readContextConversationPage(session.id,{before,limit});
          result={items:resultPage.items.map(item=>({...item,text:bounded(item.text,800),offset:0,
            textTruncated:item.textTruncated || item.text.length>800})),
            nextCursor:resultPage.nextCursor?JSON.stringify(resultPage.nextCursor):null,truncated:resultPage.hasMore};
        }
        result.sessionId=session.id;
      }else if(input.tool==="read_message"){
        if(!input.messageId)fail("COORDINATION_READ_MESSAGE_REQUIRED");
        // Leave room for IDs and metadata even when every codepoint is four UTF-8 bytes.
        const item=this.store.readContextMessageChunk(session.id,input.messageId,input.offset??0,1600);
        if(!item)fail("COORDINATION_READ_MESSAGE_NOT_FOUND");
        const nextOffset=(input.offset??0)+Array.from(item.text).length;
        result={sessionId:session.id,item,offset:input.offset??0,nextOffset:nextOffset<item.totalCharacters?nextOffset:null,
          truncated:nextOffset<item.totalCharacters};
      }else{
        if(!this.mailbox)fail("COORDINATION_MAILBOX_READ_UNAVAILABLE");
        // Mailbox cursors use sequence numbers instead of conversation positions.
        if(input.messageId){
          const value=this.mailbox.get(session.id,input.messageId),body=Array.from(value.body??value.preview??""),offset=input.offset??0;
          result={...value,body:body.slice(offset,offset+1600).join(""),offset,nextOffset:offset+1600<body.length?offset+1600:null,
            truncated:offset>0 || offset+1600<body.length};
        }else result=this.mailbox.rows(session.id,{filter:"all",limit,beforeCursor:input.cursor??undefined});
      }
    }
    const output={tool:input.tool,observedAt:new Date().toISOString(),referenceOnly:true,...result};
    return output;
  }
  validateExternalRead(reference,rootTaskId,expected) {
    const {route,root}=this.scope(reference,rootTaskId);
    if(route.activeBinding.bindingId!==expected.bindingId||route.routingVersion!==expected.routingVersion||root.revision!==expected.rootRevision||root.resource_version!==expected.rootResourceVersion)fail('COORDINATION_READ_SCOPE_CHANGED');
    return true;
  }
  scope(reference,rootTaskId) {
    const source=this.store.getSession(reference.sessionId),route=this.store.getLogicalSessionByLegacySessionId(reference.sessionId);
    const root=source?.taskId && this.store.getTask(source.taskId);
    if(!root || root.id!==rootTaskId || source.sessionKind!=="worker" || source.projectId!==root.project_id
      || root.archived || root.deletion_status || source.archived || source.deletedAt || route?.archived
      || route?.activeBinding?.state!=="active" || route.activeBinding.bindingId!==reference.bindingId)fail("COORDINATION_READ_SCOPE_INVALID");
    if (root.current_session_id !== source.id && !coordinationDelegation(this.store, route.logicalSessionId)) fail("COORDINATION_READ_SCOPE_INVALID");
    requireAccess({session:source},"read");
    return {source,route,root};
  }
  executionSnapshot(task,session) {
    const latest=this.store.selectOne("SELECT task_id FROM agent_operations WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",[session.id]);
    const operation=this.store.getRunningAgentTaskForSession(session.id) ?? (latest && this.store.getAgentTask(latest.task_id));
    const dispatch=operation && this.store.selectOne("SELECT * FROM task_coordination_dispatches WHERE operation_id=?",[operation.taskId]);
    const adopted=operation && this.store.selectOne("SELECT * FROM session_mailbox_messages WHERE operation_id=? AND disposition='adopted' AND adopted_turn_id IS NOT NULL",[operation.taskId]);
    const logical=this.store.getLogicalSessionByLegacySessionId(session.id);
    const turnId=adopted?.adopted_turn_id ?? operation?.targetTurnId ?? session.external?.activeTurnId ?? null;
    const bindingId=adopted?.adopted_binding_id ?? logical?.activeBinding?.bindingId;
    const turn=turnId && this.store.getSessionTurn(session.id,bindingId,turnId);
    const status=turn?.executionStatus ?? turn?.execution_status ?? (adopted ? "blocked" : operation?.status) ?? session.status;
    const final=turnId && this.store.selectOne(`SELECT id,substr(text,1,1200) AS text FROM session_items WHERE session_id=? AND turn_id=?
      AND type='agentMessage' AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning') ORDER BY created_at DESC,id DESC LIMIT 1`,[session.id,turnId]);
    const activity=turnId && this.store.selectOne(`SELECT id,type,title,substr(text,1,800) AS text,status,created_at FROM session_items
      WHERE session_id=? AND turn_id=? AND type IN ('commandExecution','toolExecution','mcpToolCall','customToolCall','webSearch')
      ORDER BY created_at DESC,id DESC LIMIT 1`,[session.id,turnId]);
    const acceptedAt=dispatch?.created_at ?? operation?.createdAt ?? null;
    const startedAt=turn?.startedAt ?? turn?.started_at ?? (adopted ? null : operation?.startedAt) ?? null;
    const endedAt=turn?.endedAt ?? turn?.ended_at ?? (adopted ? null : operation?.completedAt) ?? null;
    const observedAt=new Date().toISOString();
    const duration=(start,end)=>{const a=Date.parse(start),b=Date.parse(end);return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?b-a:null;};
    const dispatchBlock=adopted && !turn ? {kind:"blocked",code:"DISPATCH_RECEIPT_NOT_FOUND",message:"接手该消息的执行缺少有效回执，保留原消息。"}
      : operation?.source?.dispatchBlock ?? null;
    return {taskId:task.id,sessionId:session.id,operationId:operation?.taskId??null,dispatchId:dispatch?.dispatch_id??null,
      turnId,status,targetOutcome:"not_assessed",acceptanceState:task.lifecycle_state,
      phase:['completed','failed','cancelled'].includes(status) ? status : dispatchBlock?.kind==='paused' ? 'paused' : dispatchBlock ? "waiting_dispatch" : ["queued","accepted"].includes(status) ? "queued" : status === "running" ? "executing" : status,
      timestamps:{acceptedAt,startedAt,endedAt,lastActivityAt:session.external?.lastOutputAt ?? activity?.created_at ?? operation?.updatedAt ?? null,observedAt},
      durations:{queueMs:duration(acceptedAt,startedAt),executionMs:duration(startedAt,endedAt ?? observedAt),totalMs:duration(acceptedAt,endedAt ?? observedAt)},
      currentOperation:activity ? {messageId:activity.id,type:activity.type,title:activity.title,excerpt:activity.text,status:activity.status} : null,
      evidenceGaps:[...(!startedAt?["execution_start_not_recorded"]:[]),...(!activity?["current_command_not_recorded"]:[]),"fine_grained_phase_timing_unavailable"],
      cancellation:operation?.executionEvidence?.cancellation??null,
      manualChildHold:manualChildHold(this.store,task.id),
      latestResult:final?{messageId:final.id,excerpt:final.text}:null,
      queueDepth:this.store.listQueuedAgentTasksForSession(session.id,100).length,dispatchBlock,
      verification:this.verificationBudget?.stateForOperation(operation?.taskId)??null,
      instruction:"状态为running不能证明测试命令已启动。时间只来自记录，未知阶段不得推断。执行结束不代表目标完成；结果全文按messageId读取。"};
  }
  diagnostics(reference,rootTaskId) {
    const targets=this.store.selectAll(`SELECT target_task_id FROM task_coordination_dispatches WHERE parent_task_id=? AND target_task_id IS NOT NULL
      ORDER BY CASE WHEN status IN ('running','queued','preparing','waiting_dispatch','blocked') THEN 0 ELSE 1 END,created_at DESC LIMIT 20`,[rootTaskId]);
    const ids=[...new Set(targets.map(row=>row.target_task_id))];
    const snapshots=[];
    for(const id of ids){try{snapshots.push(this.execute(reference,rootTaskId,{tool:"read_execution",taskId:id}));}
      catch(error){snapshots.push({taskId:id,errorCode:error.code??"EXECUTION_DIAGNOSTICS_UNAVAILABLE"});}}
    return {items:snapshots,selection:"active_and_recent_dispatch_targets",hasMore:targets.length===20};
  }
  revisionFor(reference,rootTaskId,input) {
    const {root}=this.scope(reference,rootTaskId),task=this.task(root,input.taskId);
    if(["read_execution","read_messages","read_message","read_mailbox"].includes(input.tool)) {
      const session=this.session(task,input.sessionId,input.taskId);
      const latest=this.store.selectOne("SELECT task_id,status,updated_at FROM agent_operations WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",[session.id]);
      const mailbox=input.tool==="read_mailbox" ? this.store.selectOne("SELECT MAX(sequence) AS sequence,MAX(updated_at) AS updatedAt FROM session_mailbox_messages WHERE recipient_session_id=?",[this.store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId??session.id]):null;
      const verification=input.tool==="read_execution" ? this.verificationBudget?.stateForOperation(
        this.store.getRunningAgentTaskForSession(session.id)?.taskId ?? latest?.task_id) : null;
      return JSON.stringify([session.status,session.updatedAt,latest,this.store.sessionTimelineRevision(session.id),mailbox,verification,
        input.tool==="read_execution"?manualChildHold(this.store,task.id):null]);
    }
    if(input.tool==="read_task")return JSON.stringify([task.id,task.revision,task.resource_version,task.lifecycle_state,task.execution_status,task.creation_state,task.current_session_id,task.archived,task.deletion_status,this.delivery(task)]);
    return String(this.store.stateRevision());
  }
  delivery(task) {
    if (!task.parent_task_id) return null;
    return this.store.selectOne(`SELECT op.operation_id AS operationId,op.phase,op.state,op.error_code AS errorCode,
      w.resource AS waitReason,json_extract(op.progress_json,'$.gitJobId') AS gitJobId
      FROM child_task_delivery_operations op LEFT JOIN coordination_waits w ON w.owner=op.operation_id AND w.condition='session_idle'
      WHERE op.child_task_id=? AND op.parent_task_id=? AND op.state<>'superseded'
      ORDER BY op.created_at DESC,op.rowid DESC LIMIT 1`,[task.id,task.parent_task_id]) ?? null;
  }
  task(root,id) {
    if (id==null || id===root.id) return root;
    const task=this.store.getTask(id);
    if (!task) fail("COORDINATION_READ_TASK_NOT_FOUND");
    if (!isDescendant(this.store,root,task)) fail("COORDINATION_READ_OUTSIDE_SCOPE");
    return task;
  }
  session(task,id,explicitTaskId) {
    const route=id && this.store.getLogicalSession(id);
    const session=this.store.getSession(route?.legacySessionId ?? id ?? task.current_session_id);
    if (!session) fail("COORDINATION_READ_SESSION_NOT_FOUND");
    if (!session.taskId || explicitTaskId && session.taskId!==explicitTaskId) fail("COORDINATION_READ_OUTSIDE_SCOPE");
    if (session.taskId!==task.id) this.task(task,session.taskId);
    return session;
  }
}
