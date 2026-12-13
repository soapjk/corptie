import { projectGitHandlers } from "./projectGitDomain.mjs";
import {CollaborationCore} from "../collaboration/collaborationCore.mjs";
// 实体层应用服务：Project / Task / 依赖 DAG（15 Phase 1，净新增）
//
// 职责：封装业务规则（字段校验、Project 存在性、依赖环检测），
// 数据访问全部委托给 store（corptieStore.mjs 的 CRUD 方法）。

import {
  validateProjectInput,
  validateTaskInput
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
    if(isMainThread) throw new Error("Project/Task database reducers require the database Worker.");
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

  updateProject(id, patch = {}) {
    this.getProject(id);
    const normalized = validateProjectInput(patch, "update");
    const updated = this.store.runInTransaction(() => this.store.updateProject(id, normalized));
    return this.emit("ProjectChanged", updated, "updated");
  }

  deleteProject(id) {
    this.getProject(id);
    const deleted = this.store.deleteProject(id);
    this.emit("ProjectChanged", { id }, "deleted");
    return deleted;
  }

  // ---- Task ----

  createTask(input = {}, options = {}) {
    const normalized = validateTaskInput(input, "create");
    if (normalized.id) {
      const existing = this.store.getTask(normalized.id);
      if (existing) {
        if (!taskCreationMatches(existing, normalized) || (existing.processing_job_id ?? null) !== (options.processingJobId ?? null)) {
          throw new EntityCreationConflictError("Task", normalized.id);
        }
        return existing;
      }
    }
    const task = this.store.createTask(normalized, options.creationOrigin ?? {}, {
      processingSource: options.processingSource, processingJobId: options.processingJobId,
      creationPending: options.creationPending === true
    });
    return options.creationPending ? task : this.emit("TaskChanged", task, "created");
  }

  listTasks() {
    return this.store.listTasks();
  }

  listTasksByProject(projectId) {
    return this.store.listTasksByProject(projectId);
  }

  getTask(id) {
    const task = this.store.getTask(id);
    if (!task) throw new TaskNotFoundError(id);
    return task;
  }

  updateTask(id, patch = {}) {
    const current = this.getTask(id);
    if (Object.prototype.hasOwnProperty.call(patch, "acceptanceAssessment")
      || Object.prototype.hasOwnProperty.call(patch, "executionStatus")) {
      throw new TaskAcceptanceError(
        "TASK_STATE_READ_ONLY",
        "acceptanceAssessment and executionStatus are managed by their dedicated workflows."
      );
    }
    const normalized = validateTaskInput(patch, "update");
    if (normalized.coordinationEnabled === true) {
      if(!current.current_session_id) throw Object.assign(new Error("Coordination requires an active Session."),{code:"COORDINATION_SESSION_REQUIRED",statusCode:409});
      const route=this.store.getLogicalSessionByLegacySessionId(current.current_session_id);
      if(!route?.activeBinding || route.activeBinding.state!=="active" || route.transitionState || route.archived)
        throw Object.assign(new Error("Coordination route changed."),{code:"COORDINATION_SWITCH_BUSY",statusCode:409});
    }
    const nextPatch = { ...normalized };
    const updated = this.store.updateTask(id, nextPatch);
    return this.emit("TaskChanged", updated, "updated");
  }

  reviseTask(id, input = {}) {
    this.getTask(id);
    const result = this.store.reviseTask(id, input);
    this.emit("TaskChanged", result.task, "revised");
    return result;
  }

  listTaskSnapshots(id) {
    this.getTask(id);
    return this.store.listTaskSnapshots(id);
  }

  rejectTaskAcceptance(id, input = {}) {
    const current = this.getTask(id);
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
        "This Task does not have a current passing automated acceptance result."
      );
    }
    const assessment = {
      ...suggestion,
      status: "rejected",
      rejectedAt: new Date().toISOString()
    };
    delete assessment.recommended;
    return this.emit(
      "TaskChanged",
      this.store.updateTask(id, {
        acceptanceAssessment: assessment,
        lifecycleState: current.lifecycle_state
      }),
      "acceptance-rejected-by-user"
    );
  }

  recordAcceptanceAssessment(id,input={},evidence) {
    const current=this.getTask(id);
    const sourceSessionId=String(input.sourceSessionId??"").trim();
    const session=this.store.getSession(sourceSessionId);
    if(!session) throw new SessionNotFoundError(sourceSessionId);
    if(session.taskId!==id) throw new TaskAcceptanceError("ACCEPTANCE_SOURCE_MISMATCH","The acceptance source Session is not bound to this Task.");
    const expected=evidence?.expectedExecution;
    if(expected){
      const logical=this.store.getLogicalSession(expected.logicalSessionId);
      const agent=new CollaborationCore(this.store,{initialize:false}).getAgentForSession(session.id);
      if(expected.sessionId!==session.id||logical?.legacySessionId!==session.id||logical.routingVersion!==expected.routingVersion||logical.activeBinding?.bindingId!==expected.bindingId||agent?.agentId!==expected.agentId)
        throw new TaskAcceptanceError('ACCEPTANCE_SOURCE_STALE','The authenticated Session route or Agent binding changed.');
    }
    if(!evidence?.task || current.revision!==evidence.task.revision || current.hierarchy_revision!==evidence.task.hierarchy_revision)
      throw new TaskAcceptanceError("ACCEPTANCE_SOURCE_STALE","Task changed while validating acceptance.");
    const assessment=bindIntegrationAssessment(this.store,evidence.snapshot,buildAcceptanceAssessment(current,input));
    return this.store.updateTask(id,{acceptanceAssessment:assessment,lifecycleState:current.lifecycle_state});
  }

  deleteTask(id) {
    const task = this.getTask(id);
    if (task.parent_task_id || this.store.hasTaskChildren?.(id)) {
      throw Object.assign(new Error("Task delivery has parent/child dependencies."), {code:"TASK_HIERARCHY_DEPENDENCY",statusCode:409});
    }
    const deleted = this.store.deleteTask(id);
    this.emit("TaskChanged", { id }, "deleted");
    return deleted;
  }

  // ---- Session 归属（打通 Project → Task → Session 最后一环）----

  // 把一个已存在的 Session 归属到某个 Task，自动带上其 Project。
  // 返回更新后的 Session（含 projectId / taskId）。
  bindSession(sessionId, taskId) {
    const task = this.getTask(taskId);
    const existingSession = this.store.getSession(sessionId);
    if (!existingSession) throw new SessionNotFoundError(sessionId);
    const session = this.store.bindSessionToTask(sessionId, taskId, task.project_id);
    this.emit("TaskChanged", this.store.getTask(taskId), "session-bound");
    return session;
  }

  // 列出某 Task 名下所有 Session（按创建时间升序）。
  listSessionsByTask(taskId) {
    return this.store.listSessionsByTask(taskId);
  }

  // ---- 依赖编排 + 环检测 ----

  addDependency(taskId, targetTaskId, type = "depends_on") {
    this.getTask(taskId);
    this.getTask(targetTaskId);
    if (taskId === targetTaskId) {
      throw new DependencyCycleError(taskId, targetTaskId);
    }
    if (this.wouldCreateCycle(taskId, targetTaskId)) {
      throw new DependencyCycleError(taskId, targetTaskId);
    }
    return this.emit(
      "TaskChanged",
      this.store.addTaskDependency(taskId, targetTaskId, type),
      "dependency-added"
    );
  }

  removeDependency(taskId, targetTaskId) {
    const removed = this.store.removeTaskDependency(taskId, targetTaskId);
    this.emit("TaskChanged", { id: taskId, targetTaskId }, "dependency-removed");
    return removed;
  }

  listDependencies(taskId) {
    return this.store.listTaskDependencies(taskId);
  }

  listDependents(targetTaskId) {
    return this.store.listTaskDependents(targetTaskId);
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
      for (const dep of this.store.listTaskDependencies(current)) {
        stack.push(dep.target_task_id);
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
    workspaceId: input.workspaceId ?? existing.workspaceId,
    contributorAgentIds: sortedStrings(input.contributorAgentIds ?? []),
    primaryAgentId: input.primaryAgentId ?? input.contributorAgentIds?.[0] ?? null
  };
  const actual = {
    name: existing.name,
    description: existing.description ?? "",
    status: existing.status ?? "active",
    profile: existing.profile ?? "general",
    tags: sortedStrings(existing.tags ?? []),
    workspaceId: existing.workspaceId,
    contributorAgentIds: sortedStrings(existing.contributorAgentIds ?? []),
    primaryAgentId: existing.primaryAgentId ?? null
  };
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function taskCreationMatches(existing, input) {
  const expected = {
    projectId: input.projectId,
    title: input.title,

    priority: input.priority ?? "medium",

    lifecycleState: input.lifecycleState ?? "todo",
    mainAgentId: input.mainAgentId ?? null,
    parentTaskId: input.parentTaskId ?? null
  };
  const actual = {
    projectId: existing.project_id,
    title: existing.title,

    priority: existing.priority ?? "medium",

    lifecycleState: existing.lifecycle_state ?? "todo",
    mainAgentId: existing.main_agent_id ?? null,
    parentTaskId: existing.parent_task_id ?? null
  };
  return JSON.stringify(actual) === JSON.stringify(expected);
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
  projectTaskDeleteProject(store,...args) { return new ProjectTaskDatabaseService({store}).deleteProject(...args); },
  projectTaskCreateTask(store, input, options = {}) {
    let notify = false;
    const service = new ProjectTaskDatabaseService({ store, onEntityChanged: () => { notify = true; } });
    const entity = service.createTask(input, options);
    return options.includeCreationStatus ? { entity, notify } : entity;
  },
  projectTaskListTasks(store,...args) { return new ProjectTaskDatabaseService({store}).listTasks(...args); },
  projectTaskListTasksByProject(store,...args) { return new ProjectTaskDatabaseService({store}).listTasksByProject(...args); },
  projectTaskGetTask(store,...args) { return new ProjectTaskDatabaseService({store}).getTask(...args); },
  projectTaskUpdateTask(store,...args) {
    try {
      const service = new ProjectTaskDatabaseService({store});
      const [id, patch, modeSessionId] = args;
      const hasSetting = typeof patch?.coordinationEnabled === "boolean";
      const before = hasSetting ? service.getTask(id) : null;
      if (hasSetting && modeSessionId && (before.current_session_id !== modeSessionId || before.archived || before.deletion_status)) {
        throw Object.assign(new Error("Coordination Session changed."), {code:"COORDINATION_SESSION_REQUIRED",statusCode:409});
      }
      if (hasSetting && Object.keys(patch).length === 1 && before.coordination_enabled === Number(patch.coordinationEnabled)) {
        return { value: before, unchanged: true };
      }
      const value = service.updateTask(...args);
      return { value, coordinationChanged: hasSetting && before.coordination_enabled !== value.coordination_enabled };
    }
    catch(error) { if(error.code!=="TASK_COMPLETION_INTENT_REQUIRED") throw error;
      return {refusal:{code:error.code,message:error.message,statusCode:error.statusCode??403}}; }
  },
  projectTaskReviseTask(store,...args) { return new ProjectTaskDatabaseService({store}).reviseTask(...args); },
  projectTaskListTaskSnapshots(store,...args) { return new ProjectTaskDatabaseService({store}).listTaskSnapshots(...args); },
  projectTaskRejectTaskAcceptance(store,...args) { return new ProjectTaskDatabaseService({store}).rejectTaskAcceptance(...args); },
  projectTaskRecordAcceptanceAssessment(store,...args) { return new ProjectTaskDatabaseService({store}).recordAcceptanceAssessment(...args); },
  projectTaskDeleteTask(store,...args) { return new ProjectTaskDatabaseService({store}).deleteTask(...args); },
  projectTaskBindSession(store,...args) { return new ProjectTaskDatabaseService({store}).bindSession(...args); },
  projectTaskListSessionsByTask(store,...args) { return new ProjectTaskDatabaseService({store}).listSessionsByTask(...args); },
  projectTaskAddDependency(store,...args) { return new ProjectTaskDatabaseService({store}).addDependency(...args); },
  projectTaskRemoveDependency(store,...args) { return new ProjectTaskDatabaseService({store}).removeDependency(...args); },
  projectTaskListDependencies(store,...args) { return new ProjectTaskDatabaseService({store}).listDependencies(...args); },
  projectTaskListDependents(store,...args) { return new ProjectTaskDatabaseService({store}).listDependents(...args); },
  projectTaskWouldCreateCycle(store,...args) { return new ProjectTaskDatabaseService({store}).wouldCreateCycle(...args); },
});
