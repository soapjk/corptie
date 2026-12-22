export class WorkspaceContinuationCoordinator {
 constructor({store,resolveAgent,registerQueuedWork=()=>{},scheduleDrain,onEvent=()=>{}}={}){Object.assign(this,{store,resolveAgent,registerQueuedWork,scheduleDrain,onEvent});}
 async #command(method,...args){const result=await this.store[method](...args);for(const event of result.events??[])this.onEvent(event.type,event.payload);return result.value;}
 async enqueueForTransition(id){
  const transition=await this.store.getWorkspaceTransition(id);
  const logical=transition&&await this.store.getLogicalSession(transition.logicalSessionId);
  if(logical?.legacySessionId)await this.resolveAgent?.(logical.legacySessionId);
  const task=await this.#command('enqueueWorkspaceTransitionContinuation',id);
  if(task?.status==='queued'){await this.registerQueuedWork(task);this.scheduleDrain(task.sessionId);}
  return task;
 }
 async assertWorkTarget(task){return this.#command('assertWorkspaceContinuationTarget',task);}
 async requireCommittedRoute(transition){return this.#command('readWorkspaceContinuationCommittedRoute',transition);}
 async recover(){const tasks=await this.#command('recoverWorkspaceTransitionContinuations');for(const task of tasks)if(task?.status==='queued'){await this.registerQueuedWork(task);this.scheduleDrain(task.sessionId);}return tasks;}
 async recordWorkRequeued(task){return this.#command('recordWorkspaceContinuationRequeued',task);}
 async recordWorkStarted(task){return this.#command('recordWorkspaceContinuationStarted',task);}
 async recordWorkSettled(task){return this.#command('recordWorkspaceContinuationSettled',task);}
}
export function continuationOperationId(id){return `workspace-continuation:${id}`;}
