import {AsyncCoordinationPort,installCoordinationMethods} from './asyncCoordinationServices.mjs';
export class ChildTaskReclamationService extends AsyncCoordinationPort {
  constructor({store,resources,artifacts,beforePurge=()=>{}}){super({store});Object.assign(this,{resources,artifacts,beforePurge});this.running=new Map();}
  executeEffect({taskId}){
    if(this.running.has(taskId))return this.running.get(taskId);
    const flight=this.reclaim(taskId).finally(()=>this.running.delete(taskId));this.running.set(taskId,flight);return flight;
  }
  async purgePage(taskId) {
    try { return await this.purge(taskId); }
    catch (error) {
      await this.failed(taskId, `清理历史记录失败 · ${[error.code,error.message].filter(Boolean).join(" · ")}`);
      throw error;
    }
  }
  async reclaim(taskId){
    if(!await this.prepare(taskId))return;
    try{
      if(await this.artifacts?.childCleanup.pending(taskId))await this.artifacts.childCleanup.drain(taskId);
      await this.resources.reclaimDeletedTask(taskId);await this.beforePurge(taskId);
      return await this.purge(taskId);
    }catch(error){if(error.outcome!=='unknown')await this.failed(taskId,[error.code,error.message].filter(Boolean).join(" · "));throw error;}
  }
}
installCoordinationMethods(ChildTaskReclamationService,'childReclamation');
