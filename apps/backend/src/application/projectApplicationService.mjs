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
  #modeSelections = new Map();
  async updateTask(id, patch, knownTask) {
    if (typeof patch?.coordinationEnabled !== "boolean") return this.#saveTask(id, patch);
    // Sequence selection/validation, not persistence: a slow write cannot hold
    // the Session's mode lock or delay dispatch after a selection is admitted.
    const select = async () => {
      let task = knownTask;
      if (patch.coordinationEnabled && this.assertCoordinationCanEnable) {
        task ??= await this.getTask(id);
        if (!task.coordination_enabled) await this.assertCoordinationCanEnable(task);
      }
      const finishMode = this.setSessionMode?.(id, task?.current_session_id, patch.coordinationEnabled);
      return { saving: this.#saveTask(id, patch, finishMode, task?.current_session_id) };
    };
    const previous = this.#modeSelections.get(id);
    const selection = previous ? previous.catch(() => {}).then(select) : select();
    this.#modeSelections.set(id, selection);
    try {
      const { saving } = await selection;
      return await saving;
    } finally {
      if (this.#modeSelections.get(id) === selection) this.#modeSelections.delete(id);
    }
  }
  async #saveTask(id, patch, finishMode, modeSessionId) {
    let result;
    try {
      result = modeSessionId ? await this.#call("projectTaskUpdateTask", id, patch, modeSessionId)
        : await this.#call("projectTaskUpdateTask", id, patch);
      if (result.refusal) throw Object.assign(new Error(result.refusal.message), result.refusal);
    } catch (error) {
      if (error.outcome !== "unknown") finishMode?.(false);
      throw error;
    }
    finishMode?.(true);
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
