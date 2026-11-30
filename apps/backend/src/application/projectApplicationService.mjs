import * as projectErrors from "./projectApplicationErrors.mjs";
import {TaskIntegrationAcceptanceService} from "./taskIntegrationAcceptanceService.mjs";
import {parseAcceptanceAssessment,TaskAcceptanceError} from "./taskAcceptance.mjs";
export {ProjectNotFoundError,TaskNotFoundError,SessionNotFoundError,EntityCreationConflictError,DependencyCycleError} from "./projectApplicationErrors.mjs";
export {projectCreationMatches} from "./projectCreationIdentity.mjs";

export class ProjectApplicationService {
  constructor({store,onEntityChanged=null,prepareParentForChild=null}) { this.prepareParentForChild=prepareParentForChild; this.store=store;this.onEntityChanged=onEntityChanged;this.integrationAcceptance=new TaskIntegrationAcceptanceService({store}); }
  async #call(method,...args){
    try{return await this.store[method](...args);}catch(error){const ErrorType=projectErrors[error.name]??({TypeError,RangeError,TaskAcceptanceError})[error.name];if(typeof ErrorType==='function')Object.setPrototypeOf(error,ErrorType.prototype);throw error;}
  }
  emit(type,entity,action) { this.onEntityChanged?.(type,{action,entity});return entity; }
  async createProject(input, options = {}) {
    const { entity, notify } = await this.#call("projectTaskCreateProject", input, { ...options, includeCreationStatus: true });
    if (notify) this.emit("ProjectChanged", entity, "created");
    return entity;
  }
  async listProjects(...args) {
    let result=await this.#call("projectTaskListProjects",...args);
    return result;
  }
  async getProject(...args) {
    let result=await this.#call("projectTaskGetProject",...args);
    return result;
  }
  async updateProject(...args) {
    let result=await this.#call("projectTaskUpdateProject",...args);
    this.emit("ProjectChanged",result,"updated");
    return result;
  }
  async deleteProject(...args) {
    let result=await this.#call("projectTaskDeleteProject",...args);
    this.emit("ProjectChanged",{id:args[0]},"deleted");
    return result;
  }
  async createTask(input, options = {}) {
    const { entity, notify } = await this.#call("projectTaskCreateTask", input, { ...options, includeCreationStatus: true });
    if (notify) this.emit("TaskChanged", entity, "created");
    return entity;
  }
  async listTasks(...args) {
    let result=await this.#call("projectTaskListTasks",...args);
    return result;
  }
  async listTasksByProject(...args) {
    let result=await this.#call("projectTaskListTasksByProject",...args);
    return result;
  }
  async getTask(...args) {
    let result=await this.#call("projectTaskGetTask",...args);
    return result;
  }
  async updateTask(...args) {
    if (args[1]?.coordinationEnabled === true && this.assertCoordinationCanEnable) {
      const current = await this.getTask(args[0]);
      if (!current.coordination_enabled) await this.assertCoordinationCanEnable(current);
    }
    const result = await this.#call("projectTaskUpdateTask", ...args);
    if (result.refusal) throw Object.assign(new Error(result.refusal.message), result.refusal);
    if (result.coordinationChanged) await this.onCoordinationChanged?.(result.value.id);
    if (!result.unchanged) this.emit("TaskChanged", result.value, "updated");
    return result.value;
  }
  async reviseTask(...args) {
    let result=await this.#call("projectTaskReviseTask",...args);
    this.emit("TaskChanged",result.task,"revised");
    return result;
  }
  async listTaskSnapshots(...args) {
    let result=await this.#call("projectTaskListTaskSnapshots",...args);
    return result;
  }
  async rejectTaskAcceptance(...args) {
    let result=await this.#call("projectTaskRejectTaskAcceptance",...args);
    this.emit("TaskChanged",result,"acceptance-rejected-by-user");
    return result;
  }
  async recordAcceptanceAssessment(id,input={}) {
    const task=await this.getTask(id);
    const snapshot=await this.integrationAcceptance.validateSnapshotForAssessment(task,input);
    const {expectedExecution,...assessmentInput}=input;
    const result=await this.#call("projectTaskRecordAcceptanceAssessment",id,assessmentInput,{task,snapshot,expectedExecution});
    return this.emit("TaskChanged",result,parseAcceptanceAssessment(result.acceptance_assessment_json)?.status==='passed'?'acceptance-passed':'acceptance-not-proven');
  }
  async deleteTask(...args) {
    let result=await this.#call("projectTaskDeleteTask",...args);
    this.emit("TaskChanged",{id:args[0]},"deleted");
    return result;
  }
  async bindSession(...args) {
    let result=await this.#call("projectTaskBindSession",...args);
    this.emit("TaskChanged",await this.getTask(args[1]),"session-bound");
    return result;
  }
  async listSessionsByTask(...args) {
    let result=await this.#call("projectTaskListSessionsByTask",...args);
    return result;
  }
  async addDependency(...args) {
    let result=await this.#call("projectTaskAddDependency",...args);
    this.emit("TaskChanged",result,"dependency-added");
    return result;
  }
  async removeDependency(...args) {
    let result=await this.#call("projectTaskRemoveDependency",...args);
    this.emit("TaskChanged",{id:args[0],targetTaskId:args[1]},"dependency-removed");
    return result;
  }
  async listDependencies(...args) {
    let result=await this.#call("projectTaskListDependencies",...args);
    return result;
  }
  async listDependents(...args) {
    let result=await this.#call("projectTaskListDependents",...args);
    return result;
  }
  async wouldCreateCycle(...args) {
    let result=await this.#call("projectTaskWouldCreateCycle",...args);
    return result;
  }
}
