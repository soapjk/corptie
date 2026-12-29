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
  async createWorkerSession(input, options = {}) {
    const { entity, notify } = await this.#call("projectTaskCreateWorkerSession", input, { ...options, includeCreationStatus: true });
    if (notify) this.emit("WorkerSessionChanged", entity, "created");
    return entity;
  }
  async listWorkerSessions(...args) {
    let result=await this.#call("projectTaskListWorkerSessions",...args);
    return result;
  }
  async listWorkerSessionsByProject(...args) {
    let result=await this.#call("projectTaskListWorkerSessionsByProject",...args);
    return result;
  }
  async getWorkerSession(...args) {
    let result=await this.#call("projectTaskGetWorkerSession",...args);
    return result;
  }
  #modeSelections = new Map();
  async updateWorkerSession(id, patch, knownWorkerSession) {
    if (typeof patch?.coordinationEnabled !== "boolean") return this.#saveWorkerSession(id, patch);
    return this.#selectMode(id, patch, knownWorkerSession,
      (finish, sessionId) => this.#saveWorkerSession(id, patch, finish, sessionId));
  }
  // Keep the logical owner, routing guard and atomic metadata patch of the
  // device command while selecting the same runtime policy as the task editor.
  patchOwnedSessionMode(owner, patch) {
    if (typeof patch.coordinationEnabled !== "boolean") {
      throw Object.assign(new Error("INVALID_SESSION_COMMAND"), {code:"INVALID_SESSION_COMMAND",statusCode:400});
    }
    if (owner.sessionKind !== "worker" || !owner.isCurrentWorker || !owner.historicalSessionId ||
        owner.workerSessionId !== owner.logicalSessionId || owner.archived || owner.sessionArchived || owner.sessionDeletedAt) {
      throw Object.assign(new Error("COORDINATION_SESSION_REQUIRED"), {code:"COORDINATION_SESSION_REQUIRED",statusCode:409});
    }
    const worker = {id: owner.workerSessionId, legacy_session_id: owner.historicalSessionId, coordination_enabled: owner.coordinationEnabled};
    return this.#selectMode(worker.id, patch, worker, finish =>
      this.#persistSession(worker.id, finish, async () => ({
        value: await this.store.patchOwnedSessionMetadata(owner.logicalSessionId, patch, owner.routingVersion),
        coordinationChanged: Boolean(owner.coordinationEnabled) !== patch.coordinationEnabled
      })));
  }
  async #selectMode(id, patch, knownWorkerSession, persist) {
    // Sequence selection/validation, not persistence: a slow write cannot hold
    // the Session's mode lock or delay dispatch after a selection is admitted.
    const select = async () => {
      if (knownWorkerSession && knownWorkerSession.id !== id)
        throw Object.assign(new Error("Coordination Session changed."), {code:"COORDINATION_SESSION_REQUIRED",statusCode:409});
      let workerSession = knownWorkerSession;
      if (patch.coordinationEnabled && this.assertCoordinationCanEnable) {
        workerSession ??= await this.getWorkerSession(id);
        if (!workerSession.coordination_enabled) await this.assertCoordinationCanEnable(workerSession);
      }
      const finishMode = this.setSessionMode?.(id, workerSession?.legacy_session_id, patch.coordinationEnabled);
      return { saving: persist(finishMode, workerSession?.legacy_session_id) };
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
  async #saveWorkerSession(id, patch, finishMode, modeSessionId) {
    return this.#persistSession(id, finishMode, async () => {
      const result = modeSessionId ? await this.#call("projectTaskUpdateWorkerSession", id, patch, modeSessionId)
        : await this.#call("projectTaskUpdateWorkerSession", id, patch);
      if (result.refusal) throw Object.assign(new Error(result.refusal.message), result.refusal);
      return { ...result, notify: !result.unchanged };
    });
  }
  async #persistSession(id, finishMode, write) {
    let result;
    try {
      result = await write();
    } catch (error) {
      if (error.outcome !== "unknown") finishMode?.(false);
      throw error;
    }
    finishMode?.(true);
    if (result.coordinationChanged) await this.onCoordinationChanged?.(id);
    if (result.notify) this.emit("WorkerSessionChanged", result.value, "updated");
    return result.value;
  }
  async reviseWorkerSession(...args) {
    let result=await this.#call("projectTaskReviseWorkerSession",...args);
    this.emit("WorkerSessionChanged",result.workerSession,"revised");
    return result;
  }
  async listWorkerSessionSnapshots(...args) {
    let result=await this.#call("projectTaskListWorkerSessionSnapshots",...args);
    return result;
  }
  async rejectWorkerSessionAcceptance(...args) {
    let result=await this.#call("projectTaskRejectWorkerSessionAcceptance",...args);
    this.emit("WorkerSessionChanged",result,"acceptance-rejected-by-user");
    return result;
  }
  async recordAcceptanceAssessment(id,input={}) {
    const workerSession=await this.getWorkerSession(id);
    const snapshot=await this.integrationAcceptance.validateSnapshotForAssessment(workerSession,input);
    const {expectedExecution,...assessmentInput}=input;
    const result=await this.#call("projectTaskRecordAcceptanceAssessment",id,assessmentInput,{workerSession,snapshot,expectedExecution});
    return this.emit("WorkerSessionChanged",result,parseAcceptanceAssessment(result.acceptance_assessment_json)?.status==='passed'?'acceptance-passed':'acceptance-not-proven');
  }
  async deleteWorkerSession(...args) {
    let result=await this.#call("projectTaskDeleteWorkerSession",...args);
    this.emit("WorkerSessionChanged",{id:args[0]},"deleted");
    return result;
  }
  async bindSession(...args) {
    let result=await this.#call("projectTaskBindSession",...args);
    this.emit("WorkerSessionChanged",await this.getWorkerSession(args[1]),"session-bound");
    return result;
  }
  async listSessionsByWorkerSession(...args) {
    let result=await this.#call("projectTaskListSessionsByWorkerSession",...args);
    return result;
  }
  async addDependency(...args) {
    let result=await this.#call("projectTaskAddDependency",...args);
    this.emit("WorkerSessionChanged",result,"dependency-added");
    return result;
  }
  async removeDependency(...args) {
    let result=await this.#call("projectTaskRemoveDependency",...args);
    this.emit("WorkerSessionChanged",{id:args[0],targetWorkerSessionId:args[1]},"dependency-removed");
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
