import {AsyncCoordinationPort,installCoordinationMethods} from './asyncCoordinationServices.mjs';
export class ChildTaskReclamationService extends AsyncCoordinationPort {
  constructor({store,resources,artifacts,beforePurge=()=>{}}){super({store});Object.assign(this,{resources,artifacts,beforePurge});this.running=new Map();}
  executeEffect({workerSessionId}){
    if(this.running.has(workerSessionId))return this.running.get(workerSessionId);
    const flight=this.reclaim(workerSessionId).finally(()=>this.running.delete(workerSessionId));this.running.set(workerSessionId,flight);return flight;
  }
  async purgePage(workerSessionId) {
    try { return await this.purge(workerSessionId); }
    catch (error) {
      await this.failed(workerSessionId, `清理历史记录失败 · ${[error.code,error.message].filter(Boolean).join(" · ")}`);
      throw error;
    }
  }
  async reclaim(workerSessionId){
    if(!await this.prepare(workerSessionId))return;
    try{
      if(await this.artifacts?.childCleanup.pending(workerSessionId))await this.artifacts.childCleanup.drain(workerSessionId);
      await this.resources.reclaimDeletedWorkerSession(workerSessionId);await this.beforePurge(workerSessionId);
      return await this.purge(workerSessionId);
    }catch(error){if(error.outcome!=='unknown')await this.failed(workerSessionId,[error.code,error.message].filter(Boolean).join(" · "));throw error;}
  }
}
installCoordinationMethods(ChildTaskReclamationService,'childReclamation');
