export class TaskCompletionError extends Error {
  constructor(code, message, statusCode = 409) {
    super(message);
    this.name = "TaskCompletionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class TaskCompletionService {
 constructor({store,onCompleted=null,now=()=>new Date(),uiTtlMs=5*60000,sessionTtlMs=30*60000}={}) {Object.assign(this,{store,onCompleted,now,uiTtlMs,sessionTtlMs});}
 async #command(method,args,{taskId,prepare=false,revalidate=()=>{}}={}) {
   await revalidate();
   const context={now:this.now().toISOString(),uiTtlMs:this.uiTtlMs,sessionTtlMs:this.sessionTtlMs,childConfigured:Boolean(this.childDelivery)};
   const preparation=prepare?await this.store.authorizeTaskCompletionPreparation(context,method,args):null;
   if(preparation?.refusal)throw Object.assign(new TaskCompletionError(preparation.refusal.code,preparation.refusal.message,preparation.refusal.statusCode),preparation.refusal);
   if(preparation?.value?.terminalResult)return preparation.value.terminalResult;
   if(preparation?.value?.idempotentReplay)return preparation.value;
   const expectedTask=preparation?.value?.task??(taskId?await this.store.getTask(taskId):null);
   const childSnapshot=prepare&&expectedTask?.parent_task_id&&this.childDelivery?await this.childDelivery.prepareVersion(taskId,{revalidate}):null;
   await revalidate();
   const result=await this.store[method]({now:this.now().toISOString(),uiTtlMs:this.uiTtlMs,sessionTtlMs:this.sessionTtlMs,expectedTask,childSnapshot,childConfigured:Boolean(this.childDelivery)},...args);
   if(result?.refusal)throw Object.assign(new TaskCompletionError(result.refusal.code,result.refusal.message,result.refusal.statusCode),result.refusal);
   return result?.value??result;
 }
 async issueMacOSIntent(taskId,input={},actor={}) {
   if(actor.type!=="user"||actor.id!=="user:local-macos")throw new TaskCompletionError("DIRECT_USER_INTENT_REQUIRED","Only the local user may issue a macOS intent.",403);
   return this.issueUserIntent(taskId,input,actor);
 }
 async issueUserIntent(taskId,input={},actor={},options={}) {return this.#command('issueTaskCompletionUserIntent',[taskId,input,actor],{taskId,prepare:true,...options});}
 async completeFromMacOS(taskId,input={}) {return this.completeFromUser(taskId,input,{type:'user',id:'user:local-macos'});}
 async completeFromUser(taskId,input={},actor={},options={}) {
   const result=await this.#command('completeTaskFromUserIntent',[taskId,input,actor],{taskId,prepare:true,...options});
   await this.#completed(result);return result;
 }
 async completeFromSession(input={},metadata={}) {
   const result=await this.#command('completeTaskFromSessionIntent',[input,metadata],{taskId:input.targetTaskId,prepare:true});
   await this.#completed(result);return result;
 }
 async #completed(result) {
   await this.onCompleted?.(result.task,result.operation);
   if(result.childDelivery) {
     try { await this.childDelivery?.wake(result.childDelivery.operationId); }
     catch { /* Approval and its child.delivery intent committed atomically; the durable owner retries the wake. */ }
   }
 }
 async listAudit(taskId,limit) {return this.#command('readTaskCompletionAudit',[taskId,limit]);}
 async getAuditOperation(operationId) {return this.#command('readTaskCompletionAuditOperation',[operationId]);}
 async rejectNonDirectAttempt(taskId,input={}) {return this.#command('rejectTaskCompletionNonDirectAttempt',[taskId,input]);}
}
