// Shared native routes. Callers authenticate the user before entering; no
// Provider, tool, or Session-supplied actor metadata is accepted here.
export async function handleChildTaskDeliveryHttp({request,response,url,prefix="",service,completion,actor,revalidate,readJson,sendJson,writesAllowed=true}) {
  const path=url.pathname.slice(prefix.length);
  if(path==="/child-progress/notices" && request.method==="GET"){
    await revalidate();
    if(!service)throw error("CAPABILITY_UNAVAILABLE","Child notices unavailable.",503);
    sendJson(response,200,{notices:await service.store.readChildDiscardNotices()});
    return true;
  }
  const status=path.match(/^\/worker-sessions\/([^/]+)\/child-delivery$/);
  const page=path.match(/^\/worker-sessions\/([^/]+)\/child-deliveries$/);
  const operation=path.match(/^\/child-deliveries\/([^/]+)(\/(?:retry|withdraw))?$/);
  const acceptance=path.match(/^\/worker-sessions\/([^/]+)\/(child-acceptance-intents|child-acceptance-confirmations)$/);
  if(!status && !page && !operation && !acceptance) return false;
  if(!writesAllowed && request.method!=="GET") throw error("DEVELOPMENT_PREVIEW_READ_ONLY","Preview delivery records are read-only.",403);
  if(!service || !completion) throw error("CAPABILITY_UNAVAILABLE","Child delivery is unavailable.",503);
  await revalidate();
  if(request.method==="GET" && status) {
    const task=await service.store.getWorkerSession(decodeURIComponent(status[1]));
    if(!task) throw error("TASK_NOT_FOUND","Task not found.",404);
    if (url.searchParams.get("preview") === "artifacts") {
      if (!task.parent_logical_session_id) throw error("CHILD_DELIVERY_SCOPE_INVALID","只有子任务可以预览交付。",409);
      sendJson(response,200,await service.previewArtifacts(task));
      return true;
    }
    sendJson(response,200,await service.store.query('readChildDeliveryWorkerSessionStatus',[task.id]));
  } else if(request.method==="POST" && status) {
    const input=await readJson(request);
    if(input?.action==="request_revision"){
      const fields=["action","parentWorkerSessionId","requestId","dispatchId","revision","reason","confirmed"];
      if(Object.keys(input).length!==fields.length || fields.some(key=>!Object.hasOwn(input,key)) || input.confirmed!==true)
        throw error("INVALID_INPUT","需要确认当前子任务的修改意见。",400);
      await revalidate();
      sendJson(response,202,await service.store.command("requestNativeChildRevision",[decodeURIComponent(status[1]),input,actor]));
      return true;
    }
    if(input?.action==="retry_review" && typeof input.dispatchId==="string" && Object.keys(input).length===2){
      await revalidate();
      sendJson(response,202,await service.store.command("retryChildModelReview",[decodeURIComponent(status[1]),input.dispatchId,actor]));
      return true;
    }
    const preserve=input?.action==='preserve_worktrees' && typeof input.startupId==='string' && input.startupId.length>0
      && typeof input.operationId==='string' && input.operationId.length>0 && Object.keys(input).length===3;
    const history=input?.action==="request_reclamation" && typeof input.parentWorkerSessionId==="string" && input.parentWorkerSessionId.length>0 && Object.keys(input).length===2;
    if(!preserve && !history && (!input || input.action!=='request_reclamation' || Object.keys(input).length!==1))throw error('INVALID_INPUT','需要明确的回收操作。',400);
    await revalidate();
    const receipt=await service.store.command('requestNativeChildReclamation',[decodeURIComponent(status[1]),actor,...(preserve?[{startupId:input.startupId,operationId:input.operationId}]:history?[null,input.parentWorkerSessionId]:[])]);
    sendJson(response,202,receipt);
  } else if(request.method==="POST" && page) {
    const input=await readJson(request);
    if (["retry_creation","cancel_amendment"].includes(input?.action) && typeof input.dispatchId==="string"
        && typeof input.updatedAt==="string" && Object.keys(input).length===3) {
      await revalidate();
      sendJson(response,202,await service.store.command("resolvePendingChildRequest",[decodeURIComponent(page[1]),input,actor]));
      return true;
    }
    if(input?.action!=="reconcile_history" || Object.keys(input).length!==2)throw error("INVALID_INPUT","需要明确选中的历史回收请求。",400);
    await revalidate();
    sendJson(response,200,await service.store.command("reconcileChildReclamationHistory",[decodeURIComponent(page[1]),input.requestIds,actor]));
  } else if(request.method==="GET" && page && url.searchParams.get("preview")==="history") {
    sendJson(response,200,await service.store.query("previewChildReclamationHistory",
      [decodeURIComponent(page[1]),url.searchParams.get("cursor")??""]));
  } else if(request.method==="GET" && page) {
    if([...url.searchParams.keys()].some(key=>!["cursor","limit"].includes(key))) throw error("INVALID_QUERY","Invalid query.",400);
    sendJson(response,200,await service.listParentDeliveries(decodeURIComponent(page[1]),url.searchParams.get("cursor"),url.searchParams.get("limit")));
  } else if(operation && request.method==="GET" && !operation[2]) {
    const value=await service.read(decodeURIComponent(operation[1]));
    if(!value) throw error("CHILD_DELIVERY_NOT_FOUND","Delivery not found.",404);
    sendJson(response,200,value);
  } else if(operation?.[2]==="/withdraw" && request.method==="POST") {
    const input=await readJson(request);
    if(typeof input?.withdrawalVersion!=="string" || !input.withdrawalVersion || Object.keys(input).length!==1)
      throw error("INVALID_INPUT","需要当前作业版本。",400);
    await revalidate();
    sendJson(response,200,await service.store.command("withdrawNativeChildReclamation",
      [decodeURIComponent(operation[1]),input.withdrawalVersion,actor]));
  } else if(operation?.[2] && request.method==="POST") {
    await revalidate(); sendJson(response,200,await service.retry(decodeURIComponent(operation[1])));
  } else if(acceptance && request.method==="POST") {
    const input=await readJson(request),workerSessionId=decodeURIComponent(acceptance[1]);
    const allowed=acceptance[2]==="child-acceptance-intents"
      ? ["requestId","interactionId","uiSurface","displayedWorkerSessionId","displayedTaskTitle","displayedAcceptanceStatus"]
      : ["intentToken","requestId","idempotencyKey"];
    if(Object.keys(input).some(key=>!allowed.includes(key))) throw error("INVALID_INPUT","Unknown completion field.",400);
    const result=acceptance[2]==="child-acceptance-intents"
      ? await completion.issueUserIntent(workerSessionId,input,actor,{revalidate})
      : await completion.approveFromUser(workerSessionId,input,actor,{revalidate});
    sendJson(response,200,result);
  } else throw error("METHOD_NOT_ALLOWED","Method not allowed.",405);
  return true;
}
function error(code,message,statusCode) { return Object.assign(new Error(message),{code,statusCode}); }
