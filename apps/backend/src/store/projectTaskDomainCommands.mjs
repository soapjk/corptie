import { projectDeletionImpact } from "../domain/projectDeletionImpact.mjs";
import { sessionCreationOrigin } from "../application/directUserTaskCreationAuthorization.mjs";
import { validateSessionAutomation } from "../domain/projectSessionAutomation.mjs";
import { projectGitHandlers } from "./projectGitDomain.mjs";
import {CollaborationCore} from "../collaboration/collaborationCore.mjs";
// 项目、任务会话与依赖关系的数据库命令。
//
// 职责：封装业务规则（字段校验、Project 存在性、依赖环检测），
// 数据访问全部委托给 store（corptieStore.mjs 的 CRUD 方法）。

import {
  validateProjectInput,
  validateWorkerSessionInput
} from "../domain/projectTaskValidation.mjs";
import {
  buildAcceptanceAssessment,
  completionSuggestionForTask,
  parseAcceptanceAssessment,
  TaskAcceptanceError
} from "../application/taskAcceptance.mjs";
import { bindIntegrationAssessment } from "./taskIntegrationDatabaseDomain.mjs";
import { isMainThread } from "node:worker_threads";

import { ProjectNotFoundError, TaskNotFoundError, SessionNotFoundError, EntityCreationConflictError, DependencyCycleError } from "../application/projectApplicationErrors.mjs";
class ProjectTaskDatabaseService {
  constructor({ store, onEntityChanged = null }) {
    this.store = store;
    if(isMainThread) throw new Error("Project/WorkerSession database reducers require the database Worker.");
    this.onEntityChanged = onEntityChanged;
  }

  emit(type, entity, action) {
    this.onEntityChanged?.(type, { action, entity });
    return entity;
  }

  // ---- Project ----

  // Internal metadata primitive for legacy fixtures/domain setup. Transports
  // must use ProjectInitializationService; this is not a product create command.
  createProject(input = {}, options = {}) {
    const normalized = validateProjectInput(input, "create", options);
    const workspace = normalized.workspaceId ? this.store.getWorkspace(normalized.workspaceId) : null;
    if (workspace?.location?.transport === "ssh" && workspace.location.executionSupported !== true) {
      const error = new Error("SSH Workspace execution has not been verified. Its configuration is saved, but a Project cannot execute in it yet.");
      error.code = "SSH_EXECUTION_NOT_VERIFIED";
      error.statusCode = 409;
      throw error;
    }
    if (normalized.id) {
      const existing = this.store.getProject(normalized.id);
      if (existing) {
        if (!projectCreationMatches(existing, normalized)) {
          throw new EntityCreationConflictError("Project", normalized.id);
        }
        return existing;
      }
    }
    const project = this.store.runInTransaction(() => this.store.createProject(normalized, options));
    return this.emit("ProjectChanged", project, "created");
  }

  listProjects() {
    return this.store.listProjects();
  }

  getProject(id) {
    const project = this.store.getProject(id);
    if (!project) throw new ProjectNotFoundError(id);
    return project;
  }

  updateProject(id, patch = {}, automation) {
    const current = this.getProject(id);
    const normalized = validateProjectInput(patch, "update");
    const updated = this.store.runInTransaction(() => {
      if (automation !== undefined) {
        const { autoCleanupSessions, autoAdvanceSessions, revision } = validateSessionAutomation(automation);
        if (current.sessionAutomation.revision !== revision) {
          throw Object.assign(new Error("项目自动化设置已更新，请重新打开项目设置。"),
            { code: "SESSION_AUTOMATION_CONFLICT", status: 409, statusCode: 409 });
        }
        this.store.db.run(`UPDATE projects SET auto_cleanup_sessions=?,auto_advance_sessions=?,
          automation_revision=automation_revision+1 WHERE id=?`, [+autoCleanupSessions,+autoAdvanceSessions,id]);
      }
      return this.store.updateProject(id, normalized);
    });
    return this.emit("ProjectChanged", updated, "updated");
  }

  deleteProject(id, expectedImpact) {
    const project = this.getProject(id);
    // This command runs synchronously on the database worker. No write may interleave
    // between checking membership and the repository's deletion transaction.
    const workers = this.store.listWorkerSessionsByProject(id);
    if (expectedImpact != null && projectDeletionImpact(project, workers).stamp !== expectedImpact)
      throw Object.assign(new Error("PROJECT_IMPACT_CHANGED"), { code: "PROJECT_IMPACT_CHANGED", statusCode: 409 });
    // A standalone, unstarted worker has no runtime Session to drive erasure.
    // Retire its reservation through the same guarded command as manual deletion.
    for (const worker of workers) {
      if (worker.lifecycle_state === "todo" && !worker.legacy_session_id && !worker.active_thread_id
          && !worker.active_workspace_id && !worker.parent_logical_session_id
          && !this.store.hasWorkerSessionChildren(worker.id)) this.store.deleteWorkerSession(worker.id);
    }
    const deleted = this.store.deleteProject(id);
    this.emit("ProjectChanged", { id }, "deleted");
    return deleted;
  }

  // ---- WorkerSession ----

  createWorkerSession(input = {}, options = {}) {
    const normalized = validateWorkerSessionInput(input, "create");
    if (normalized.id) {
      const existing = this.store.getWorkerSession(normalized.id);
      if (existing) {
        if (!workerSessionCreationMatches(existing, normalized)
            || (existing.processing_source ?? null) !== (options.processingSource ?? null)
            || (existing.processing_job_id ?? null) !== (options.processingJobId ?? null)
            || !creationOriginMatches(this.store.getWorkerSessionCreationOrigin(existing.id), options.creationOrigin)) {
          throw new EntityCreationConflictError("WorkerSession", normalized.id);
        }
        return existing;
      }
    }
    const origin = sessionCreationOrigin(this.store, options.creationOrigin, normalized.parentWorkerSessionId);
    const workerSession = this.store.createWorkerSession(normalized, origin ?? {}, {
      processingSource: options.processingSource, processingJobId: options.processingJobId,
      creationPending: options.creationPending === true
    });
    return options.creationPending ? workerSession : this.emit("WorkerSessionChanged", workerSession, "created");
  }

  listWorkerSessions(options) {
    return this.store.listWorkerSessions(options);
  }

  listWorkerSessionsByProject(projectId) {
    return this.store.listWorkerSessionsByProject(projectId);
  }

  getWorkerSession(id) {
    const workerSession = this.store.getWorkerSession(id);
    if (!workerSession) throw new TaskNotFoundError(id);
    return workerSession;
  }

  updateWorkerSession(id, patch = {}) {
    const current = this.getWorkerSession(id);
    if (Object.prototype.hasOwnProperty.call(patch, "acceptanceAssessment")
      || Object.prototype.hasOwnProperty.call(patch, "executionStatus")) {
      throw new TaskAcceptanceError(
        "TASK_STATE_READ_ONLY",
        "acceptanceAssessment and executionStatus are managed by their dedicated workflows."
      );
    }
    const normalized = validateWorkerSessionInput(patch, "update");
    if (normalized.coordinationEnabled === true) {
      if(!current.legacy_session_id) throw Object.assign(new Error("Coordination requires an active Session."),{code:"COORDINATION_SESSION_REQUIRED",statusCode:409});
      const route=this.store.getLogicalSessionByLegacySessionId(current.legacy_session_id);
      if(route?.logicalSessionId !== id || route.projectId !== current.project_id || !route.activeBinding || route.activeBinding.state!=="active" || route.transitionState || route.archived)
        throw Object.assign(new Error("Coordination route changed."),{code:"COORDINATION_SWITCH_BUSY",statusCode:409});
    }
    const updated = this.store.updateWorkerSession(id, normalized);
    return this.emit("WorkerSessionChanged", updated, "updated");
  }

  reviseWorkerSession(id, input = {}) {
    this.getWorkerSession(id);
    const result = this.store.reviseWorkerSession(id, input);
    this.emit("WorkerSessionChanged", result.workerSession, "revised");
    return result;
  }

  listWorkerSessionSnapshots(id) {
    this.getWorkerSession(id);
    return this.store.listWorkerSessionSnapshots(id);
  }

  rejectWorkerSessionAcceptance(id, input = {}) {
    const current = this.getWorkerSession(id);
    if (input.rejected !== true) {
      throw new TaskAcceptanceError(
        "USER_REJECTION_REQUIRED",
        "Rejecting an automated acceptance result requires explicit user confirmation."
      );
    }
    const currentAssessment = parseAcceptanceAssessment(current.acceptance_assessment_json);
    // A retry after the first rejection committed is the same successful
    // command. Keep its original audit timestamp and authoritative state.
    if (currentAssessment?.status === "rejected") return current;
    const suggestion = completionSuggestionForTask(current);
    if (!suggestion) {
      throw new TaskAcceptanceError(
        "ACCEPTANCE_NOT_PASSED",
        "This WorkerSession does not have a current passing automated acceptance result."
      );
    }
    const assessment = {
      ...suggestion,
      status: "rejected",
      rejectedAt: new Date().toISOString()
    };
    delete assessment.recommended;
    return this.emit(
      "WorkerSessionChanged",
      this.store.updateWorkerSession(id, {
        acceptanceAssessment: assessment,
        lifecycleState: current.lifecycle_state
      }),
      "acceptance-rejected-by-user"
    );
  }

  recordAcceptanceAssessment(id,input={},evidence) {
    const current=this.getWorkerSession(id);
    const sourceSessionId=String(input.sourceSessionId??"").trim();
    const session=this.store.getSession(sourceSessionId);
    if(!session) throw new SessionNotFoundError(sourceSessionId);
    if(session.workerSessionId!==id || session.projectId!==current.project_id)
      throw new TaskAcceptanceError("ACCEPTANCE_SOURCE_MISMATCH","The acceptance source Session is not bound to this WorkerSession.");
    const expected=evidence?.expectedExecution;
    if (session.logicalSessionId !== id && (!expected || session.superAgentRole !== "summary"
        || this.store.assertLogicalProjectSessionBinding(session.logicalSessionId).workerSessionId !== id)) {
      throw new TaskAcceptanceError("ACCEPTANCE_SOURCE_MISMATCH","An active summary delegation is required.");
    }
    if(expected){
      const logical=this.store.getLogicalSession(expected.logicalSessionId);
      const agent=new CollaborationCore(this.store,{initialize:false}).getAgentForSession(session.id);
      if(expected.sessionId!==session.id||logical?.legacySessionId!==session.id||logical.routingVersion!==expected.routingVersion||logical.activeBinding?.bindingId!==expected.bindingId||agent?.agentId!==expected.agentId)
        throw new TaskAcceptanceError('ACCEPTANCE_SOURCE_STALE','The authenticated Session route or Agent binding changed.');
    }
    if(evidence?.workerSession?.id!==id || current.revision!==evidence.workerSession.revision || current.hierarchy_revision!==evidence.workerSession.hierarchy_revision)
      throw new TaskAcceptanceError("ACCEPTANCE_SOURCE_STALE","WorkerSession changed while validating acceptance.");
    const assessment=bindIntegrationAssessment(this.store,evidence.snapshot,buildAcceptanceAssessment(current,input));
    return this.store.updateWorkerSession(id,{acceptanceAssessment:assessment,lifecycleState:current.lifecycle_state});
  }

  deleteWorkerSession(id) {
    const workerSession = this.getWorkerSession(id);
    if (workerSession.parent_logical_session_id || this.store.hasWorkerSessionChildren(id)) {
      throw Object.assign(new Error("WorkerSession delivery has parent/child dependencies."), {code:"TASK_HIERARCHY_DEPENDENCY",statusCode:409});
    }
    const deleted = this.store.deleteWorkerSession(id);
    this.emit("WorkerSessionChanged", { id }, "deleted");
    return deleted;
  }

  // ---- 任务会话的运行投影 ----

  // 只允许绑定尚无逻辑归属的运行投影。
  // 返回更新后的 Session（含 projectId / workerSessionId）。
  bindSession(sessionId, workerSessionId) {
    const workerSession = this.getWorkerSession(workerSessionId);
    const existingSession = this.store.getSession(sessionId);
    if (!existingSession) throw new SessionNotFoundError(sessionId);
    const session = this.store.bindSessionToWorkerSession(sessionId, workerSessionId, workerSession.project_id);
    this.emit("WorkerSessionChanged", this.store.getWorkerSession(workerSessionId), "session-bound");
    return session;
  }

  // 按创建时间列出主会话及明确委托的影子运行投影。
  listSessionsByWorkerSession(workerSessionId) {
    return this.store.listSessionsByWorkerSession(workerSessionId);
  }

  // ---- 依赖编排 + 环检测 ----

  addDependency(workerSessionId, targetWorkerSessionId, type = "depends_on") {
    this.getWorkerSession(workerSessionId);
    this.getWorkerSession(targetWorkerSessionId);
    if (workerSessionId === targetWorkerSessionId) {
      throw new DependencyCycleError(workerSessionId, targetWorkerSessionId);
    }
    if (this.wouldCreateCycle(workerSessionId, targetWorkerSessionId)) {
      throw new DependencyCycleError(workerSessionId, targetWorkerSessionId);
    }
    return this.emit(
      "WorkerSessionChanged",
      this.store.addWorkerSessionDependency(workerSessionId, targetWorkerSessionId, type),
      "dependency-added"
    );
  }

  removeDependency(workerSessionId, targetWorkerSessionId) {
    const removed = this.store.removeWorkerSessionDependency(workerSessionId, targetWorkerSessionId);
    this.emit("WorkerSessionChanged", { id: workerSessionId, targetWorkerSessionId }, "dependency-removed");
    return removed;
  }

  listDependencies(workerSessionId) {
    return this.store.listWorkerSessionDependencies(workerSessionId);
  }

  listDependents(targetWorkerSessionId) {
    return this.store.listWorkerSessionDependents(targetWorkerSessionId);
  }

  // 从 target 出发，沿「依赖」边 DFS，看能否到达 from；能则加 from→target 会成环。
  wouldCreateCycle(fromId, targetId) {
    const visited = new Set();
    const stack = [targetId];
    while (stack.length) {
      const current = stack.pop();
      if (current === fromId) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const dep of this.store.listWorkerSessionDependencies(current)) {
        stack.push(dep.target_worker_session_id);
      }
    }
    return false;
  }
}

export function projectCreationMatches(existing, input) {
  const expected = {
    name: input.name,
    description: input.description ?? "",
    status: input.status ?? "active",
    profile: input.profile ?? "general",
    tags: sortedStrings(input.tags ?? []),
    workspaceId: input.workspaceId ?? existing.workspaceId
  };
  const actual = {
    name: existing.name,
    description: existing.description ?? "",
    status: existing.status ?? "active",
    profile: existing.profile ?? "general",
    tags: sortedStrings(existing.tags ?? []),
    workspaceId: existing.workspaceId
  };
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function workerSessionCreationMatches(existing, input) {
  return existing.project_id === input.projectId && existing.title === input.title
    && existing.lifecycle_state === (input.lifecycleState ?? "todo")
    && existing.auto_title_enabled === Number(input.autoTitleEnabled !== false)
    && existing.role_id === (input.mainAgentId ?? null)
    && existing.parent_logical_session_id === (input.parentWorkerSessionId ?? null)
    && !existing.deletion_status;
}

function creationOriginMatches(existing, input = {}) {
  if (!existing || existing.originType !== (input.originType ?? "system")) return false;
  return ["creatorSessionId", "creationContextWorkerSessionId", "operationId"]
    .every(key => existing[key] === (input[key] ?? null));
}

function sortedStrings(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

export function createProjectTaskDatabaseDomain(store) { return {projectService:new ProjectTaskDatabaseService({store})}; }
export const projectTaskDomainHandlers=Object.freeze({
  projectTaskCreateProject(store, input, options = {}) {
    let notify = false;
    const service = new ProjectTaskDatabaseService({ store, onEntityChanged: () => { notify = true; } });
    const entity = store.runInTransaction(() => {
      const created = service.createProject(input, options);
      if (!options.gitBinding || !notify) return created;
      projectGitHandlers.registerProjectGitBinding(store, { ...options.gitBinding, projectId: created.id });
      return store.getProject(created.id);
    });
    return options.includeCreationStatus ? { entity, notify } : entity;
  },
  projectTaskListProjects(store,...args) { return new ProjectTaskDatabaseService({store}).listProjects(...args); },
  projectTaskGetProject(store,...args) { return new ProjectTaskDatabaseService({store}).getProject(...args); },
  projectTaskUpdateProject(store,...args) { return new ProjectTaskDatabaseService({store}).updateProject(...args); },
  projectTaskCreateWorkerSession(store, input, options = {}) {
    let notify = false;
    const service = new ProjectTaskDatabaseService({ store, onEntityChanged: () => { notify = true; } });
    const entity = service.createWorkerSession(input, options);
    return options.includeCreationStatus ? { entity, notify } : entity;
  },
  projectTaskListWorkerSessions(store,...args) { return new ProjectTaskDatabaseService({store}).listWorkerSessions(...args); },
  projectTaskListWorkerSessionsByProject(store,...args) { return new ProjectTaskDatabaseService({store}).listWorkerSessionsByProject(...args); },
  projectTaskGetWorkerSession(store,...args) { return new ProjectTaskDatabaseService({store}).getWorkerSession(...args); },
  projectTaskUpdateWorkerSession(store,...args) {
    try {
      const service = new ProjectTaskDatabaseService({store});
      const [id, patch, modeSessionId] = args;
      const hasSetting = typeof patch?.coordinationEnabled === "boolean";
      const before = hasSetting ? service.getWorkerSession(id) : null;
      if (hasSetting && modeSessionId && (before.legacy_session_id !== modeSessionId || before.archived || before.deletion_status)) {
        throw Object.assign(new Error("Coordination Session changed."), {code:"COORDINATION_SESSION_REQUIRED",statusCode:409});
      }
      if (hasSetting && Object.keys(patch).length === 1 && before.coordination_enabled === Number(patch.coordinationEnabled)) {
        return { value: before, unchanged: true };
      }
      const value = service.updateWorkerSession(...args);
      return { value, coordinationChanged: hasSetting && before.coordination_enabled !== value.coordination_enabled };
    }
    catch(error) { if(error.code!=="TASK_COMPLETION_INTENT_REQUIRED") throw error;
      return {refusal:{code:error.code,message:error.message,statusCode:error.statusCode??403}}; }
  },
  projectTaskReviseWorkerSession(store,...args) { return new ProjectTaskDatabaseService({store}).reviseWorkerSession(...args); },
  projectTaskListWorkerSessionSnapshots(store,...args) { return new ProjectTaskDatabaseService({store}).listWorkerSessionSnapshots(...args); },
  projectTaskRejectWorkerSessionAcceptance(store,...args) { return new ProjectTaskDatabaseService({store}).rejectWorkerSessionAcceptance(...args); },
  projectTaskRecordAcceptanceAssessment(store,...args) { return new ProjectTaskDatabaseService({store}).recordAcceptanceAssessment(...args); },
  projectTaskDeleteWorkerSession(store,...args) { return new ProjectTaskDatabaseService({store}).deleteWorkerSession(...args); },
  projectTaskBindSession(store,...args) { return new ProjectTaskDatabaseService({store}).bindSession(...args); },
  projectTaskListSessionsByWorkerSession(store,...args) { return new ProjectTaskDatabaseService({store}).listSessionsByWorkerSession(...args); },
  projectTaskAddDependency(store,...args) { return new ProjectTaskDatabaseService({store}).addDependency(...args); },
  projectTaskRemoveDependency(store,...args) { return new ProjectTaskDatabaseService({store}).removeDependency(...args); },
  projectTaskListDependencies(store,...args) { return new ProjectTaskDatabaseService({store}).listDependencies(...args); },
  projectTaskListDependents(store,...args) { return new ProjectTaskDatabaseService({store}).listDependents(...args); },
  projectTaskWouldCreateCycle(store,...args) { return new ProjectTaskDatabaseService({store}).wouldCreateCycle(...args); },
});
