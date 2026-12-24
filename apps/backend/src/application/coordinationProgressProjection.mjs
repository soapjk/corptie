// Pure presentation projection. Session/dispatch/acceptance authorities supply
// facts; this module never changes execution or infers acceptance from a reply.
export const COORDINATION_PROGRESS_STATES = Object.freeze([
  'preparing', 'queued', 'running', 'waiting_input', 'blocked', 'idle', 'reviewing', 'delivered', 'accepted', 'cancelled', 'waiting_dependency', 'continuation_queued', 'paused', 'needs_attention'
]);
const rank = Object.freeze({
  needs_attention:8, waiting_input:0, blocked:2, paused:3, waiting_dependency:4,
  running:5, preparing:6, queued:7, continuation_queued:7, idle:8, reviewing:5,
  delivered:9, accepted:10, cancelled:11
});
export function projectCoordinationAssignment(input) {
  let phase = input.phase ?? null;
  let state, reason = input.reason ?? '';
  const activeDispatch = ['running','waiting_input'].includes(input.dispatchState);
  const executing = input.executionState === 'running' || (input.operationStatus === 'running' &&
    !input.inconsistent && input.executionState !== 'blocked');
  if (input.reclamationRequested && input.reclaimed) state = 'delivered';
  else if (input.mailboxFailed) state = 'blocked';
  else if (input.reclamationError && input.deliveryVerified) state = 'blocked';
  else if (input.reclamationRequested && input.phase==='reclamation' && input.deliveryVerified) state = 'running';
  else if (input.reclamationRequested && ['queued','running'].includes(input.deliveryState)) state = input.deliveryState;
  else if (input.acceptanceVerified === true) state = 'accepted';
  else if (input.deliveryVerified === true) state = 'delivered';
  else if(['paused_user','paused_budget'].includes(input.continuationState))state='paused';
  else if(input.continuationState==='waiting_dependency')state='waiting_dependency';
  else if(input.continuationState==='queued')state='continuation_queued';
  else if (input.reclamationError === 'CHILD_PAUSED_BY_USER' || (input.deliveryState === 'waiting' && input.deliveryErrorCode === 'CHILD_PAUSED_BY_USER')) state = 'paused';
  else if (input.deliveryState==='waiting' && input.deliveryErrorCode==='CHILD_DELIVERY_CONFLICT_DECISION') state='waiting_input';
  else if ((input.deliveryState === 'waiting' && input.deliveryErrorCode) ||
    ['REPOSITORY_COMMIT_IN_PROGRESS','REPOSITORY_BUSY','TASK_HIERARCHY_BUSY'].includes(input.reclamationError)) state = 'waiting_dependency';
  else if (input.deliveryState === 'blocked' || input.reclamationError) state = 'blocked';
  else if (['delivery','reclamation'].includes(input.phase)) state = input.deliveryState === 'queued' ? 'queued' : 'running';
  else if (input.dispatchState === 'cancelled') state = 'cancelled';
  else if (input.waitingInput === true) state = 'waiting_input';
  else if (input.phase==='execution' && activeDispatch && ['completed','failed','cancelled'].includes(input.operationStatus)) {
    state = {completed:'idle',failed:'blocked',cancelled:'cancelled'}[input.operationStatus];
  }
  else if (input.phase==='execution' && executing && activeDispatch) state='running';
  else if (input.continuationState==='needs_attention') state='needs_attention';
  else if (input.executionState==='blocked' && input.dispatchState==='running') state='blocked';
  else if (input.dispatchState==='waiting_input') state='needs_attention';
  else if (input.inconsistent || input.dispatchState === 'unknown') {
    state = 'needs_attention';
    reason ||= input.inconsistent ? '子会话已经停止，派发记录仍显示运行中。' : '派发记录缺少执行回执，请核对原派发记录和子会话的执行记录。';
  }
  else if (input.reviewStatus) state = input.reviewStatus;
  else if (input.dispatchState === 'completed') state = 'idle';
  else if (input.dispatchState === 'blocked' || input.dispatchState === 'failed') state = 'blocked';
  else if (['accepted','preparing','waiting_workspace'].includes(input.dispatchState)) state = 'preparing';
  else if (['queued','waiting_dispatch'].includes(input.dispatchState)) state = 'queued';
  else if (input.executionState === 'running' || input.dispatchState === 'running') state = 'running';
  else { state = 'needs_attention'; reason ||= '缺少可识别的派发执行状态。'; }
  if (input.reclamationRequested && !input.reclaimed && !input.mailboxFailed && !input.deliveryState && !input.reclamationError
      && !['paused','needs_attention','waiting_dependency','waiting_input','blocked','cancelled'].includes(state)
      && !['blocked','failed','unknown','cancelled'].includes(input.dispatchState)) {
    if (input.mailboxWorkStatus === 'cancelled' && input.phase === 'shadow') {
      state = 'blocked';
      reason ||= '回收审核的投递已取消，未登记交付作业。';
    } else if (input.mailboxWorkStatus === 'completed' && input.phase === 'shadow') {
      state = 'blocked';
      reason = '影子审核已结束，宿主仍未登记交付作业。';
    } else if (['running','queued'].includes(input.mailboxWorkStatus)) {
      state = input.mailboxWorkStatus;
    } else if (input.dispatchState==='accepted' || input.dispatchState==='preparing') {
      state = 'queued';
    } else {
      state = 'blocked';
      reason ||= '回收请求已受理，宿主缺少可继续执行的交付作业。';
    }
  }
  if (phase === 'execution' && !input.deliveryVerified && !input.waitingInput && !input.reclamationRequested &&
      ['idle','running','queued','needs_attention','blocked'].includes(state)) {
    if (state==='idle' && input.verificationStatus==='passed') phase='verification';
    if (input.verificationStatus === 'running') { phase='verification'; state='running'; }
    if (input.verificationStatus === 'reserved') {
      phase='verification';
      const ended=['completed','failed','cancelled'].includes(input.dispatchState);
      state=ended?'blocked':'queued';
      reason ||= ended?'执行回合已结束，验证只有预留记录，命令尚无启动回执。':'验证已预留，等待命令启动。';
    }
    if (state==='idle' && ['failed','not_started','unknown','cancelled'].includes(input.verificationStatus)) {
      phase='verification'; state='blocked';
      reason ||= {failed:'验证命令执行失败。',not_started:'验证命令未启动。',unknown:'验证中断，宿主缺少命令退出回执。',cancelled:'验证命令已取消。'}[input.verificationStatus];
    }
  }
  return { ...(input.verificationAt ? {verificationAt:input.verificationAt} : {}), ...(input.reclamationRequested ? {reclamationRequested:true} : {}), assignmentId:input.assignmentId, workerSessionId:input.workerSessionId ?? null, sessionId:input.sessionId ?? null,
    title:input.title, state, phase, previousExecutionStatus:input.previousExecutionStatus ?? null, summary:input.summary ?? '', reason,
    ...(input.deliverables?.length ? { deliverables: input.deliverables } : {}),
    reportMessageId:input.reportMessageId ?? null, updatedAt:input.updatedAt };
}
export function projectCoordinationProgress({ batchId, parentSessionId, revision, updatedAt, assignments, focus = '', decision = '' }, project = projectCoordinationAssignment) {
  if (!batchId || !parentSessionId || assignments.length > 10000) throw new TypeError('Invalid coordination progress input.');
  const counts = Object.fromEntries(COORDINATION_PROGRESS_STATES.map(state => [state, 0]));
  const ids = new Set();
  const items = assignments.map(input => {
    if (!input.assignmentId || ids.has(input.assignmentId)) throw new TypeError('Duplicate coordination assignment.');
    ids.add(input.assignmentId);
    const row = project(input); counts[row.state]++; return row;
  }).sort((a,b) => rank[a.state] - rank[b.state] || a.assignmentId.localeCompare(b.assignmentId));
  return { ...(items.length && items.every(item=>item.reclamationRequested) ? {reclamationRequested:true} : {}), version:1, batchId, parentSessionId, revision, updatedAt, counts, total:items.length,
    items:items.slice(0,3), hasMore:items.length>3, focus, decision };
}

const string={type:'string',maxLength:1000};
const nullableId={type:['string','null'],maxLength:512};
export const coordinationProgressSchema={type:'object',additionalProperties:false,
 required:['version','batchId','parentSessionId','revision','updatedAt','counts','total','items','hasMore','focus','decision'],properties:{
 replyItemId:nullableId,reclamationRequested:{type:'boolean'},groupId:nullableId,planId:nullableId,overallState:{type:'string',maxLength:64},nextAction:{type:'string',maxLength:2000},finalized:{type:'boolean'},pendingDecisionIds:{type:'array',maxItems:200,items:nullableId},reportMessageId:nullableId,summary:{type:'string',maxLength:240},
 version:{const:1},batchId:{type:'string',maxLength:512},parentSessionId:{type:'string',maxLength:512},revision:{type:'integer',minimum:0},updatedAt:string,
 counts:{type:'object',additionalProperties:{type:'integer',minimum:0},maxProperties:14},total:{type:'integer',minimum:0,maximum:10000},
 items:{type:'array',maxItems:3,items:{type:'object',additionalProperties:false,
 required:['assignmentId','workerSessionId','sessionId','title','state','summary','reason','reportMessageId','updatedAt'],properties:{
 verificationAt:string, reclamationRequested:{type:'boolean'}, deliverables:{type:'array',items:{type:'object',additionalProperties:false,required:['artifactId','title','version'],
   properties:{artifactId:{type:'string'},title:{type:'string'},version:{type:'integer',minimum:1},contentHash:{type:'string',pattern:'^[a-f0-9]{64}$'}}}},
 assignmentId:{type:'string',maxLength:512},workerSessionId:nullableId,sessionId:nullableId,title:string,phase:{type:['string','null'],enum:['preparation','dispatch','execution','shadow','delivery','verification','reclamation',null]},previousExecutionStatus:{type:['string','null'],maxLength:64},state:{enum:COORDINATION_PROGRESS_STATES},summary:string,reason:{type:'string',maxLength:2000},reportMessageId:nullableId,updatedAt:string}}},hasMore:{type:'boolean'},focus:string,decision:string}};
