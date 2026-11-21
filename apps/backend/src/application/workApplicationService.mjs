import * as workErrors from "./workApplicationErrors.mjs";
import {TaskIntegrationAcceptanceService} from "./taskIntegrationAcceptanceService.mjs";
import {parseAcceptanceAssessment,TaskAcceptanceError} from "./taskAcceptance.mjs";
export {WorkNotFoundError,TaskNotFoundError,SessionNotFoundError,EntityCreationConflictError,DependencyCycleError} from "./workApplicationErrors.mjs";
export {workCreationMatches} from "./workCreationIdentity.mjs";

export class WorkApplicationService {
  constructor({store,onEntityChanged=null}) { this.store=store;this.onEntityChanged=onEntityChanged;this.integrationAcceptance=new TaskIntegrationAcceptanceService({store}); }
  async #call(method,...args){
    try{return await this.store[method](...args);}catch(error){const ErrorType=workErrors[error.name]??({TypeError,RangeError,TaskAcceptanceError})[error.name];if(typeof ErrorType==='function')Object.setPrototypeOf(error,ErrorType.prototype);throw error;}
  }
  emit(type,entity,action) { this.onEntityChanged?.(type,{action,entity});return entity; }
  async createWork(...args) {
    let result=await this.#call("workTaskCreateWork",...args);
    this.emit("WorkChanged",result,"created");
    return result;
  }
  async listWorks(...args) {
    let result=await this.#call("workTaskListWorks",...args);
    return result;
  }
  async getWork(...args) {
    let result=await this.#call("workTaskGetWork",...args);
    return result;
  }
  async updateWork(...args) {
    let result=await this.#call("workTaskUpdateWork",...args);
    this.emit("WorkChanged",result,"updated");
    return result;
  }
  async deleteWork(...args) {
    let result=await this.#call("workTaskDeleteWork",...args);
    this.emit("WorkChanged",{id:args[0]},"deleted");
    return result;
  }
  async createTask(...args) {
    let result=await this.#call("workTaskCreateTask",...args);
    if(!args[1]?.creationPending) this.emit("TaskChanged",result,"created");
    return result;
  }
  async listTasks(...args) {
    let result=await this.#call("workTaskListTasks",...args);
    return result;
  }
  async listTasksByWork(...args) {
    let result=await this.#call("workTaskListTasksByWork",...args);
    return result;
  }
  async getTask(...args) {
    let result=await this.#call("workTaskGetTask",...args);
    return result;
  }
  async updateTask(...args) {
    const before=await this.getTask(args[0]);
    if(args[1]?.coordinationEnabled===true) await this.assertCoordinationCanEnable?.(before);
    let result=await this.#call("workTaskUpdateTask",...args);
    if(result.refusal) throw Object.assign(new Error(result.refusal.message),result.refusal);
    result=result.value;
    if(args[1] && Object.hasOwn(args[1],"coordinationEnabled") && result.coordination_enabled!==before.coordination_enabled) await this.onCoordinationChanged?.(result.id);
    this.emit("TaskChanged",result,"updated");
    return result;
  }
  async reviseTask(...args) {
    let result=await this.#call("workTaskReviseTask",...args);
    this.emit("TaskChanged",result.task,"revised");
    return result;
  }
  async listTaskSnapshots(...args) {
    let result=await this.#call("workTaskListTaskSnapshots",...args);
    return result;
  }
  async rejectTaskAcceptance(...args) {
    let result=await this.#call("workTaskRejectTaskAcceptance",...args);
    this.emit("TaskChanged",result,"acceptance-rejected-by-user");
    return result;
  }
  async recordAcceptanceAssessment(id,input={}) {
    const task=await this.getTask(id);
    const snapshot=await this.integrationAcceptance.validateSnapshotForAssessment(task,input);
    const {expectedExecution,...assessmentInput}=input;
    const result=await this.#call("workTaskRecordAcceptanceAssessment",id,assessmentInput,{task,snapshot,expectedExecution});
    return this.emit("TaskChanged",result,parseAcceptanceAssessment(result.acceptance_assessment_json)?.status==='passed'?'acceptance-passed':'acceptance-not-proven');
  }
  async deleteTask(...args) {
    let result=await this.#call("workTaskDeleteTask",...args);
    this.emit("TaskChanged",{id:args[0]},"deleted");
    return result;
  }
  async bindSession(...args) {
    let result=await this.#call("workTaskBindSession",...args);
    this.emit("TaskChanged",await this.getTask(args[1]),"session-bound");
    return result;
  }
  async listSessionsByTask(...args) {
    let result=await this.#call("workTaskListSessionsByTask",...args);
    return result;
  }
  async addDependency(...args) {
    let result=await this.#call("workTaskAddDependency",...args);
    this.emit("TaskChanged",result,"dependency-added");
    return result;
  }
  async removeDependency(...args) {
    let result=await this.#call("workTaskRemoveDependency",...args);
    this.emit("TaskChanged",{id:args[0],targetTaskId:args[1]},"dependency-removed");
    return result;
  }
  async listDependencies(...args) {
    let result=await this.#call("workTaskListDependencies",...args);
    return result;
  }
  async listDependents(...args) {
    let result=await this.#call("workTaskListDependents",...args);
    return result;
  }
  async wouldCreateCycle(...args) {
    let result=await this.#call("workTaskWouldCreateCycle",...args);
    return result;
  }
}
