export class ChildDeliveryApprovalError extends Error {
  constructor(code, message, statusCode = 409) {
    super(message);
    this.name = "ChildDeliveryApprovalError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ChildDeliveryApprovalService {
 constructor({store,childDelivery=null,now=()=>new Date(),uiTtlMs=5*60000}={}) {
   Object.assign(this,{store,childDelivery,now,uiTtlMs});
 }
 async #command(method,args,{workerSessionId,prepare=false,revalidate=()=>{}}={}) {
   await revalidate();
   const context={now:this.now().toISOString(),uiTtlMs:this.uiTtlMs,childConfigured:Boolean(this.childDelivery)};
   const preparation=prepare?await this.store.prepareChildDeliveryApproval(context,method,args):null;
   if(preparation?.refusal)throw Object.assign(new ChildDeliveryApprovalError(preparation.refusal.code,preparation.refusal.message,preparation.refusal.statusCode),preparation.refusal);
   if(preparation?.value?.terminalResult)return preparation.value.terminalResult;
   if(preparation?.value?.idempotentReplay)return preparation.value;
   const task=preparation?.value?.task;
   const childSnapshot=prepare&&task?.parent_logical_session_id&&this.childDelivery?await this.childDelivery.prepareVersion(workerSessionId,{revalidate}):null;
   await revalidate();
   const result=await this.store[method]({...context,now:this.now().toISOString(),preparedParentId:task?.parent_logical_session_id??null,childSnapshot},...args);
   if(result?.refusal)throw Object.assign(new ChildDeliveryApprovalError(result.refusal.code,result.refusal.message,result.refusal.statusCode),result.refusal);
   return result?.value??result;
 }
 async issueMacOSIntent(workerSessionId,input={},actor={}) {
   if(actor.type!=="user"||actor.id!=="user:local-macos")throw new ChildDeliveryApprovalError("DIRECT_USER_INTENT_REQUIRED","Only the local user may issue a macOS intent.",403);
   return this.issueUserIntent(workerSessionId,input,actor);
 }
 async issueUserIntent(workerSessionId,input={},actor={},options={}) {return this.#command('issueChildDeliveryIntent',[workerSessionId,input,actor],{workerSessionId,prepare:true,...options});}
 async approveFromMacOS(workerSessionId,input={}) {return this.approveFromUser(workerSessionId,input,{type:'user',id:'user:local-macos'});}
 async approveFromUser(workerSessionId,input={},actor={},options={}) {
   const result=await this.#command('confirmChildDeliveryIntent',[workerSessionId,input,actor],{workerSessionId,prepare:true,...options});
   if(result.childDelivery && !result.idempotentReplay) {
     try { await this.childDelivery?.wake(result.childDelivery.operationId); }
     catch { /* Approval and its child.delivery intent committed atomically; the durable owner retries the wake. */ }
   }
   return result;
 }
 async listAudit(workerSessionId,limit) {return this.#command('readWorkerSessionCompletionAudit',[workerSessionId,limit]);}
 async getAuditOperation(operationId) {return this.#command('readWorkerSessionCompletionAuditOperation',[operationId]);}
 async rejectNonDirectAttempt(workerSessionId,input={}) {return this.#command('rejectWorkerSessionCompletionNonDirectAttempt',[workerSessionId,input]);}
}
