import { canManageSessionAutomation, validateSessionAutomation } from "../domain/projectSessionAutomation.mjs";
import { validDeletionSelection } from "../domain/taskDeletionUser.mjs";
import { projectDirectoryRoots, resolveProjectDirectory } from "./clientProjectDirectories.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { createHash } from "node:crypto";
import { deviceError, pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";
import { clientCommandPrincipalKey } from "./clientCommandPrincipal.mjs";

/**
 * Device-side Project / Task management (the macOS outline context menus).
 * Every write is a receipt-backed idempotent command that calls the same host
 * services the desktop routes use; nothing here mutates the store directly.
 */
export const TASK_COMMANDS = Object.freeze(["update", "archive", "restart", "delete"]);
export const PROJECT_COMMANDS = Object.freeze(["update", "delete", "repair-local-state"]);
const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
export function isClientRequestId(value) {
  return typeof value === "string" && REQUEST_ID.test(value);
}
const TEXT_LIMIT = 16_000;

function entityId(value, code) {
  if (typeof value !== "string" || !value.trim() || value.length > 512) throw deviceError(code, 400);
  return value;
}
async function requireWorkerSession(api, workerSessionId) {
  const task = await api.store.getWorkerSession(entityId(workerSessionId, "INVALID_TASK_ID"));
  if (!task) throw deviceError("TASK_NOT_FOUND", 404);
  return task;
}
async function requireProject(api, projectId) {
  const project = await api.store.getProject(entityId(projectId, "INVALID_PROJECT_ID"));
  if (!project) throw deviceError("PROJECT_NOT_FOUND", 404);
  return project;
}
function requireSupport(api) {
  if (!api.entityCommands) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  return api.entityCommands;
}
function action(available, reason = null) {
  return { available: available === true, reason: available === true ? null : reason };
}
async function contributors(api, project) {
  return (await Promise.all((project?.contributorAgentIds ?? []).map(id => api.store.getAgent(id)))).filter(Boolean)
    .map(agent => ({ id: agent.agentId, name: agent.name }));
}
function text(value, code, { limit = TEXT_LIMIT, required = false } = {}) {
  if (typeof value !== "string" || value.length > limit || (required && !value.trim())) throw deviceError(code, 400);
  return value;
}
function name(value, field, entity, code) {
  text(value, code, { limit: 512, required: true });
  try { validateEntityName(value, field, entity); } catch { throw deviceError(code, 400); }
  return value;
}
function knownFields(input, allowed, code) {
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !allowed.includes(key))
      || !isClientRequestId(input.requestId)) throw deviceError(code, 400);
}
/** Host service errors with a stable 4xx code are definite rejections; everything else is an unknown outcome. */
const REJECTION_ERROR_NAMES = new Set(["EntityValidationError", "ProjectNotFoundError", "TaskNotFoundError", "TaskAcceptanceError"]);
function rejection(error) {
  const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code) ? error.code : null;
  if (!code) return null;
  const status = Number(error?.status ?? error?.statusCode);
  if (status >= 400 && status < 500) return { code, status };
  // Domain validation errors are thrown before any write and carry no HTTP status.
  return REJECTION_ERROR_NAMES.has(error?.name) ? { code, status: 400 } : null;
}

function projectWorkerSession(task) {
  return { id: task.id, logicalSessionId: task.id, workerSessionId: task.id, projectId: task.project_id, title: task.title,
    lifecycleState: task.lifecycle_state, archived: Boolean(task.archived),
    autoTitleEnabled: task.auto_title_enabled !== 0,
    coordinationEnabled: task.coordination_enabled === 1,
    mainAgentId: task.role_id ?? null,
    deletionStatus: ["deleting", "delete_failed"].includes(task.deletion_status) ? task.deletion_status : null };
}

/** Same gates as the desktop menu: deleting hides everything, restart follows the Session action projection. */
export async function workerSessionActions(api, task) {
  const deleting = Boolean(task.deletion_status);
  const archived = Boolean(task.archived);
  let retired = false;
  let restart = action(false, deleting ? "TASK_DELETING" : "SESSION_NOT_AVAILABLE");
  if (!deleting && task.legacy_session_id) {
    const session = await api.store.getSession(task.legacy_session_id);
    retired = Boolean(session?.rawStatus?.workspaceRetired);
    if (session && session.archived !== true) {
      const projected = (await api.actions?.(session))?.restart;
      restart = action(projected?.available === true, projected?.reason ?? "RESTART_UNAVAILABLE");
    }
  }
  return {
    rename: action(!deleting, "TASK_DELETING"),
    edit: action(!deleting, "TASK_DELETING"),
    restart,
    archive: action(!deleting && !archived, deleting ? "TASK_DELETING" : "TASK_ARCHIVED"),
    unarchive: action(!deleting && archived && !retired, deleting ? "TASK_DELETING" : retired ? "WORKSPACE_RETIRED" : "TASK_NOT_ARCHIVED"),
    delete: action(!deleting || task.deletion_status === "delete_failed", "TASK_DELETING")
  };
}

export async function clientWorkerSessionManagement(api, identity, workerSessionId) {
  requireSupport(api);
  const task = await requireWorkerSession(api, workerSessionId);
  const project = await api.store.getProject(task.project_id);
  return { schemaVersion: 1, workerSession: projectWorkerSession(task), agents: await contributors(api, project),
    actions: await workerSessionActions(api, task) };
}

// A cleanup receipt can contain host paths and Git output. Expose only the reason for retaining the Session.
function conflictCleanupReason(code) {
  switch (code) {
    case "CONFLICT_CLEANUP_WORKTREE_CHANGED": return "无法确认原冲突工作区可安全移除，请检查分支和未提交修改。";
    case "CONFLICT_CLEANUP_BUSY":
    case "SESSION_BUSY": return "自动回收时会话仍有待处理的操作。";
    case "CONFLICT_CLEANUP_WAITING_INPUT": return "冲突处理会话还有待答问题。";
    case "CONFLICT_CLEANUP_UNAVAILABLE": return "主机未接入自动回收服务。";
    case "CONFLICT_CLEANUP_RECEIPT_MISSING": return "主机未收到删除作业的完成回执。";
    case "TASK_BACKGROUND_WORK_RUNNING": return "后台进程仍在使用工作区。";
    case "TASK_BACKGROUND_IDENTITY_UNPROVEN": return "主机无法核实占用工作区的后台进程。";
    default: return "自动回收未完成，请在主机的合并记录中查看详情。";
  }
}

/** Show process details when reviewing what will happen to the selected checkout. */
export async function clientWorkerSessionDeletionPlan(api, identity, workerSessionId) {
  const commands = requireSupport(api);
  const task = await requireWorkerSession(api, workerSessionId);
  let plan;
  try { plan = await commands.inspectWorkerSessionDeletion(task.id, pairedDeviceActor(identity)); }
  catch (error) {
    const rejected = rejection(error);
    throw deviceError(rejected?.code ?? "TASK_DELETION_INSPECTION_FAILED", rejected?.status ?? 503);
  }
  const risk = row => ({ code: String(row.code), message: typeof row.message === "string" ? row.message.slice(0, 512) : "",
    ...(Array.isArray(row.files) ? { files: row.files.filter(file => typeof file === "string").slice(0, 8).map(file => file.slice(0, 256)) } : {}),
    ...(Array.isArray(row.processes) ? { processes: row.processes.map(process => Object.fromEntries(
      ["pid", "workingDirectory", "parentPid", "state", "elapsed", "processName", "orphaned", "executablePath", "applicationPath", "applicationName", "detailError", "canStop", "purpose"]
        .filter(key => process[key] !== undefined).map(key => [key, process[key]]))) } : {}),
    ...(Number.isFinite(row.commitCount) ? { commitCount: row.commitCount } : {}),
    ...(row.jobId ? { jobId: row.jobId, status: row.status, phase: row.phase, canResolve: row.canResolve === true, action: row.action } : {}) });
  return { schemaVersion: 1, workerSessionId: task.id, parentWorkerSessionId: plan?.parentWorkerSessionId ?? null,
    status: ["blocked", "risky", "safe"].includes(plan?.status) ? plan.status : "blocked",
    associatedSessionCount: Number(plan?.associatedSessionCount) || 0,
    recoveryAvailable: plan?.recoveryAvailable === true,
    ...(plan?.conflictCleanup?.state === "blocked" && {
      conflictCleanup: { state: "blocked", reason: conflictCleanupReason(plan.conflictCleanup.code) }
    }),
    selection: plan.selection, sharedWorktree: plan.sharedWorktree, preservedArtifactCount: plan.preservedArtifactCount, childWorkerSessionIds: plan?.childWorkerSessionIds ?? [],
    artifacts: (plan?.artifacts ?? []).map(row => ({ id: String(row.artifactId), title: typeof row.title === "string" ? row.title : "" })),
    worktree: plan?.worktree ? { branchName: typeof plan.worktree.branchName === "string" ? plan.worktree.branchName : null,
      dirty: plan.worktree.dirty === true, mergedIntoMain: plan.worktree.mergedIntoMain === true,
      aheadOfMain: Number(plan.worktree.aheadOfMain) || 0 } : null,
    risks: (plan?.risks ?? []).map(risk), blockers: (plan?.blockers ?? []).map(risk) };
}

export async function clientProjectManagement(api, identity, projectId) {
  const commands = requireSupport(api);
  const project = await requireProject(api, projectId);
  const canManage = !identity.sshWorkspace || identity.workspaceOwner === true;
  const deleting = canManage && (await api.store.listWorkerSessionsByProject(project.id)).some(task => task.deletion_status === "deleting");
  return { schemaVersion: 1, project: { id: project.id, name: project.name, description: project.description ?? "", tags: project.tags ?? [], status: project.status,
      sessionAutomation: project.sessionAutomation,
      ...(project.maintenanceBranch && { maintenanceBranch: project.maintenanceBranch, maintenanceBranchIsMain: project.maintenanceBranchIsMain }) },
    actions: { edit: action(true), manageAutomation: action(canManageSessionAutomation(identity), "HOST_OPERATION_UNAVAILABLE"),
      delete: action(canManage && !deleting, canManage ? "PROJECT_TASK_DELETING" : "HOST_OPERATION_UNAVAILABLE"),
      ...(canManage && typeof commands.repairProjectLocalState === "function" ? { repairLocalState: action(true) } : {}) } };
}

export async function clientProjectLocalState(api, identity, projectId) {
  const commands = requireSupport(api);
  const project = await requireProject(api, projectId);
  if (typeof commands.inspectProjectLocalState !== "function") throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  const result = await commands.inspectProjectLocalState(project.id);
  return { schemaVersion: 1, state: result.state, scope: result.scope, gitStatus: result.gitStatus ?? null, code: result.code ?? null };
}

export async function clientProjectCreationOptions(api, identity) {
  const commands = requireSupport(api);
  if (!commands.createProject) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  return { schemaVersion: 1, directoryBrowsing: true, directoryRoots: await projectDirectoryRoots(api.store, identity),
    agents: (await api.store.listAgents()).map(agent => ({ id: agent.agentId, name: agent.name })) };
}

// Older clients read the bare entity or receipt. Select the representation on
// the original request so a write never needs to be repeated for compatibility.
export function wantsCreationResult(request) {
  return request.headers?.accept === "application/json; profile=corptie-creation";
}

export function projectCreationResult(project, receipt) {
  const result = receipt?.entityResult;
  return {
    project: project ?? (result?.projectId ? { id: result.projectId, name: result.name } : null),
    receipt: receipt ?? null
  };
}

export async function createClientProject(api, identity, input, revalidateIdentity) {
  const commands = requireSupport(api);
  if (!commands.createProject) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  const code = "INVALID_PROJECT_COMMAND";
  knownFields(input, ["requestId", "name", "description", "contributorAgentIds", "directoryPath","maintenance"], code);
  if (input.maintenance!=null && (!input.directoryPath || typeof input.maintenance!=="object" || Array.isArray(input.maintenance))) throw deviceError(code,400);
  const fields = { ...(input.maintenance!=null && {maintenance:Object.fromEntries(Object.entries(input.maintenance).sort(([a],[b])=>a.localeCompare(b)))}),
    ...(input.name!=null && (typeof input.name!=="string" || input.name.trim()) && {name:name(input.name,"name","Project",code).trim()}),
    description: text(input.description ?? "", code) };
  if (!Array.isArray(input.contributorAgentIds) || !input.contributorAgentIds.length
      || input.contributorAgentIds.length > 100) throw deviceError(code, 400);
  fields.contributorAgentIds = [...new Set(input.contributorAgentIds.map(id => entityId(id, code)))].sort();
  if (input.directoryPath !== undefined) fields.directoryPath = (await resolveProjectDirectory(input.directoryPath, api.store, identity)).path;
  for (const id of fields.contributorAgentIds) if (!(await api.store.getAgent(id))) throw deviceError("AGENT_NOT_FOUND", 404);
  return execute(api, identity, revalidateIdentity, { kind: "project_create", entityId: "projects",
    requestId: input.requestId, fields, uncertainCode: "PROJECT_CREATE_OUTCOME_UNCERTAIN",
    run: async fingerprint => {
      const project = await commands.createProject({ ...fields, id: `project:device:${fingerprint}` }, { identity,
        authorize: async () => {
          if (revalidateIdentity && clientCommandPrincipalKey(await revalidateIdentity())!==clientCommandPrincipalKey(identity))
            throw deviceError("INVALID_CREDENTIAL",401);
        } });
      return { projectId: project.id, name: project.name, ...(project.maintenanceBranch && {
        maintenanceBranch: project.maintenanceBranch, maintenanceBranchIsMain: project.maintenanceBranchIsMain
      }) };
    } });
}

export async function clientWorkerSessionCommand(api, identity, workerSessionId, command, input, revalidateIdentity) {
  if (!TASK_COMMANDS.includes(command)) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
  const commands = requireSupport(api);
  const task = await requireWorkerSession(api, workerSessionId);
  const fields = await validateWorkerSessionCommand(api, task, command, input);
  return execute(api, identity, revalidateIdentity, { kind: `worker_session_${command}`,
    entityId: task.id, requestId: input.requestId, fields, uncertainCode: `TASK_${command.toUpperCase()}_OUTCOME_UNCERTAIN`,
    run: async fingerprint => {
      const current = await requireWorkerSession(api, task.id);
      if (command !== "delete" && current.deletion_status) throw Object.assign(new Error("TASK_DELETING"), { code: "TASK_DELETING", status: 409 });
      switch (command) {
        case "update": {
          const updated = await commands.updateWorkerSession(current.id, fields, current);
          return { workerSessionId: current.id, title: fields.title ?? updated?.title ?? current.title };
        }
        case "archive": {
          const updated = await commands.setWorkerSessionArchived(current.id, fields.archived);
          return { workerSessionId: current.id, archived: Boolean(updated?.archived ?? fields.archived) };
        }
        case "restart": {
          const session = current.legacy_session_id ? await api.store.getSession(current.legacy_session_id) : null;
          if (!session || session.archived === true) throw Object.assign(new Error("SESSION_NOT_AVAILABLE"), { code: "SESSION_NOT_AVAILABLE", status: 409 });
          const result = await commands.restartWorkerSession(current.id, { source: "client-device", idempotencyKey: `task-restart:device:${fingerprint}` });
          return { workerSessionId: current.id, status: typeof result?.status === "string" ? result.status : "restarted" };
        }
        case "delete": {
          const result = await commands.deleteWorkerSession(current.id, { ...fields, idempotencyKey: fields.idempotencyKey ?? `task-delete:${current.id}:device:${fingerprint}` },
            pairedDeviceActor(identity));
          return { workerSessionId: current.id, operationId: result?.operation?.operationId ?? null, state: result?.operation?.state ?? null };
        }
        default: throw new Error("unreachable");
      }
    } });
}

export async function clientProjectCommand(api, identity, projectId, command, input, revalidateIdentity) {
  if (!PROJECT_COMMANDS.includes(command)) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
  const commands = requireSupport(api);
  const project = await requireProject(api, projectId);
  const fields = validateProjectCommand(command, input, project);
  if (fields.sessionAutomation && !canManageSessionAutomation(identity)) throw deviceError("HOST_OPERATION_UNAVAILABLE", 403);
  return execute(api, identity, revalidateIdentity, { kind: `project_${command}`,
    entityId: project.id, requestId: input.requestId, fields, uncertainCode: `PROJECT_${command.toUpperCase().replaceAll("-", "_")}_OUTCOME_UNCERTAIN`,
    run: async () => {
      const current = await requireProject(api, project.id);
      if (command === "repair-local-state") {
        if (typeof commands.repairProjectLocalState !== "function") throw deviceError("CAPABILITY_UNSUPPORTED", 409);
        const localState = await commands.repairProjectLocalState(current.id);
        return { projectId: current.id, state: localState.state };
      }
      if (command === "update") {
        const { sessionAutomation, ...patch } = fields;
        if (sessionAutomation && !canManageSessionAutomation(revalidateIdentity ? await revalidateIdentity() : identity)) {
          throw deviceError("HOST_OPERATION_UNAVAILABLE", 403);
        }
        if (patch.name === current.name) delete patch.name;
        const updated = await commands.updateProject(current.id, patch, sessionAutomation);
        return { projectId: current.id, name: updated?.name ?? fields.name ?? current.name };
      }
      if ((await api.store.listWorkerSessionsByProject(current.id)).some(task => task.deletion_status === "deleting")) {
        throw Object.assign(new Error("PROJECT_TASK_DELETING"), { code: "PROJECT_TASK_DELETING", status: 409 });
      }
      await commands.deleteProject(current.id);
      return { projectId: current.id };
    } });
}

async function validateWorkerSessionCommand(api, task, command, input) {
  const code = "INVALID_TASK_COMMAND";
  switch (command) {
    case "update": {
      knownFields(input, ["requestId", "title", "titleSessionId", "mainAgentId", "autoTitleEnabled", "coordinationEnabled"], code);
      const fields = {};
      if ("title" in input) fields.title = name(input.title, "title", "Task", code);
      if ("titleSessionId" in input) fields.titleSessionId = entityId(input.titleSessionId, code);
      if ("autoTitleEnabled" in input) {
        if (typeof input.autoTitleEnabled !== "boolean") throw deviceError(code, 400);
        fields.autoTitleEnabled = input.autoTitleEnabled;
      }
      if ("coordinationEnabled" in input) {
        if (typeof input.coordinationEnabled !== "boolean") throw deviceError(code, 400);
        fields.coordinationEnabled = input.coordinationEnabled;
      }
      if ("mainAgentId" in input) {
        entityId(input.mainAgentId, code);
        const project = await api.store.getProject(task.project_id);
        if (!(project?.contributorAgentIds ?? []).includes(input.mainAgentId)) throw deviceError("AGENT_OUTSIDE_PROJECT", 403);
        if (!(await api.store.getAgent(input.mainAgentId))) throw deviceError("AGENT_NOT_FOUND", 404);
        fields.mainAgentId = input.mainAgentId;
      }
      if (Object.keys(fields).length === 0) throw deviceError(code, 400);
      return fields;
    }
    case "archive":
      knownFields(input, ["requestId", "archived"], code);
      if (typeof input.archived !== "boolean") throw deviceError(code, 400);
      return { archived: input.archived };
    case "restart":
      knownFields(input, ["requestId"], code);
      return {};
    case "delete": {
      knownFields(input, ["requestId", "mode", "deleteWorktree", "artifactDisposition", "acknowledgeDataLoss", "stopRunning", "cancelStartup", "selection", "cancelIntegration", "idempotencyKey"], code);
      if (!validDeletionSelection(input.selection) || input.selection.workerSessionId !== task.id || input.selection.projectId !== task.project_id) throw deviceError(code,400);
      const fields = { selection: input.selection, mode: input.mode ?? "safe", deleteWorktree: input.deleteWorktree ?? true,
        artifactDisposition: input.artifactDisposition ?? "retain" };
      if (!["safe", "force"].includes(fields.mode) || typeof fields.deleteWorktree !== "boolean"
          || !["delete", "project", "retain"].includes(fields.artifactDisposition)) throw deviceError(code, 400);
      for (const key of ["stopRunning", "cancelStartup", "cancelIntegration"]) {
        if (key in input) {
          if (typeof input[key] !== "boolean") throw deviceError(code, 400);
          fields[key] = input[key];
        }
      }
      if ("acknowledgeDataLoss" in input) {
        if (typeof input.acknowledgeDataLoss !== "boolean") throw deviceError(code, 400);
        fields.acknowledgeDataLoss = input.acknowledgeDataLoss;
      }
      if ("idempotencyKey" in input) fields.idempotencyKey = text(input.idempotencyKey, code, {limit:200,required:true});
      return fields;
    }
    default: throw deviceError("ROUTE_NOT_AVAILABLE", 404);
  }
}

function validateProjectCommand(command, input, project) {
  const code = "INVALID_PROJECT_COMMAND";
  if (command === "delete" || command === "repair-local-state") {
    knownFields(input, ["requestId"], code);
    return {};
  }
  knownFields(input, ["requestId", "name", "description", "tags", "sessionAutomation"], code);
  const fields = {};
  if ("sessionAutomation" in input) fields.sessionAutomation = validateSessionAutomation(input.sessionAutomation);
  if ("name" in input) fields.name = input.name === project.name ? project.name : name(input.name, "name", "Project", code);
  if ("description" in input) fields.description = text(input.description, code);
  if ("tags" in input) {
    if (!Array.isArray(input.tags) || input.tags.length > 100
        || input.tags.some(tag => typeof tag !== "string" || !tag.trim() || tag.length > 128)) throw deviceError(code, 400);
    fields.tags = [...new Set(input.tags.map(tag => tag.trim()))];
  }
  if (Object.keys(fields).length === 0) throw deviceError(code, 400);
  return fields;
}

/** Authenticate → replay → durable journal → preflight → run → receipt. */
export async function executeClientCommand(api, identity, revalidateIdentity, { kind, entityId: id, requestId, fields, uncertainCode, failureCode = null, run,
  sessionId = "", strictSessionScope = false, payloadHash = null, requestHash = null, preflight = null, executionErrorsAreUnknown = false }) {
  const principalKey = clientCommandPrincipalKey(identity);
  // Receipt replay also requires a current credential. Revocation must not
  // reveal a previously completed result through a stale authenticated object.
  if (revalidateIdentity) {
    const current = await revalidateIdentity();
    if (clientCommandPrincipalKey(current) !== principalKey) throw deviceError("INVALID_CREDENTIAL", 401);
    identity = current;
  }
  const fingerprint = payloadHash ?? createHash("sha256").update(JSON.stringify([kind, id, requestId, fields])).digest("hex");
  let claim;
  try {
    claim = await api.messageStore.claimClientCommandReceipt({ principal: principalKey, requestId, sessionId,
    kind, fingerprint, requestHash, strictSessionScope });
  } catch (error) {
    if (error.code === "IDEMPOTENCY_CONFLICT") throw deviceError(error.code, 409);
    throw error;
  }
  if (!claim.inserted) return api.receipt(identity, requestId);
  const key = `${principalKey}:${requestId}`;
  api.inFlight.add(key);
  try {
    if (preflight) {
      try { await preflight(); }
      catch (error) {
        await api.update(principalKey, requestId, "rejected", rejection(error)?.code ?? "DETAIL_PREFLIGHT_FAILED");
        return api.receipt(identity, requestId);
      }
    }
    if (revalidateIdentity) {
      try {
        if (clientCommandPrincipalKey(await revalidateIdentity()) !== principalKey) throw deviceError("INVALID_CREDENTIAL", 401);
      } catch {
        await api.update(principalKey, requestId, "rejected", "INVALID_CREDENTIAL");
        throw deviceError("INVALID_CREDENTIAL", 401);
      }
    }
    const result = await run(fingerprint);
    await api.update(principalKey, requestId, "completed", null, result);
  } catch (error) {
    if (failureCode) {
      const code = /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code) ? error.code : failureCode;
      await api.update(principalKey, requestId, "failed", code);
      if (code === "INVALID_CREDENTIAL") throw error;
      return api.receipt(identity, requestId);
    }
    if (error.code === "INVALID_CREDENTIAL") throw error;
    if (kind === "chat_create") logError("client.chat.create", error, { requestId });
    const rejected = executionErrorsAreUnknown ? null : rejection(error);
    // A 4xx host code is a definite refusal before side effects; anything else may have partially applied.
    await api.update(principalKey, requestId, rejected ? "rejected" : "unknown", rejected?.code ?? uncertainCode);
  } finally { api.inFlight.delete(key); }
  return api.receipt(identity, requestId);
}

const execute = executeClientCommand;
