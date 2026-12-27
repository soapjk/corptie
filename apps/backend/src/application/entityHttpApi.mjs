import { validPermissions } from "../contracts/sessionPermissions.mjs";
import { validDeletionSelection } from "../domain/taskDeletionUser.mjs";
import { validateProjectDraft } from "./projectInitializationService.mjs";
import { resolveCreationParent } from "./clientTaskCreation.mjs";
import { requireSessionOwner } from './clientSessionOwnershipCommands.mjs';
import { logError, logHttpFailure } from "../utils/errorDiagnostics.mjs";
import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";
import { validateSessionAutomation } from "../domain/projectSessionAutomation.mjs";
import { desktopUserIdentity } from "./desktopChatCreationHttp.mjs";
import { isClientRequestId, projectCreationResult, wantsCreationResult } from "./clientEntityCommands.mjs";
import { DESKTOP_TASK_CREATOR, isDirectTaskCreator } from "../contracts/projectSessionStartCommand.mjs";
import { knowledgeCommand } from "./knowledgeCommandPort.mjs";
import { builtinRoleAvatarId, validateRoleAvatarReference } from "../domain/builtinRoleAvatar.mjs";
import { legacyAgentToRole, roleToLegacyAgentWire } from "../store/repositories/roleRepository.mjs";
// 实体层 + hub 的 HTTP API（15 Phase 1-3 落地：work/task/memory/hub 路由）。
// 自包含（sendJson/readJson/apiError 本地定义，不依赖 server.mjs），与 collaborationHttpApi 同风格。

import {
  registerGitRepository as registerGitRepositoryDefault,
  registerWorkspace as registerWorkspaceDefault
} from "./gitRepositoryRegistrationService.mjs";
import {
  saveAgentAvatar,
  clearAgentAvatar,
  saveProjectAvatar,
  clearProjectAvatar
} from "../runtime/agentAvatar.mjs";
import { presentTaskAcceptance } from "./taskAcceptance.mjs";
import { presentMemory } from "./memoryOperationService.mjs";
import { validateEntityName, validateProjectInput, validateWorkerSessionInput } from "../domain/projectTaskValidation.mjs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { createAndStartWorkerSession } from "./taskCreationApplicationService.mjs";
import { handleChildTaskDeliveryHttp } from "./childTaskDeliveryHttp.mjs";

// Scope concurrent imports to one Role, without subscriptions or polling.
const roleAvatarImports = new Map();
async function importCreatedRoleAvatar(store, role, sourcePath) {
  const current = await store.getRole(role.roleId) ?? role;
  if (!builtinRoleAvatarId(current.avatarPath)) return { role: current, imported: false };
  if (roleAvatarImports.has(role.roleId)) return { role: await roleAvatarImports.get(role.roleId), imported: false };
  const pending = (async () => {
    const managedPath = await saveAgentAvatar(role.roleId, sourcePath, {
      environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
    });
    return store.updateRole(role.roleId, { avatarPath: managedPath });
  })();
  roleAvatarImports.set(role.roleId, pending);
  try { return { role: await pending, imported: true }; }
  finally { if (roleAvatarImports.get(role.roleId) === pending) roleAvatarImports.delete(role.roleId); }
}

function encodeTaskCursor(cursor) {
  return cursor ? Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url") : null;
}

function decodeTaskCursor(value) {
  if (!value) return null;
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Number.isInteger(cursor?.completionRank)
      || typeof cursor?.updatedAt !== "string" || !cursor.updatedAt
      || typeof cursor?.id !== "string" || !cursor.id) throw new Error("invalid");
    return cursor;
  } catch {
    throw apiError("INVALID_TASK_CURSOR", "Invalid Task page cursor.", 400);
  }
}

function encodeMemoryCursor(cursor) {
  return cursor ? Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url") : null;
}

function decodeMemoryCursor(value) {
  if (!value) return null;
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof cursor?.updatedAt !== "string" || !cursor.updatedAt
      || typeof cursor?.id !== "string" || !cursor.id) throw new Error("invalid");
    return cursor;
  } catch {
    throw apiError("INVALID_MEMORY_CURSOR", "Invalid Memory page cursor.", 400);
  }
}

function normalizeEnvironment(value = "") {
  const normalized = String(value || "").toLowerCase();
  return normalized === "dev" || normalized === "development" ? "development" : "production";
}

function safeApiErrorMessage(error) {
  if (typeof error?.workerSessionId === "string") {
    return "The worker session was saved. Use startup recovery to resume it.";
  }
  const code = typeof error?.code === "string" ? error.code : "INTERNAL";
  const stage = typeof error?.stage === "string" ? error.stage : null;
  if (code.startsWith("START_") && stage && stage !== "validation") {
    return `Project Session startup failed during ${stage}.`;
  }
  return String(error?.message ?? "Entity operation failed.")
    .replace(/(token|secret|password|authorization)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 1000);
}

export function handleEntityHttpRequest({
  sessionAPI,
  request,
  response,
  url,
  projectService, repositoryApplicationService,
  readSettings = () => ({}),
  createProject,
  projectGit,
  projectLocalState,
  hubService,
  router,
  memoryExtractor,
  memoryRecallService,
  memoryLifecycleService,
  assistantService,
  startProjectSession,
  defaultSessionProviderId,
  getWorkerSessionStartup,
  sessionStartupRecovery,
  getSessionStartupBinding,
  launchAgentSession,
  projectDiscussionService,
  ensureProjectChatSession,
  createSession,
  backgroundAgentService,
  skillRegistryService,
  inspectWorkerSessionWorktree,
  reclaimWorkerSessionWorktree,
  sessionCleanup, inspectWorkerSessionDeletion,
  deleteWorkerSessionSafely,
  deleteFailedStartupSession,
  getWorkerSessionDeletionOperation,
  restartWorkerSession,
  setWorkerSessionArchived,
  restoreWorkerSessionExecution,
  childDeliveryApprovalService,
  resolveAgentAvailability,
  suggestAgentSessionTitle,
  onEntityChanged,
  observeWorkerSessionPerformance = () => {},
  observeFormAssistPerformance = () => {},
  registerGitRepository = registerGitRepositoryDefault,
  registerWorkspace = registerWorkspaceDefault,
  saveProjectAvatarFile = saveProjectAvatar,
  clearProjectAvatarFile = clearProjectAvatar,
  auditLog = (entry) => console.log(`[agent-create] ${JSON.stringify(entry)}`)
}) {
  let path = url.pathname;
  const ownerRoute = /^\/sessions\/([^/]+)\/(deletion|actions\/(?:delete|restore|archive)|worktree(?:\/reclaim)?|reject-acceptance|acceptance-assessment|revisions|child-acceptance-intents|child-acceptance-confirmations|startup-recovery|integration-(?:acceptance(?:-intents|-confirmations)?|snapshots)|child-deliver(?:y|ies))$/.exec(path);
  let routeOwner = null;
  const readJson = async request => {
    const input = await readEntityJson(request);
    if (routeOwner && input?.parentLogicalSessionId !== undefined) {
      if (input.parentLogicalSessionId !== routeOwner.parentLogicalSessionId || !routeOwner.parentWorkerSessionId)
        throw apiError('SESSION_PARENT_SCOPE_MISMATCH','Parent does not match this Session.',403);
      const {parentLogicalSessionId,...rest} = input;
      return {...rest,parentWorkerSessionId:routeOwner.parentWorkerSessionId};
    }
    return input;
  };
  const sendJson = (response,status,value,extraHeaders) => sendEntityJson(response,status,
    routeOwner && value && typeof value === 'object' && !Array.isArray(value)
      ? {...value,logicalSessionId:routeOwner.logicalSessionId,
        parentLogicalSessionId:ownerRoute[2].startsWith('integration-') ? routeOwner.logicalSessionId : routeOwner.parentLogicalSessionId,
        ...(value.workerSession?.id === routeOwner.workerSessionId ? {workerSession:{...value.workerSession,logicalSessionId:routeOwner.logicalSessionId}} : {})} : value,extraHeaders);
  const presentRole = async (role) => {
    const agent = roleToLegacyAgentWire(role);
    if (!agent) return null;
    let availability = null;
    try {
      availability = typeof resolveAgentAvailability === "function"
        ? await resolveAgentAvailability(agent)
        : null;
    } catch (error) {
      availability = { status: "unavailable", reason: error?.message ?? "Agent availability check failed." };
    }
    const unavailable = availability?.status === "unavailable";
    const suggestedSessionTitle = typeof suggestAgentSessionTitle === "function"
      ? await suggestAgentSessionTitle(agent)
      : null;
    return {
      ...role,
      status: unavailable ? "unavailable" : "available",
      statusReason: unavailable && typeof availability?.reason === "string"
        ? availability.reason.trim() || null
        : null,
      skillIds: await projectService.store.listRegistrySkillIdsForAgent(agent.agentId),
      suggestedSessionTitle
    };
  };
  // /agents remains the compatibility transport, not the business model.
  const presentAgent = async (agent) => roleToLegacyAgentWire(await presentRole(legacyAgentToRole(agent)));
  const normalizeSkillIds = (value) => [...new Set((Array.isArray(value) ? value : [])
    .map((id) => String(id).trim()).filter(Boolean))];
  const validateSkillIds = async (value) => {
    const skillIds = normalizeSkillIds(value);
    const missing = await projectService.store.readMissingRegistrySkills(skillIds);
    if (missing.length > 0) throw apiError("SKILL_NOT_FOUND", `Skill not found: ${missing.join(", ")}`, 404);
    return skillIds;
  };

  const desktopCreate = path === "/desktop/worker-sessions/create";
  const desktopOperation = path.match(/^\/desktop\/creation-operations\/([^/]+)$/);
  const desktopRecovery = path.match(/^\/desktop\/worker-sessions\/([^/]+)\/startup-recovery$/);
  const cleanupRoute = /^\/session-cleanups(?:\/([A-Za-z0-9_-]+))?$/.exec(path);
  const isEntityApi = cleanupRoute || ownerRoute || desktopCreate || desktopRecovery || desktopOperation ||
    path === "/projects" || path.startsWith("/projects/") ||
    path === "/worker-sessions" || path.startsWith("/worker-sessions/") ||
    path === "/child-progress/notices" || path.startsWith("/child-deliveries/") ||
    path.startsWith("/worker-session-completion-operations/") ||
    path.startsWith("/worker-session-deletion-operations/") ||
    path === "/repositories" || path === "/repositories/detect" ||
    path === "/workspaces" || path === "/workspaces/detect" || path.startsWith("/workspaces/") ||
    path === "/memories" || path.startsWith("/memories/") || path === "/memory-audit" ||
    path.startsWith("/memory-audit/") || path === "/memory-recall-audit" || path === "/memory-hit" || path === "/memory-recall" ||
    path === "/agents" || path.startsWith("/agents/") ||
    path === "/skills" || path.startsWith("/skills/") ||
    path === "/assistant/chat" || path === "/assist/draft" || path === "/assist/form-draft" ||
    path === "/hub/search" || path === "/collaboration/route" ||
    // 只拦截 POST /sessions（创建，供 Task 执行绑定）；
    // DELETE /sessions/:id 一律交给 server.mjs 的完整删除链路
    // （会清理 provider 线程 + logical route + store，只删表行会导致会话“复活”）。
    (path === "/sessions" && request.method === "POST") ||
    /^\/sessions\/[^/]+\/startup-binding$/.test(path);

  if (!isEntityApi) return false;

  let activeWorkerSessionTiming = null;
  let activeFormAssistTiming = null;
  const beginWorkerSessionTiming = (operation, workerSessionId = null) => {
    activeWorkerSessionTiming = {
      operation,
      operationId: boundedHeaderText(request, "x-corptie-operation-id") || workerSessionId || randomUUID(),
      workerSessionId,
      startedAt: performance.now(),
      phases: {}
    };
    return activeWorkerSessionTiming;
  };
  const finishWorkerSessionTiming = (outcome, error = null) => {
    if (!activeWorkerSessionTiming) return;
    const timing = activeWorkerSessionTiming;
    activeWorkerSessionTiming = null;
    try {
      observeWorkerSessionPerformance({
        operation: timing.operation,
        operationId: timing.operationId,
        workerSessionId: timing.workerSessionId,
        outcome,
        ...(error ? { errorCode: error.code ?? "INTERNAL" } : {}),
        phases: timing.phases,
        totalMs: roundedMilliseconds(performance.now() - timing.startedAt)
      });
    } catch {
      // Observability must never change creation or execution semantics.
    }
  };
  const finishFormAssistTiming = (outcome, error = null) => {
    if (!activeFormAssistTiming) return;
    const timing = activeFormAssistTiming;
    activeFormAssistTiming = null;
    try {
      observeFormAssistPerformance({
        operation: "assist.form-draft",
        formType: timing.formType,
        agentId: timing.agentId,
        outcome,
        ...(error ? { errorCode: error.code ?? "INTERNAL" } : {}),
        phases: timing.phases,
        totalMs: roundedMilliseconds(performance.now() - timing.startedAt)
      });
    } catch {
      // Observability must never change form generation semantics.
    }
  };

  Promise.resolve()
    .then(async () => {
      if (cleanupRoute) {
        desktopUserIdentity(request);
        if (!sessionCleanup) throw apiError("CAPABILITY_UNAVAILABLE", "Session cleanup is unavailable.", 503);
        const id = cleanupRoute[1];
        const action = ["preview","protection"].includes(id) ? id : id ? "status" : "submit";
        if (url.search || request.method !== (action === "status" ? "GET" : "POST"))
          throw apiError("REQUEST_NOT_ALLOWED", "Invalid session cleanup request.", 400);
        const result = await sessionCleanup.handle(action, action === "status" ? id : await readJson(request), localMacUserActor());
        return sendJson(response, action === "submit" ? 202 : 200, result);
      }
      if (ownerRoute) {
        desktopUserIdentity(request);
        const selectedId = decodeURIComponent(ownerRoute[1]);
        // Before binding, only startup recovery can use a reservation. Keep
        // every other action on the normal current-owner check.
        const reservation = ownerRoute[2] === "startup-recovery" && selectedId.startsWith("session:")
          ? await projectService.store.readStartupReservation(selectedId) : null;
        routeOwner = reservation
          ? { ...reservation, logicalSessionId: reservation.workerSessionId, parentLogicalSessionId: null }
          : await requireSessionOwner(projectService.store, selectedId);
        if (!routeOwner.workerSessionId) throw apiError('SESSION_RESOURCE_FLOW_REQUIRED','This Session requires the canonical lifecycle service.',409);
        path = `/worker-sessions/${encodeURIComponent(routeOwner.workerSessionId)}/${ownerRoute[2] === "actions/archive" ? "archive" : ownerRoute[2]}`;
        url = new URL(url); url.pathname = path;
      }
      // ---- Assistant ----
      if (request.method === "POST" && path === "/assistant/chat") {
        const input = await readJson(request);
        const content = String(input.content ?? "").trim();
        if (!content) throw apiError("INVALID_INPUT", "content is required.", 400);
        const result = await assistantService.chat(content, input.sessionId ?? null);
        return sendJson(response, 200, result);
      }

      // ---- Agent 辅助填写（长文本字段的「帮我写」）----
      // provider-neutral：复用 BackgroundAgentService（BACKGROUND_PROMPT 能力），
      // 生成文本返回 { text }，不写文件、不产生会话历史。
      if (request.method === "POST" && path === "/assist/draft") {
        if (!backgroundAgentService) {
          throw apiError("INTERNAL", "backgroundAgentService is not configured.", 500);
        }
        const input = await readJson(request);
        const fieldLabel = String(input.fieldLabel ?? "").trim();
        const prompt = String(input.prompt ?? "").trim();
        if (!fieldLabel || !prompt) {
          throw apiError("INVALID_INPUT", "fieldLabel and prompt are required.", 400);
        }
        const cwd = typeof input.cwd === "string" && input.cwd.trim()
          ? input.cwd.trim()
          : os.homedir();
        const agentId = typeof input.agentId === "string" && input.agentId.trim()
          ? input.agentId.trim()
          : null;
        const result = await backgroundAgentService.run({
          purpose: "assist-draft",
          priority: "interactive",
          cwd,
          allowedRoots: [cwd],
          permissionProfile: "read-only",
          agentId,
          intent: `${fieldLabel}: ${prompt}`,
          developerInstructions: draftInstructions(fieldLabel),
          prompt: draftPrompt(fieldLabel, prompt),
          timeoutMs: input.timeoutMs ?? 120_000
        });
        return sendJson(response, 200, { text: result.text ?? "", providerId: result.providerId });
      }

      // ---- 创建表单统一辅助填写 ----
      // 一次后台生成该实体表单的全部可生成字段。结果只返回给客户端回填，绝不创建实体。
      if (request.method === "POST" && path === "/assist/form-draft") {
        if (!backgroundAgentService) {
          throw apiError("INTERNAL", "backgroundAgentService is not configured.", 500);
        }
        activeFormAssistTiming = {
          startedAt: performance.now(),
          formType: null,
          agentId: null,
          phases: {}
        };
        let phaseStartedAt = performance.now();
        const input = await readJson(request);
        activeFormAssistTiming.phases.requestParseMs = roundedMilliseconds(performance.now() - phaseStartedAt);
        const formType = String(input.formType ?? "").trim();
        const intent = String(input.prompt ?? "").trim();
        const schema = FORM_DRAFT_SCHEMAS[formType];
        if (!schema || !intent) {
          throw apiError("INVALID_INPUT", "A supported formType and prompt are required.", 400);
        }
        const currentValues = validateCurrentFormValues(input.currentValues, schema);
        const cwd = typeof input.cwd === "string" && input.cwd.trim()
          ? input.cwd.trim()
          : os.homedir();
        const agentId = typeof input.agentId === "string" && input.agentId.trim()
          ? input.agentId.trim()
          : null;
        activeFormAssistTiming.formType = formType;
        activeFormAssistTiming.agentId = agentId;
        phaseStartedAt = performance.now();
        const result = await backgroundAgentService.run({
          purpose: "assist-form-draft",
          priority: "interactive",
          cwd,
          allowedRoots: [cwd],
          permissionProfile: "read-only",
          agentId,
          intent: `${formType}: ${intent}`,
          // 创建表单是受严格 JSON 契约约束的单轮生成，不需要开发任务级深度推理。
          // 显式使用 low 可避免继承 Provider 的较高默认推理强度。
          preferredReasoning: "low",
          developerInstructions: formDraftInstructions(formType, schema),
          prompt: formDraftPrompt(formType, intent, currentValues, schema),
          timeoutMs: input.timeoutMs ?? 120_000
        });
        activeFormAssistTiming.phases.backgroundAgentMs = roundedMilliseconds(performance.now() - phaseStartedAt);
        if (result.performance?.phases) {
          Object.assign(activeFormAssistTiming.phases, result.performance.phases);
        }
        phaseStartedAt = performance.now();
        const fields = parseGeneratedFormDraft(result.text, schema);
        activeFormAssistTiming.phases.responseParseMs = roundedMilliseconds(performance.now() - phaseStartedAt);
        finishFormAssistTiming("succeeded");
        return sendJson(response, 200, { formType, fields, providerId: result.providerId });
      }

      // ---- Agent ----
      if (request.method === "GET" && path === "/agents") {
        return sendJson(response, 200, { agents: await Promise.all((await projectService.store.listRoles()).map(async role => roleToLegacyAgentWire(await presentRole(role)))) });
      }
      if (request.method === "POST" && path === "/agents") {
        const input = await readJson(request);
        const name = validateEntityName(input.name, "name", "Role");
        const skillIds = await validateSkillIds(input.skillIds);
        const requestId = boundedHeaderText(request, "x-request-id") || randomUUID();
        const idempotencyKey = boundedHeaderText(request, "idempotency-key");
        if (!idempotencyKey) {
          throw apiError("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required.", 400);
        }
        const deviceId = boundedHeaderText(request, "x-corptie-device-id");
        const actorId = boundedHeaderText(request, "x-corptie-session-id");
        const agentInput = {
          name,
          description: input.description ?? "",
          systemPrompt: input.systemPrompt ?? "",
          capabilities: Array.isArray(input.capabilities) ? input.capabilities : [],
          workDir: input.workDir
        };
        const requestedAvatar = validateRoleAvatarReference(input.avatarPath);
        if (builtinRoleAvatarId(requestedAvatar)) agentInput.avatarPath = requestedAvatar;
        const requestHash = agentCreationRequestHash({ ...agentInput, ...(requestedAvatar ? { avatarPath: requestedAvatar } : {}) }, skillIds);
        const audit = {
          timestamp: new Date().toISOString(),
          requestId,
          idempotencyKey,
          idempotencyProvided: true,
          deviceId,
          actorId,
          remoteAddress: request.socket?.remoteAddress ?? null,
          userAgent: boundedHeaderText(request, "user-agent", 512),
          parameters: {
            name,
            skillIds,
            capabilities: agentInput.capabilities,
            hasDescription: Boolean(String(agentInput.description).trim()),
            hasSystemPrompt: Boolean(String(agentInput.systemPrompt).trim()),
            hasExplicitWorkDir: Boolean(String(agentInput.workDir ?? "").trim())
          }
        };
        try {
          const roleReceipt = await projectService.store.createRoleWithRegistrySkillsIdempotently(
            agentInput,
            skillIds,
            { idempotencyKey, requestHash, requestId, deviceId }
          );
          let { role, ...receipt } = roleReceipt;
          let avatarImported = false;
          // A failed upload can resume through the same persisted creation
          // receipt. Never create a second Role or replace an already imported image.
          if (requestedAvatar && !builtinRoleAvatarId(requestedAvatar) && builtinRoleAvatarId(role.avatarPath)) {
            const imported = await importCreatedRoleAvatar(projectService.store, role, requestedAvatar);
            role = imported.role;
            avatarImported = imported.imported;
          }
          const result = { ...receipt, agent: roleToLegacyAgentWire(role) };
          auditLog({
            ...audit,
            outcome: result.replayed ? "replayed" : "created",
            agentId: result.agent.agentId,
            originalRequestId: result.originalRequestId
          });
          if (!result.replayed || avatarImported) {
            onEntityChanged?.("AgentChanged", { action: result.replayed ? "updated" : "created", entity: result.agent });
          }
          return sendJson(
            response,
            result.replayed ? 200 : 201,
            {
              agent: await presentAgent(result.agent),
              idempotentReplay: result.replayed,
              requestId,
              originalRequestId: result.originalRequestId
            },
            { "x-request-id": requestId, "x-idempotent-replay": result.replayed ? "true" : "false" }
          );
        } catch (error) {
          auditLog({ ...audit, outcome: "rejected", code: error.code ?? "INTERNAL" });
          throw error;
        }
      }

      const agentSessionsMatch = path.match(/^\/agents\/([^/]+)\/sessions$/);
      if (agentSessionsMatch) {
        const id = decodeURIComponent(agentSessionsMatch[1]);
        if (request.method === "GET") {
          return sendJson(response, 200, { sessions: await projectService.store.listSessionsByAgent(id) });
        }
        // 自由对话：仅凭 Assistant Agent 开聊（可选标题/首条提示），不绑定工作项。
        // 工作目录由该 Agent 独占的 work_dir 托管（仅同一 Assistant 的会话共享），
        // 客户端无需也不应传 cwd。
        if (request.method === "POST") {
          const agent = await projectService.store.getAgent(id);
          if (!agent) throw apiError("AGENT_NOT_FOUND", "Role not found.", 404);
          if (typeof launchAgentSession !== "function") {
            throw apiError("INTERNAL", "launchAgentSession is not configured.", 500);
          }
          const input = await readJson(request);
          rejectSessionAvatarInput(input);
          const providerId = requiredProviderId(input);
          const session = await launchAgentSession({
            agent,
            providerId,
            title: typeof input.title === "string" && input.title.trim() ? input.title.trim() : undefined,
            prompt: typeof input.prompt === "string" && input.prompt.trim() ? input.prompt.trim() : undefined,
            model: typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined
          });
          return sendJson(response, 201, { session });
        }
      }

      const agentMatch = path.match(/^\/agents\/([^/]+)$/);
      if (agentMatch) {
        const id = decodeURIComponent(agentMatch[1]);
        if (request.method === "GET") {
          const agent = await projectService.store.getAgent(id);
          if (!agent) throw apiError("AGENT_NOT_FOUND", "Role not found.", 404);
          return sendJson(response, 200, {
            agent: await presentAgent(agent)
          });
        }
        if (request.method === "PATCH") {
          const input = await readJson(request);
          if (Object.prototype.hasOwnProperty.call(input, "name")) {
            validateEntityName(input.name, "name", "Role");
          }
          // Fail before avatar file I/O so a mixed cosmetic + protected patch cannot leave orphaned files.
          const skillIds = Array.isArray(input.skillIds) ? await validateSkillIds(input.skillIds) : null;
          // 头像：avatarPath 传源文件路径 → 复制到托管目录并落库；传 null/空串 → 清除。
          // 未传 avatarPath 键则不动头像。
          if (Object.prototype.hasOwnProperty.call(input, "avatarPath")) {
            const sourcePath = typeof input.avatarPath === "string" ? input.avatarPath.trim() : "";
            if (sourcePath) {
              const managedPath = await saveAgentAvatar(id, sourcePath, {
                environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
              });
              input.avatarPath = managedPath;
            } else {
              await clearAgentAvatar(id, { environmentName: normalizeEnvironment(process.env.CORPTIE_ENV) });
              input.avatarPath = null;
            }
          }
          const agent = roleToLegacyAgentWire(await projectService.store.updateRoleWithRegistrySkills(id, input, skillIds));
          onEntityChanged?.("AgentChanged", { action: "updated", entity: agent });
          return sendJson(response, 200, { agent: await presentAgent(await projectService.store.getAgent(id) ?? agent) });
        }
        if (request.method === "DELETE") {
          await projectService.store.deleteRole(id);
          onEntityChanged?.("AgentChanged", { action: "deleted", entity: { agentId: id } });
          return sendJson(response, 200, { ok: true });
        }
      }

      // ---- Skill 维护中心 ----
      if (path === "/skills" || path.startsWith("/skills/")) {
        if (!skillRegistryService) {
          throw apiError("INTERNAL", "skillRegistryService is not configured.", 500);
        }
        if (request.method === "GET" && path === "/skills") {
          return sendJson(response, 200, { skills: await skillRegistryService.list() });
        }
        if (request.method === "GET" && path === "/skills/duplicates") {
          return sendJson(response, 200, await skillRegistryService.duplicates());
        }
        const recoverOperationMatch = path.match(/^\/skills\/install-operations\/([^/]+)\/recover$/);
        if (request.method === "POST" && recoverOperationMatch) {
          try {
            const operation = await skillRegistryService.recoverInstallation(decodeURIComponent(recoverOperationMatch[1]));
            onEntityChanged?.("SkillChanged", { action: "recovered", entity: { skillId: operation.skillId } });
            return sendJson(response, 200, { operation });
          } catch (error) {
            throw apiError(error.code ?? "SKILL_RECOVERY_FAILED", error.message, error.code === "NOT_FOUND" ? 404 : 409);
          }
        }
        const installOperationMatch = path.match(/^\/skills\/install-operations\/([^/]+)$/);
        if (request.method === "GET" && installOperationMatch) {
          try {
            return sendJson(response, 200, { operation: await skillRegistryService.installationOperation(decodeURIComponent(installOperationMatch[1])) });
          } catch (error) {
            throw apiError(error.code ?? "SKILL_OPERATION_FAILED", error.message, error.code === "NOT_FOUND" ? 404 : 400);
          }
        }
        if (request.method === "POST" && path === "/skills/install-preview") {
          const input = await readJson(request);
          try {
            return sendJson(response, 200, await skillRegistryService.previewInstall(input));
          } catch (error) {
            throw apiError(error?.code ?? "SKILL_PREVIEW_FAILED", error?.message ?? "Skill 安装预检失败。", 400);
          }
        }
        if (request.method === "POST" && path === "/skills/discover") {
          const input = await readJson(request);
          try {
            return sendJson(response, 200, await skillRegistryService.discover({
              sourceType: input.sourceType,
              source: input.source,
              assist: input.assist !== false
            }));
          } catch (error) {
            const wrapped = apiError(error?.code ?? "SKILL_DISCOVERY_FAILED", error?.message ?? "Skill 发现失败。", 400);
            wrapped.candidates = error?.candidates;
            wrapped.stage = error?.stage ?? "discovery";
            throw wrapped;
          }
        }
        if (request.method === "POST" && path === "/skills") {
          const input = await readJson(request);
          const sourceType = input.sourceType ?? "local";
          const source = String(input.source ?? "").trim();
          if (!source) throw apiError("INVALID_INPUT", "source is required.", 400);
          try {
            if (input.async === true) {
              const operation = await skillRegistryService.submitInstallation({ ...input, sourceType, source }, {
                onCompleted: (skill) => onEntityChanged?.("SkillChanged", { action: "created", entity: skill })
              });
              return sendJson(response, 202, { operation });
            }
            const skill = await skillRegistryService.register({
              name: input.name ?? "",
              description: input.description ?? "",
              sourceType,
              source,
              sourceSubpath: input.sourceSubpath ?? "",
              requestId: input.requestId,
              assist: input.assist !== false
            });
            if (!skill.idempotentReplay) onEntityChanged?.("SkillChanged", { action: "created", entity: skill });
            return sendJson(response, 201, { skill });
          } catch (error) {
            const wrapped = apiError(error?.code ?? "SKILL_REGISTER_FAILED", error?.message ?? "Skill 登记失败。",
              ["SKILL_ALREADY_REGISTERED", "SKILL_DUPLICATE_GROUP"].includes(error?.code) ? 409 : 400);
            wrapped.stage = error?.stage ?? "registration";
            throw wrapped;
          }
        }

        const skillImpactMatch = path.match(/^\/skills\/([^/]+)\/deletion-impact$/);
        if (skillImpactMatch && request.method === "GET") {
          const id = decodeURIComponent(skillImpactMatch[1]);
          try {
            return sendJson(response, 200, { impact: await skillRegistryService.deletionImpact(id) });
          } catch (error) {
            throw apiError(
              error?.code === "NOT_FOUND" ? "SKILL_NOT_FOUND" : (error?.code ?? "SKILL_IMPACT_FAILED"),
              error?.message ?? "Skill 删除影响检查失败。",
              error?.code === "NOT_FOUND" ? 404 : 400
            );
          }
        }

        if (request.method === "GET" && path === "/skills/runtime-events") {
          return sendJson(response, 200, {
            events: await skillRegistryService.runtimeEvents({
              skillId: url.searchParams.get("skillId"),
              agentId: url.searchParams.get("agentId"),
              sessionId: url.searchParams.get("sessionId"),
              providerId: url.searchParams.get("providerId"),
              stage: url.searchParams.get("stage"),
              limit: url.searchParams.get("limit")
            })
          });
        }

        const skillMatch = path.match(/^\/skills\/([^/]+)$/);
        if (skillMatch) {
          const id = decodeURIComponent(skillMatch[1]);
          if (request.method === "GET") {
            const skill = await skillRegistryService.get(id);
            if (!skill) throw apiError("SKILL_NOT_FOUND", "Skill not found.", 404);
            return sendJson(response, 200, { skill });
          }
          if (request.method === "PATCH") {
            const input = await readJson(request);
            try {
              if (input.async === true) {
                const operation = await skillRegistryService.submitInstallation(input, { skillId: id,
                  onCompleted: (skill) => onEntityChanged?.("SkillChanged", { action: "updated", entity: skill }) });
                return sendJson(response, 202, { operation });
              }
              const skill = await skillRegistryService.update(id, input);
              if (!skill.idempotentReplay) onEntityChanged?.("SkillChanged", { action: "updated", entity: skill });
              return sendJson(response, 200, { skill });
            } catch (error) {
              const wrapped = apiError(error?.code ?? "SKILL_UPDATE_FAILED", error?.message ?? "Skill 更新失败。", 400);
              wrapped.stage = error?.stage ?? "registration";
              throw wrapped;
            }
          }
          if (request.method === "DELETE") {
            if (request.headers?.["x-corptie-confirm-destructive-action"] !== "delete-skill") {
              throw apiError(
                "SKILL_DELETE_CONFIRMATION_REQUIRED",
                "Skill 删除需要显式不可逆操作确认。",
                403
              );
            }
            try {
              const result = await skillRegistryService.remove(id);
              onEntityChanged?.("SkillChanged", {
                action: "deleted",
                entity: { skillId: id },
                operation: result.operation
              });
              for (const agent of result.impact.affectedAgents) {
                onEntityChanged?.("AgentChanged", {
                  action: "skill-unassigned",
                  entity: { agentId: agent.agentId, skillId: id }
                });
              }
              return sendJson(response, 200, result);
            } catch (error) {
              if (error?.code === "NOT_FOUND") {
                throw apiError("SKILL_NOT_FOUND", error.message, 404);
              }
              if (error?.code === "SKILL_HAS_ACTIVE_SESSIONS") error.statusCode = 409;
              if (["SKILL_CLEANUP_FAILED", "SKILL_DATABASE_DELETE_FAILED"].includes(error?.code)) {
                error.statusCode = 500;
              }
              throw error;
            }
          }
        }
      }

      // ---- Project ----
      if (request.method === "GET" && path === "/workspaces") {
        return sendJson(response, 200, { workspaces: await projectService.store.listWorkspaces() });
      }
      if (request.method === "POST" && path === "/workspaces/detect") {
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["dirPath", "initializeGit"]));
        const dirPath = String(input.dirPath ?? "").trim();
        if (!dirPath) throw apiError("INVALID_INPUT", "dirPath is required.", 400);
        if (input.initializeGit != null && typeof input.initializeGit !== "boolean") {
          throw apiError("INVALID_INPUT", "initializeGit must be a boolean.", 400);
        }
        const result = await registerWorkspace({
          dirPath,
          initializeGit: input.initializeGit === true,
          store: projectService.store
        });
        return sendJson(response, 200, result);
      }
      if (request.method === "GET" && path === "/repositories") {
        return sendJson(response, 200, { repositories: await projectService.store.listGitRepositories() });
      }
      // 手动注册一个 Git 仓库（用户在文件浏览器里选目录后调用）
      if (request.method === "POST" && path === "/repositories/detect") {
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["dirPath", "initializeIfNeeded"]));
        const dirPath = String(input.dirPath ?? "").trim();
        if (!dirPath) throw apiError("INVALID_INPUT", "dirPath is required.", 400);
        if (input.initializeIfNeeded != null && typeof input.initializeIfNeeded !== "boolean") {
          throw apiError("INVALID_INPUT", "initializeIfNeeded must be a boolean.", 400);
        }
        const repository = await registerGitRepository({
          dirPath,
          initializeIfNeeded: input.initializeIfNeeded === true,
          store: projectService.store
        });
        return sendJson(response, 201, { repository });
      }
      if (request.method === "POST" && path.startsWith("/projects/git/")) {
        const actor = desktopUserIdentity(request);
        return sendJson(response,200,await projectGit(path.slice("/projects/git/".length),await readJson(request),actor,()=>desktopUserIdentity(request)));
      }
      if (request.method === "GET" && path === "/projects") {
        return sendJson(response, 200, { projects: await projectService.listProjects() });
      }
      if (request.method === "POST" && path === "/projects") {
        const input = await readJson(request);
        // Desktop retries use the project id. The shared client's requestId is command metadata.
        const { maintenance, requestId, ...draft } = input;
        if (maintenance != null) desktopUserIdentity(request);
        if (requestId !== undefined && !isClientRequestId(requestId)) {
          throw apiError("INVALID_PROJECT_COMMAND", "项目创建请求标识无效。", 400);
        }
        const {normalized,useDefaultName} = validateProjectDraft(draft);
        if (useDefaultName) delete normalized.name;
        if (maintenance != null) normalized.maintenance = maintenance;
        if (!normalized.contributorAgentIds?.length) {
          throw apiError(
            "PROJECT_CONTRIBUTOR_REQUIRED",
            "创建项目时必须至少选择一个 Contributor Agent。",
            400
          );
        }
        if (typeof createProject !== "function") {
          throw apiError("CAPABILITY_UNAVAILABLE", "Complete Project creation is unavailable; metadata-only creation is forbidden.", 503);
        }
        const hasAvatar = Object.prototype.hasOwnProperty.call(normalized, "avatarPath");
        const sourceAvatarPath = normalized.avatarPath;
        delete normalized.avatarPath;
        const previous = normalized.id ? await projectService.store.getProject(normalized.id) : null;
        let createdProjectId = null;
        try {
          const project = await createProject(normalized, { commit: async created => {
            createdProjectId = created.id;
            if (hasAvatar && sourceAvatarPath) {
              const managedPath = await saveProjectAvatarFile(created.id, sourceAvatarPath, {
                environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
              });
              return { ...created, ...await projectService.updateProject(created.id, { avatarPath: managedPath }) };
            }
            return created;
          } });
          return sendJson(response, 201, wantsCreationResult(request) ? projectCreationResult(project) : project);
        } catch (error) {
          if (!previous && createdProjectId && error?.outcome !== "unknown" && error?.committed !== true) {
            await clearProjectAvatarFile(createdProjectId, {
              environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
            });
          }
          throw error;
        }
      }

      const projectSessionsMatch = path.match(/^\/projects\/([^/]+)\/sessions$/);
      if (projectSessionsMatch) {
        const id = decodeURIComponent(projectSessionsMatch[1]);
        const project = await projectService.getProject(id);
        if (request.method === "GET") {
          return sendJson(response, 200, { sessions: await projectService.store.listSessionsByProject(id) });
        }
        if (request.method === "POST") {
          if (!projectDiscussionService) {
            throw apiError("INTERNAL", "Project discussion service is not configured.", 500);
          }
          const input = await readJson(request);
          rejectSessionAvatarInput(input);
          const result = await projectDiscussionService.open({
            projectId: id, agentId: input.agentId, providerId: input.providerId,
            title: input.title, prompt: input.prompt
          });
          return sendJson(response, result.created ? 201 : 200, result);
        }
      }

      const localStateMatch = path.match(/^\/projects\/([^/]+)\/local-state$/);
      if (localStateMatch && ["GET", "POST"].includes(request.method)) {
        const id = decodeURIComponent(localStateMatch[1]);
        await projectService.getProject(id);
        if (typeof projectLocalState !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Local directory management is unavailable.", 503);
        if (request.method === "POST") {
          const input = await readJson(request);
          if (!input || Object.keys(input).length) throw apiError("INVALID_PROJECT_COMMAND", "Repair accepts no directory overrides.", 400);
        }
        return sendJson(response, 200, await projectLocalState(id, { repair: request.method === "POST" }));
      }

      const projectMatch = path.match(/^\/projects\/([^/]+)$/);
      if (projectMatch) {
        const id = decodeURIComponent(projectMatch[1]);
        if (request.method === "GET") {
          return sendJson(response, 200, await projectService.getProject(id));
        }
        if (request.method === "PATCH") {
          const current = await projectService.getProject(id);
          const input = await readJson(request);
          let automation;
          if (Object.hasOwn(input, "sessionAutomation")) {
            desktopUserIdentity(request);
            automation = validateSessionAutomation(input.sessionAutomation);
            delete input.sessionAutomation;
          }
          if (input.name === current.name) delete input.name;
          if (Object.prototype.hasOwnProperty.call(input, "name")) {
            validateEntityName(input.name, "name", "Project");
          }
          validateProjectInput(input, "update");
          if (Object.prototype.hasOwnProperty.call(input, "avatarPath")) {
            const sourcePath = typeof input.avatarPath === "string" ? input.avatarPath.trim() : "";
            if (sourcePath) {
              input.avatarPath = await saveProjectAvatarFile(id, sourcePath, {
                environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
              });
            } else {
              await clearProjectAvatarFile(id, {
                environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
              });
              input.avatarPath = null;
            }
          }
          return sendJson(response, 200, await projectService.updateProject(id, input, automation));
        }
        if (request.method === "DELETE") {
          await clearProjectAvatarFile(id, {
            environmentName: normalizeEnvironment(process.env.CORPTIE_ENV)
          });
          await projectService.deleteProject(id);
          return sendJson(response, 200, { ok: true });
        }
      }

      const projectWorkerSessionsMatch = path.match(/^\/projects\/([^/]+)\/worker-sessions$/);
      if (request.method === "GET" && projectWorkerSessionsMatch) {
        const id = decodeURIComponent(projectWorkerSessionsMatch[1]);
        const page = await projectService.store.readEntityWorkerSessionPage({
          projectId: id,
          includeCompleted: url.searchParams.get("includeCompleted") !== "false",
          limit: url.searchParams.get("limit"),
          cursor: decodeTaskCursor(url.searchParams.get("cursor"))
        });
        return sendJson(response, 200, {
          workerSessions: page.items,
          hasMore: page.hasMore,
          nextCursor: encodeTaskCursor(page.nextCursor)
        });
      }

      // ---- Task ----
      if (request.method === "GET" && path === "/worker-sessions") {
        const page = await projectService.store.readEntityWorkerSessionPage({
          includeCompleted: url.searchParams.get("includeCompleted") !== "false",
          limit: url.searchParams.get("limit"),
          cursor: decodeTaskCursor(url.searchParams.get("cursor"))
        });
        return sendJson(response, 200, {
          workerSessions: page.items,
          hasMore: page.hasMore,
          nextCursor: encodeTaskCursor(page.nextCursor)
        });
      }
      const hierarchyMatch = path.match(/^\/projects\/([^/]+)\/worker-session-hierarchy$/);
      const sessionHierarchyMatch = path.match(/^\/projects\/([^/]+)\/session-hierarchy$/);
      if (request.method === 'GET' && sessionHierarchyMatch) {
        return sendJson(response, 200, await projectService.store.readOwnedSessionHierarchyPage(
          decodeURIComponent(sessionHierarchyMatch[1]), [...url.searchParams]));
      }
      const integrationMatch = path.match(/^\/worker-sessions\/([^/]+)\/integration-(snapshots|acceptance)$/);
      const userApprovalMatch = path.match(/^\/worker-sessions\/([^/]+)\/integration-acceptance-(intents|confirmations)$/);
      if (userApprovalMatch && request.method === "POST") {
        // These product routes intentionally never accept an Agent-reported actor.
        if (headerText(request,"origin") || hasSessionRequestHeaders(request)) throw apiError("DIRECT_USER_INTENT_REQUIRED","Use the native user acceptance action.",403);
        const id=decodeURIComponent(userApprovalMatch[1]), input=await readJson(request);
        const service=projectService.integrationAcceptance;
        const result=userApprovalMatch[2]==="intents"
          ? await service.prepareUserApproval(id,input,localMacUserActor())
          : await service.confirmUserApproval(id,input,localMacUserActor());
        return sendJson(response,200,result);
      }
      if (integrationMatch) {
        const id=decodeURIComponent(integrationMatch[1]);
        if(request.method==="GET" && integrationMatch[2]==="acceptance") return sendJson(response,200,await projectService.integrationAcceptance.readStatus(id));
        if(request.method==="POST" && integrationMatch[2]==="snapshots") return sendJson(response,201,await projectService.integrationAcceptance.captureSnapshot(id,await readJson(request)));
      }
      if (request.method === "GET" && hierarchyMatch) {
        return sendJson(response, 200, await projectService.store.readEntityWorkerSessionHierarchyPage(decodeURIComponent(hierarchyMatch[1]), [...url.searchParams]));
      }
      if (desktopOperation && ["GET", "POST"].includes(request.method)) {
        desktopUserIdentity(request);
        const id = decodeURIComponent(desktopOperation[1]);
        const receipt = await projectService.store.readDesktopCreationOperation(id);
        if (!receipt) throw apiError("CREATION_NOT_FOUND", "未找到本机的创建记录。", 404);
        const input = request.method === "POST" ? await readJson(request) : null;
        if (input?.action === "discard") {
          rejectUnknownFields(input, new Set(["action", "projectId", "startupOperationId", "reservedSessionId"]));
          const { projectId, startupOperationId, reservedSessionId } = receipt;
          if (!startupOperationId || !reservedSessionId || input.projectId !== projectId || input.startupOperationId !== startupOperationId
              || (input.reservedSessionId ?? null) !== reservedSessionId || (!receipt.canDiscard && !receipt.deletionStatus)) {
            throw apiError("TASK_DELETE_SCOPE_INVALID", "启动状态已变化，请重新检查会话。", 409);
          }
          const result = await deleteFailedStartupSession(reservedSessionId, localMacUserActor(),
            { workerSessionId: id, projectId, startupOperationId });
          return sendJson(response, 200, { workerSessionId: id, projectId, startupOperationId, reservedSessionId, deleted: result.deleted });
        }
        if (input) {
          rejectUnknownFields(input, new Set(["action", "projectId", "startupOperationId"]));
          if (input.action !== "retry" || input.projectId !== receipt.projectId || !input.startupOperationId) {
            throw apiError("START_REFERENCE_INVALID", "无法确认原启动操作。", 409);
          }
        }
        if (receipt.deletionStatus || !receipt.startupOperationId || receipt.startupOperationId.startsWith("execution-space:")) {
          return sendJson(response, 200, { ...receipt, status: receipt.deletionStatus ?? receipt.status, canRetry: false });
        }
        const startup = await sessionStartupRecovery({ workerSessionId: id, sourceSessionId: DESKTOP_TASK_CREATOR,
          startupOperationId: input?.startupOperationId }, Boolean(input));
        const current = input ? await projectService.store.readDesktopCreationOperation(id) : receipt;
        return sendJson(response, 200, { ...startup, reservedSessionId: current.reservedSessionId,
          canDiscard: current.canDiscard && startup.startupOperationId === current.startupOperationId });
      }
      if (request.method === "POST" && (path === "/worker-sessions" || desktopCreate)) {
        const identity = desktopCreate ? desktopUserIdentity(request) : null;
        const timing = beginWorkerSessionTiming("workerSession.create");
        let phaseStartedAt = performance.now();
        const input = await readJson(request);
        timing.workerSessionId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : null;
        timing.phases.requestParseMs = roundedMilliseconds(performance.now() - phaseStartedAt);
        phaseStartedAt = performance.now();
        const authenticatedSourceSessionId = boundedHeaderText(request, "x-corptie-logical-session-id") || null;
        const sourceSessionId = desktopCreate ? DESKTOP_TASK_CREATOR : input.sourceSessionId ?? authenticatedSourceSessionId;
        if (desktopCreate ? (input.sourceSessionId != null || authenticatedSourceSessionId != null)
          : sourceSessionId !== authenticatedSourceSessionId) {
          throw apiError("SOURCE_SESSION_ACTOR_MISMATCH", "Worker session creation source does not match the authenticated Session.", 403);
        }
        const idempotencyKey = input.idempotencyKey ?? input.id;
        const { providerId, sourceSessionId: _sourceSessionId,
          model, reasoningLevel, permissions, initialMessage,
          idempotencyKey: _idempotencyKey, ...taskInput } = input;
        if (permissions !== undefined && (!desktopCreate || !validPermissions(permissions))) {
          throw apiError("INVALID_TASK_CREATION", "Invalid Session permissions.", 400);
        }
        if (initialMessage !== undefined && (!identity || !sessionAPI))
          throw apiError("CAPABILITY_UNSUPPORTED", "此入口无法提交首条消息。", 403);
        const submit = initialMessage === undefined ? null :
          sessionAPI.prepareCreationMessage(identity, input, () => identity);
        const created = await createAndStartWorkerSession({
          submit, initialMessage,
          settings: readSettings,
          defaultProviderId: defaultSessionProviderId,
          projectService,
          startProjectSession,
          taskInput: validateWorkerSessionInput(desktopCreate ? await resolveCreationParent(projectService.store, taskInput) : taskInput),
          creationOrigin: desktopCreate ? { originType: "direct_user", operationId: idempotencyKey } : {
            originType: "session",
            creatorSessionId: sourceSessionId,
            operationId: idempotencyKey
          },
          sourceSessionId,
          providerId,
          model,
          reasoningLevel: initialMessage?.reasoningLevel ?? reasoningLevel,
          serviceTier: initialMessage?.serviceTier,
          permissions,
          idempotencyKey
        });
        const presented = await presentWorkerSessionWithOrigin(projectService, created.task);
        timing.workerSessionId = presented.id;
        timing.phases.validateAndPersistMs = roundedMilliseconds(performance.now() - phaseStartedAt);
        const result = sendJson(response, created.idempotentReplay ? 200 : 201, {
          ...presented,
          session: created.session,
          start: created.start,
          idempotentReplay: created.idempotentReplay
        });
        finishWorkerSessionTiming("succeeded");
        return result;
      }

      const workerSessionMatch = path.match(/^\/worker-sessions\/([^/]+)$/);
      const workerSessionArchiveMatch = path.match(/^\/worker-sessions\/([^/]+)\/archive$/);
      if (workerSessionArchiveMatch && request.method === "POST") {
        const id = decodeURIComponent(workerSessionArchiveMatch[1]);
        const input = await readJson(request);
        if (typeof setWorkerSessionArchived !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Task archive is unavailable.", 503);
        const expected = routeOwner && { historicalSessionId: routeOwner.historicalSessionId,
          logicalSessionId:routeOwner.logicalSessionId, routingVersion:routeOwner.routingVersion };
        const task = await setWorkerSessionArchived(id, input.archived, expected);
        projectService.emit("WorkerSessionChanged", task, input.archived ? "archived" : "unarchived");
        return sendJson(response, 200, await presentWorkerSessionWithOrigin(projectService, task));
      }
      if (workerSessionMatch) {
        const id = decodeURIComponent(workerSessionMatch[1]);
        if (request.method === "GET") {
          return sendJson(response, 200, await presentWorkerSessionWithOrigin(projectService, await projectService.getWorkerSession(id)));
        }
        if (request.method === "PATCH") {
          const input = await readJson(request);
          if (Object.prototype.hasOwnProperty.call(input, "title")) {
            validateEntityName(input.title, "title", "Task");
          }
          if (input.lifecycleState === "done") {
            if (!childDeliveryApprovalService) throw apiError("CAPABILITY_UNAVAILABLE", "Child delivery approval is unavailable.", 503);
            await childDeliveryApprovalService.rejectNonDirectAttempt(id, { callSurface: "macos_task_patch" });
          }
          return sendJson(
            response,
            200,
            await presentWorkerSessionWithOrigin(projectService, await projectService.updateWorkerSession(id, input))
          );
        }
        if (request.method === "DELETE") {
          if (typeof deleteWorkerSessionSafely !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Safe Task deletion is unavailable.", 503);
          const input = await readJson(request);
          validateDeletionOptions(input);
          return sendJson(response, 202, await deleteWorkerSessionSafely(id, input, localMacUserActor()));
        }
      }

      const taskDeletionOperationMatch = path.match(/^\/worker-session-deletion-operations\/([^/]+)$/);
      if (request.method === "GET" && taskDeletionOperationMatch) {
        if (typeof getWorkerSessionDeletionOperation !== "function") {
          throw apiError("CAPABILITY_UNAVAILABLE", "Task deletion operation status is unavailable.", 503);
        }
        return sendJson(response, 200, {
          operation: await getWorkerSessionDeletionOperation(decodeURIComponent(taskDeletionOperationMatch[1]))
        });
      }

      const workerSessionRestartMatch = path.match(/^\/worker-sessions\/([^/]+)\/restart$/);
      if (request.method === "POST" && workerSessionRestartMatch) {
        if (typeof restartWorkerSession !== "function") {
          throw apiError("CAPABILITY_UNAVAILABLE", "Task restart is unavailable.", 503);
        }
        const id = decodeURIComponent(workerSessionRestartMatch[1]);
        const input = await readJson(request);
        const unknown = Object.keys(input).filter((field) => field !== "idempotencyKey");
        if (unknown.length > 0) {
          throw apiError("TASK_RESTART_UNKNOWN_FIELD", "Task restart request contains unknown fields.", 400);
        }
        const result = await restartWorkerSession(id, {
          source: "task-http",
          idempotencyKey: String(input.idempotencyKey ?? `task-restart:${randomUUID()}`).trim()
        });
        return sendJson(response, result?.status === "waitingForTurn" ? 202 : 200, result);
      }

      const workerSessionSnapshotsMatch = path.match(/^\/worker-sessions\/([^/]+)\/snapshots$/);
      if (request.method === "GET" && workerSessionSnapshotsMatch) {
        const id = decodeURIComponent(workerSessionSnapshotsMatch[1]);
        return sendJson(response, 200, { snapshots: await projectService.listWorkerSessionSnapshots(id) });
      }

      const workerSessionRevisionsMatch = path.match(/^\/worker-sessions\/([^/]+)\/revisions$/);
      if (request.method === "POST" && workerSessionRevisionsMatch) {
        const id = decodeURIComponent(workerSessionRevisionsMatch[1]);
        const result = await projectService.reviseWorkerSession(id, await readJson(request));
        return sendJson(response, 201, {
          workerSession: await presentWorkerSessionWithOrigin(projectService, result.workerSession),
          snapshot: result.snapshot
        });
      }

      const taskDeletionMatch = path.match(/^\/worker-sessions\/([^/]+)\/deletion$/);
      if (request.method === "GET" && taskDeletionMatch) {
        if (typeof inspectWorkerSessionDeletion !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Task deletion inspection is unavailable.", 503);
        return sendJson(response, 200, await inspectWorkerSessionDeletion(
          decodeURIComponent(taskDeletionMatch[1]), deletionActor(routeOwner)
        ));
      }

      const deleteWorkerSessionMatch = path.match(/^\/worker-sessions\/([^/]+)\/actions\/delete$/);
      if (request.method === "POST" && deleteWorkerSessionMatch) {
        if (typeof deleteWorkerSessionSafely !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Safe Task deletion is unavailable.", 503);
        const input = await readJson(request);
        if (routeOwner && input && (Object.hasOwn(input, "expectedWorkerSessionId") || Object.hasOwn(input, "expectedProjectId"))) {
          if (input.expectedWorkerSessionId !== routeOwner.workerSessionId || input.expectedProjectId !== routeOwner.projectId)
            throw apiError("TASK_DELETE_SCOPE_INVALID", "删除目标已变更，请重新检查。", 409);
          delete input.expectedWorkerSessionId;
          delete input.expectedProjectId;
        }
        validateDeletionOptions(input);
        return sendJson(response, 202, await deleteWorkerSessionSafely(
          decodeURIComponent(deleteWorkerSessionMatch[1]), input, deletionActor(routeOwner)
        ));
      }

      const acceptanceAssessmentMatch = path.match(/^\/worker-sessions\/([^/]+)\/acceptance-assessment$/);
      if (request.method === "PUT" && acceptanceAssessmentMatch) {
        const id = decodeURIComponent(acceptanceAssessmentMatch[1]);
        const input = await readJson(request);
        return sendJson(
          response,
          200,
          await presentWorkerSessionWithScheduledWake(projectService, await projectService.recordAcceptanceAssessment(id, input))
        );
      }

      if(await handleChildTaskDeliveryHttp({request,response,url,service:projectService.childTaskDeliveryService,
        completion:childDeliveryApprovalService,actor:localMacUserActor(),revalidate:()=>{},readJson,sendJson})) return;
      const completionAuditMatch = path.match(/^\/worker-sessions\/([^/]+)\/completion-audit$/);
      if (request.method === "GET" && completionAuditMatch) {
        if (!childDeliveryApprovalService) throw apiError("CAPABILITY_UNAVAILABLE", "Task completion audit is unavailable.", 503);
        return sendJson(response, 200, {
          operations: await childDeliveryApprovalService.listAudit(
            decodeURIComponent(completionAuditMatch[1]), url.searchParams.get("limit")
          )
        });
      }

      const completionOperationMatch = path.match(/^\/worker-session-completion-operations\/([^/]+)$/);
      if (request.method === "GET" && completionOperationMatch) {
        if (!childDeliveryApprovalService) throw apiError("CAPABILITY_UNAVAILABLE", "Task completion audit is unavailable.", 503);
        return sendJson(response, 200, {
          operation: await childDeliveryApprovalService.getAuditOperation(
            decodeURIComponent(completionOperationMatch[1])
          )
        });
      }

      const executionRestoreMatch = path.match(/^\/worker-sessions\/([^/]+)\/actions\/restore$/);
      if (request.method === "POST" && executionRestoreMatch) {
        if (typeof restoreWorkerSessionExecution !== "function") {
          throw apiError("CAPABILITY_UNAVAILABLE", "Task recovery is unavailable.", 503);
        }
        const id = decodeURIComponent(executionRestoreMatch[1]);
        const { task, ...result } = await restoreWorkerSessionExecution(id);
        return sendJson(response, 200, {
          ...result,
          workerSession: await presentWorkerSessionWithScheduledWake(projectService, task)
        });
      }

      const taskWorktreeMatch = path.match(/^\/worker-sessions\/([^/]+)\/worktree$/);
      if (taskWorktreeMatch) {
        const id = decodeURIComponent(taskWorktreeMatch[1]);
        if (request.method === "GET") {
          if (typeof inspectWorkerSessionWorktree !== "function") {
            throw apiError("CAPABILITY_UNAVAILABLE", "Worktree inspection is unavailable.", 503);
          }
          return sendJson(response, 200, await inspectWorkerSessionWorktree(id));
        }
      }

      const reclaimWorktreeMatch = path.match(/^\/worker-sessions\/([^/]+)\/worktree\/reclaim$/);
      if (request.method === "POST" && reclaimWorktreeMatch) {
        if (typeof reclaimWorkerSessionWorktree !== "function") {
          throw apiError("CAPABILITY_UNAVAILABLE", "Worktree reclamation is unavailable.", 503);
        }
        const id = decodeURIComponent(reclaimWorktreeMatch[1]);
        return sendJson(response, 200, await reclaimWorkerSessionWorktree(id));
      }

      const acceptanceRejectionMatch = path.match(/^\/worker-sessions\/([^/]+)\/reject-acceptance$/);
      if (request.method === "POST" && acceptanceRejectionMatch) {
        const id = decodeURIComponent(acceptanceRejectionMatch[1]);
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["rejected"]));
        return sendJson(
          response,
          200,
          await presentWorkerSessionWithScheduledWake(projectService, await projectService.rejectWorkerSessionAcceptance(id, input))
        );
      }

      const taskSessionsMatch = path.match(/^\/worker-sessions\/([^/]+)\/sessions$/);
      if (request.method === "GET" && taskSessionsMatch) {
        const id = decodeURIComponent(taskSessionsMatch[1]);
        return sendJson(response, 200, { sessions: await projectService.store.listSessionsByWorkerSession(id) });
      }

      const workerSessionRecoveryMatch = desktopRecovery ?? path.match(/^\/worker-sessions\/([^/]+)\/startup-recovery$/);
      if (workerSessionRecoveryMatch && ["GET", "POST"].includes(request.method)) {
        if (!sessionStartupRecovery) throw apiError("CAPABILITY_UNAVAILABLE", "Startup recovery is unavailable.", 503);
        if (desktopRecovery) desktopUserIdentity(request);
        const sourceSessionId = desktopRecovery || ownerRoute
          ? DESKTOP_TASK_CREATOR : boundedHeaderText(request, "x-corptie-logical-session-id");
        const input = request.method === "POST" ? await readJson(request) : {};
        rejectUnknownFields(input, new Set(["startupOperationId"]));
        return sendJson(response, 200, await sessionStartupRecovery({ workerSessionId: decodeURIComponent(workerSessionRecoveryMatch[1]),
          sourceSessionId, ...input }, request.method === "POST"));
      }
      const workerSessionStartMatch = path.match(/^\/worker-sessions\/([^/]+)\/start$/);
      if (request.method === "POST" && workerSessionStartMatch) {
        if (typeof startProjectSession !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Authoritative Project Session startup is unavailable.", 503);
        const workerSessionId = decodeURIComponent(workerSessionStartMatch[1]);
        const input = await readJson(request);
        const allowed = new Set([
          "workerSessionId", "assigneeAgentId", "providerId", "title",
          "idempotencyKey", "sourceSessionId", "dispatchInitialTurn", "initialPrompt",
          "model", "reasoningLevel"
        ]);
        const unknown = Object.keys(input).filter((field) => !allowed.has(field));
        if (unknown.length > 0) {
          throw apiError("UNKNOWN_START_FIELD", `Unknown Project Session start field: ${unknown.sort().join(", ")}.`, 400);
        }
        const authenticatedSourceSessionId = boundedHeaderText(request, "x-corptie-logical-session-id") || null;
        if (input.workerSessionId !== workerSessionId) {
          throw apiError("TASK_REFERENCE_MISMATCH", "Project Session command Task does not match the HTTP resource.", 409);
        }
        if (input.sourceSessionId !== authenticatedSourceSessionId) {
          throw apiError("SOURCE_SESSION_ACTOR_MISMATCH", "Project Session command source does not match the authenticated Session.", 403);
        }
        const startup = await startProjectSession(input);
        if (startup.status !== "ready" || !startup.session || !startup.receipt) {
          throw apiError("START_NOT_READY", "Project Session startup did not produce a ready receipt.", 409);
        }
        return sendJson(response, startup.idempotentReplay ? 200 : 201, {
          session: startup.session,
          start: {
            status: startup.status,
            idempotentReplay: startup.idempotentReplay,
            receipt: startup.receipt
          }
        });
      }

      const workerSessionStartupMatch = path.match(/^\/worker-sessions\/([^/]+)\/startup\/([^/]+)$/);
      if (request.method === "GET" && workerSessionStartupMatch) {
        if (typeof getWorkerSessionStartup !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Authoritative Project Session startup is unavailable.", 503);
        return sendJson(response, 200, await getWorkerSessionStartup({
          workerSessionId: decodeURIComponent(workerSessionStartupMatch[1]),
          startupOperationId: decodeURIComponent(workerSessionStartupMatch[2])
        }));
      }

      const sessionStartupMatch = path.match(/^\/sessions\/([^/]+)\/startup-binding$/);
      if (request.method === "GET" && sessionStartupMatch) {
        if (typeof getSessionStartupBinding !== "function") throw apiError("CAPABILITY_UNAVAILABLE", "Authoritative Project Session startup is unavailable.", 503);
        return sendJson(response, 200, await getSessionStartupBinding(decodeURIComponent(sessionStartupMatch[1])));
      }

      const dependencyMatch = path.match(/^\/worker-sessions\/([^/]+)\/dependencies$/);
      if (dependencyMatch) {
        const id = decodeURIComponent(dependencyMatch[1]);
        if (request.method === "GET") {
          return sendJson(response, 200, { dependencies: await projectService.listDependencies(id) });
        }
        if (request.method === "POST") {
          const input = await readJson(request);
          await projectService.addDependency(id, input.targetWorkerSessionId, input.type);
          return sendJson(response, 201, { ok: true });
        }
      }

      // ---- Session（执行：真正启动模型 + 绑定 task + agent，1:1；换 Agent/重来时先提炼旧记忆）----
      if (request.method === "POST" && path === "/sessions") {
        const timing = beginWorkerSessionTiming("workerSession.execute");
        let phaseStartedAt = performance.now();
        const input = await readJson(request);
        timing.phases.requestParseMs = roundedMilliseconds(performance.now() - phaseStartedAt);
        rejectSessionAvatarInput(input);
        const forbiddenStartFields = [
          "workerSessionId", "taskId", "agentId", "requestedAgentId", "assigneeAgentId",
          "idempotencyKey", "sourceSessionId"
        ].filter((field) => Object.hasOwn(input, field));
        if (forbiddenStartFields.length > 0) {
          throw apiError(
            "UNKNOWN_START_FIELD",
            `Worker Sessions must use POST /worker-sessions/:workerSessionId/start; unsupported Session field: ${forbiddenStartFields.sort().join(", ")}.`,
            400
          );
        }
        activeWorkerSessionTiming = null;
        if (typeof createSession !== "function") {
          throw apiError("INTERNAL", "createSession is not configured.", 500);
        }
        const session = await createSession(input);
        return sendJson(response, 201, { session });
      }

      // ---- Memory ----
      if (request.method === "GET" && path === "/memory-extraction-jobs") {
        const jobs = await hubService.store.readUserMemoryJobs();
        return sendJson(response, 200, { jobs });
      }
      if (request.method === "GET" && path === "/memories") {
        if (url.searchParams.has("sourceSessionId") || url.searchParams.has("sourceItemId")) {
          const id = url.searchParams.get("sourceSessionId");
          const sourceItemId = url.searchParams.get("sourceItemId");
          if (!id || !sourceItemId?.trim() || sourceItemId.length > 512) throw apiError("INVALID_INPUT", "Both source IDs are required.", 400);
          const page = await hubService.store.readSourceMemoryPage({ sourceSessionId: id, sourceItemId,
            limit: url.searchParams.get("limit"), cursor: decodeMemoryCursor(url.searchParams.get("cursor")) });
          return sendJson(response, 200, { memories: page.items.map(presentMemory), hasMore: page.hasMore,
            nextCursor: encodeMemoryCursor(page.nextCursor) });
        }
        const ownerType = url.searchParams.get("ownerType");
        const ownerId = url.searchParams.get("ownerId");
        const global = url.searchParams.get("global") === "true";
        if ((!ownerType || !ownerId) && !global) {
          throw apiError("INVALID_INPUT", "ownerType and ownerId are required.", 400);
        }
        const includeRevoked = url.searchParams.get("includeRevoked") === "true";
        const query = String(url.searchParams.get("query") ?? "").trim().toLocaleLowerCase();
        const filters = {
          kind: url.searchParams.get("kind"),
          status: url.searchParams.get("status"),
          sourceType: url.searchParams.get("sourceType"),
          trustLevel: url.searchParams.get("trustLevel")
        };
        const page = await hubService.store.readUserMemoryPage({
          global,
          ...(global ? {} : { ownerType, ownerId }),
          includeRevoked,
          query,
          primaryTopic: url.searchParams.get("primaryTopic"),
          deliveryMode: url.searchParams.get("deliveryMode"),
          appliesTo: url.searchParams.get("appliesTo"),
          ...filters,
          limit: url.searchParams.get("limit"),
          cursor: decodeMemoryCursor(url.searchParams.get("cursor"))
        });
        return sendJson(response, 200, {
          memories: page.items.map(presentMemory),
          hasMore: page.hasMore,
          nextCursor: encodeMemoryCursor(page.nextCursor)
        });
      }
      if (request.method === "POST" && path === "/memories/consolidate") {
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["memoryIds", "content"]));
        const result = await memoryLifecycleService.consolidate({
          memoryIds: input.memoryIds, content: input.content, actorId: "user:local-macos"
        });
        return sendJson(response, 201, { memory: presentMemory(result.memory), audit: result.audit });
      }
      const memoryMatch = path.match(/^\/memories\/([^/]+)$/);
      if (request.method === "GET" && memoryMatch) {
        const detail = await hubService.store.readUserMemoryDetail(decodeURIComponent(memoryMatch[1]));
        return sendJson(response, 200, { memory: presentMemory(detail.memory), audit: detail.audit });
      }
      if (request.method === "PATCH" && memoryMatch) {
        const memory = await knowledgeCommand(hubService.store, "updateUserMemoryRecord",
          [decodeURIComponent(memoryMatch[1]), await readJson(request)]);
        return sendJson(response, 200, { memory: presentMemory(memory) });
      }
      const revokeMatch = path.match(/^\/memories\/([^/]+)\/revoke$/);
      const restoreMatch = path.match(/^\/memories\/([^/]+)\/restore$/);
      if (request.method === "POST" && (revokeMatch || restoreMatch)) {
        const action = revokeMatch ? "revoke" : "restore";
        const result = await knowledgeCommand(hubService.store, "setUserMemoryRevoked",
          [decodeURIComponent((revokeMatch || restoreMatch)[1]), action, await readJson(request)]);
        return sendJson(response, 200, { memory: presentMemory(result.memory),
          [action === "revoke" ? "alreadyRevoked" : "alreadyActive"]: result.already });
      }
      const reviewMatch = path.match(/^\/memories\/([^/]+)\/(confirm|reject)$/);
      if (request.method === "POST" && reviewMatch) {
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["content", "expectedVersion", "reason"]));
        const updated = await knowledgeCommand(hubService.store, "reviewUserMemoryRecord", [decodeURIComponent(reviewMatch[1]), {
          action: reviewMatch[2], content: input.content,
          expectedVersion: input.expectedVersion, reason: input.reason
        }]);
        return sendJson(response, 200, { memory: presentMemory(updated) });
      }
      if (request.method === "GET" && path === "/memory-audit") {
        return sendJson(response, 200, {
          audit: await hubService.store.readUserMemoryAudit({ memoryId: url.searchParams.get("memoryId") })
        });
      }
      const rollbackMatch = path.match(/^\/memory-audit\/([^/]+)\/rollback$/);
      if (request.method === "POST" && rollbackMatch) {
        const restored = await knowledgeCommand(hubService.store, "rollbackUserMemoryAudit", [decodeURIComponent(rollbackMatch[1])]);
        if (!restored) throw apiError("MEMORY_AUDIT_NOT_ROLLBACKABLE", "Memory audit cannot be rolled back.", 409);
        return sendJson(response, 200, { memory: presentMemory(restored) });
      }
      if (request.method === "GET" && path === "/memory-recall-audit") {
        const requestedLimit = Number(url.searchParams.get("limit"));
        const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
          ? Math.min(requestedLimit, 200) : 200;
        return sendJson(response, 200, {
          recalls: await hubService.store.readMemoryRecallAuditPage({
            sessionId: url.searchParams.get("sessionId"),
            memoryId: url.searchParams.get("memoryId"), limit
          })
        });
      }
      if (request.method === "GET" && path === "/memory-hit") {
        const sessionId = url.searchParams.get("sessionId");
        if (!sessionId) throw apiError("INVALID_INPUT", "sessionId is required.", 400);
        return sendJson(response, 200, {
          hits: await hubService.store.readSessionMemoryHitSnapshot(sessionId)
        });
      }
      if (request.method === "GET" && path === "/memory-recall") {
        if (!memoryRecallService) throw apiError("MEMORY_RECALL_UNAVAILABLE", "Memory recall is unavailable.", 503);
        const scope = {
          sessionId: url.searchParams.get("sessionId") ?? null,
          agentId: url.searchParams.get("agentId") ?? null,
          projectId: url.searchParams.get("projectId") ?? null,
          workerSessionId: url.searchParams.get("workerSessionId") ?? null
        };
        await hubService.store.validateUserMemoryRecall(scope);
        const phase = url.searchParams.get("phase") === "startup" ? "startup" : "explicit";
        const recall = phase === "startup"
          ? await memoryRecallService.startup(scope, { intent: url.searchParams.get("intent") ?? "" })
          : await memoryRecallService.explicitSearch(url.searchParams.get("intent") ?? "", scope, {
            deepRecall: url.searchParams.get("deep") === "true"
          });
        const { memories, ...diagnostics } = recall;
        return sendJson(response, 200, { recall: diagnostics, memories: memories.map(presentMemory) });
      }
      // 手动记录记忆（source_type=user）：走字段校验，防 owner_id=null 撞 NOT NULL。
      // 注：记忆写入本身 = 乐观应用（safe，不需审批卡）；晋升 Skill 另走 guard high（见 03 §15.3）。
      if (request.method === "POST" && path === "/memories") {
        const input = await readJson(request);
        const memory = await knowledgeCommand(hubService.store, "createUserMemoryRecord", [input]);
        return sendJson(response, 201, memory);
      }
      // Explicit historical backfill is scoped to one Session and one bounded page.
      if (request.method === "POST" && path === "/memories/backfill") {
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["sessionId", "projectId", "workerSessionId", "agentId", "afterSequence", "maxEvents"]));
        const sessionId = String(input.sessionId ?? "").trim();
        if (!sessionId) throw apiError("INVALID_INPUT", "sessionId is required.", 400);
        const result = await memoryExtractor.backfillSession(sessionId, {
          projectId: input.projectId,
          workerSessionId: input.workerSessionId,
          agentId: input.agentId
        }, { afterSequence: input.afterSequence ?? null, maxEvents: input.maxEvents ?? 500 });
        return sendJson(response, 200, {
          scannedEvents: result.scannedEvents,
          nextSequence: result.nextSequence,
          hasMore: result.hasMore,
          createdCount: result.memories.length
        });
      }
      if (request.method === "POST" && path === "/memories/extract") {
        const input = await readJson(request);
        rejectUnknownFields(input, new Set(["sessionId", "projectId", "workerSessionId", "agentId"]));
        const sessionId = String(input.sessionId ?? "").trim();
        if (!sessionId) throw apiError("INVALID_INPUT", "sessionId is required.", 400);
        const memories = await memoryExtractor.extractFromSession(sessionId, {
          projectId: input.projectId,
          workerSessionId: input.workerSessionId,
          agentId: input.agentId
        });
        return sendJson(response, 201, { memories });
      }

      // ---- hub search ----
      if (request.method === "GET" && path === "/hub/search") {
        const intent = url.searchParams.get("intent") ?? "";
        const scope = {
          projectId: url.searchParams.get("projectId") ?? undefined,
          workerSessionId: url.searchParams.get("workerSessionId") ?? undefined,
          agentId: url.searchParams.get("agentId") ?? undefined,
          sessionId: url.searchParams.get("sessionId") ?? undefined
        };
        return sendJson(response, 200, await hubService.search(intent, scope));
      }

      // ---- 协作路由 ----
      if (request.method === "GET" && path === "/collaboration/route") {
        const capabilities = (url.searchParams.get("capabilities") ?? "").split(",").filter(Boolean);
        const projectTags = (url.searchParams.get("projectTags") ?? "").split(",").filter(Boolean);
        const ranked = await router.route({ requiredCapabilities: capabilities, projectTags });
        return sendJson(response, 200, { candidates: ranked });
      }

      throw apiError("NOT_FOUND", "Entity endpoint not found.", 404);
    })
    .catch((error) => {
      logError("entity.http", error);
      finishWorkerSessionTiming("failed", error);
      finishFormAssistTiming("failed", error);
      const code = error.code ?? "INTERNAL";
      sendJson(response, error.statusCode ?? statusForCode(code), {
        error: error.code ? safeApiErrorMessage(error) : "Entity operation failed.",
        code,
        ...(desktopCreate && error.creationRecovery && {
          workerSessionId: error.creationRecovery.workerSessionId, creationState: error.creationRecovery.status
        }),
        ...(typeof error.stage === "string" ? { stage: error.stage } : {}),
        ...(typeof error.workerSessionId === "string" ? { workerSessionId: error.workerSessionId } : {}),
        ...(typeof error.startupOperationId === "string" ? { startupOperationId: error.startupOperationId } : {}),
        ...(typeof error.field === "string" ? { field: error.field } : {}),
        ...(typeof error.expected === "string" ? { expected: error.expected } : {}),
        ...(error.received && typeof error.received === "object" ? { received: error.received } : {}),
        ...(Array.isArray(error.candidates) ? { candidates: error.candidates } : {}),
        ...(error.impact && typeof error.impact === "object" ? { impact: error.impact } : {}),
        ...(error.operation && typeof error.operation === "object" ? { operation: error.operation } : {}),
        ...(error.receipt && typeof error.receipt === "object" ? { receipt: error.receipt } : {}),
        ...(error.deletion && typeof error.deletion === "object" ? { deletion: error.deletion } : {})
      });
    });

  return true;
}

function requiredProviderId(input = {}) {
  const providerId = String(input.providerId ?? "").trim();
  if (!providerId) throw apiError("INVALID_INPUT", "providerId is required.", 400);
  return providerId;
}

function rejectSessionAvatarInput(input) {
  if (!Object.prototype.hasOwnProperty.call(input ?? {}, "avatarPath")) return;
  throw apiError(
    "SESSION_AVATAR_UNSUPPORTED",
    "Session 不支持独立头像；会话统一继承绑定 Agent 的头像。",
    400
  );
}

function statusForCode(code) {
  if (["PROJECT_NOT_FOUND", "TASK_NOT_FOUND", "SESSION_NOT_FOUND", "AGENT_NOT_FOUND", "SKILL_NOT_FOUND", "MEMORY_NOT_FOUND"].includes(code)) return 404;
  if (["INTERNAL", "SKILL_CLEANUP_FAILED", "SKILL_DATABASE_DELETE_FAILED"].includes(code)) return 500;
  if ([
    "SESSION_RESOURCE_BINDING_CHANGED", "CYCLE_DETECTED", "AGENT_HAS_RUNNING_SESSIONS", "SKILL_HAS_ACTIVE_SESSIONS", "ASSISTANT_WORKSPACE_CONFLICT",
    "ASSOCIATION_OUT_OF_SCOPE", "PROJECT_SCOPE_CONFLICT", "ASSOCIATION_INTEGRITY_ERROR",
    "IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_RESOURCE_GONE", "MEMORY_REVOKED", "MEMORY_AUDIT_NOT_ROLLBACKABLE",
    "MEMORY_REVIEW_CONFLICT", "MEMORY_VERSION_CONFLICT"
  ].includes(code)) return 409;
  if (["PLATFORM_ADMIN_REQUIRED", "AGENT_TOOL_FORBIDDEN", "SKILL_DELETE_CONFIRMATION_REQUIRED"].includes(code)) return 403;
  return 400;
}

export { validateMemoryInput } from "./memoryUserValidation.mjs";

const deletionOptions = new Set([
  "mode", "acknowledgeDataLoss", "deleteWorktree", "artifactDisposition",
  "stopRunning", "cancelStartup", "selection", "cancelIntegration", "idempotencyKey"
]);

function validateDeletionOptions(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !deletionOptions.has(key))) {
    throw apiError("INVALID_INPUT", "删除请求格式不受支持，请升级客户端后重试。", 400);
  }
  if (!validDeletionSelection(input.selection)) throw apiError("INVALID_INPUT", "缺少确认的会话范围。", 400);
}

function rejectUnknownFields(input, allowed) {
  for (const field of Object.keys(input ?? {})) {
    if (!allowed.has(field)) throw apiError("INVALID_INPUT", `Unknown field "${field}".`, 400);
  }
}

function apiError(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function localMacUserActor() {
  return { type: "user", id: "user:local-macos" };
}

function deletionActor(owner) {
  if (!owner) return localMacUserActor();
  if (!owner.historicalSessionId || !owner.projectId || !owner.logicalSessionId)
    throw apiError("TASK_DELETE_SCOPE_INVALID", "无法确认所选会话的归属。", 409);
  return { ...localMacUserActor(), selectedSessionId: owner.historicalSessionId,
    selectedLogicalSessionId: owner.logicalSessionId, selectedProjectId: owner.projectId };
}

function headerText(request, name) {
  const value = request.headers?.[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function boundedHeaderText(request, name, maxLength = 200) {
  const value = headerText(request, name);
  if (name === "x-corptie-logical-session-id" && isDirectTaskCreator(value)) {
    throw apiError("SOURCE_SESSION_ACTOR_MISMATCH", "Expected a Session identity.", 403);
  }
  if (value && value.length > maxLength) {
    throw apiError("INVALID_INPUT", `${name} must not exceed ${maxLength} characters.`, 400);
  }
  return value;
}

function agentCreationRequestHash(agentInput, skillIds) {
  const canonical = {
    name: agentInput.name,
    description: String(agentInput.description ?? ""),
    systemPrompt: String(agentInput.systemPrompt ?? ""),
    capabilities: agentInput.capabilities.map(String),
    skillIds: [...skillIds].sort(),
    workDir: typeof agentInput.workDir === "string" && agentInput.workDir.trim()
      ? agentInput.workDir.trim()
      : null
  };
  if (agentInput.avatarPath) canonical.avatarPath = agentInput.avatarPath;
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

// 辅助填写：限制 Agent 只输出文本、只读、不写文件、不产生会话。
function draftInstructions(fieldLabel) {
  return [
    ...(/title|name|名称|标题/i.test(fieldLabel) ? ["For a name or title use Chinese characters, English letters, ASCII digits, hyphens (-) and underscores (_) only. No leading digit, spaces or other punctuation."] : []),
    "You are Corptie's one-time form drafting helper, not the user's ordinary development Agent.",
    `You are helping fill a form field labelled "${fieldLabel}".`,
    "Return ONLY the text that should go into that field — no headings, no commentary, no markdown fences.",
    "Do not write files, modify Git, start services, or use collaboration, subagents, skills, or external uploads.",
    "You may read files in the working directory to gather context, but do not modify anything."
  ].join(" ");
}

function draftPrompt(fieldLabel, prompt) {
  return [
    `Fill in the form field "${fieldLabel}" based on the user's intent below.`,
    "Write concise, specific, production-quality content in the language the user used.",
    "If the field is an acceptance-criteria list, produce bullet points (one per line, leading dash).",
    "",
    "User intent:",
    prompt
  ].join("\n");
}

const FORM_DRAFT_SCHEMAS = Object.freeze({
  agent: Object.freeze({
    name: "Short Agent name: Chinese, English letters, digits, hyphens and underscores only; no leading digit or spaces",
    description: "Concise responsibility description",
    systemPrompt: "Detailed operating instructions for the Agent",
    capabilities: "Comma-separated capability tags"
  }),
  project: Object.freeze({
    name: "Short Project name: Chinese, English letters, digits, hyphens and underscores only; no leading digit or spaces",
    description: "Project scope and desired outcome",
    profile: 'Exactly one of "general", "software", "office", "data", or "design"',
    tags: "Comma-separated tags"
  }),
  workerSession: Object.freeze({
    title: "Short TaskSession title: Chinese, English letters, digits, hyphens and underscores only; no leading digit or spaces"
  })
});

function validateCurrentFormValues(value, schema) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw apiError("INVALID_INPUT", "currentValues must be an object of strings.", 400);
  }
  const allowed = new Set(Object.keys(schema));
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw apiError("INVALID_INPUT", `Unknown currentValues fields: ${unknown.join(", ")}.`, 400);
  }
  const normalized = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    if (typeof fieldValue !== "string") {
      throw apiError("INVALID_INPUT", `currentValues.${key} must be a string.`, 400);
    }
    normalized[key] = fieldValue;
  }
  return normalized;
}

function formDraftInstructions(formType, schema) {
  return [
    "You are Corptie's one-time structured form drafting helper, not the user's ordinary development Agent.",
    `You are filling a ${formType} creation form with exactly these JSON string fields: ${Object.keys(schema).join(", ")}.`,
    "Return ONLY one valid JSON object. Include every listed field exactly once, even when its value is an empty string.",
    "For names and titles, use only Chinese characters, uppercase or lowercase English letters, ASCII digits, hyphens (-) or underscores (_). Never start with a digit. No spaces, line breaks or other punctuation.",
    "Do not add fields, markdown fences, headings, commentary, or trailing text.",
    "Do not write files, modify Git, start services, or use collaboration, subagents, skills, or external uploads.",
    "You may read files in the working directory for context, but do not modify anything."
  ].join(" ");
}

function formDraftPrompt(formType, intent, currentValues, schema) {
  const fieldGuide = Object.entries(schema).map(([key, description]) => `- ${key}: ${description}`).join("\n");
  return [
    `Draft all fields for the Corptie ${formType} creation form.`,
    "Preserve useful non-empty current values unless the user's request clearly replaces or improves them.",
    "Names and titles may contain Chinese characters, English letters, ASCII digits, hyphens (-) and underscores (_) only, and cannot start with a digit. Replace a current name only if it violates this rule or the user's intent.",
    formType === "project"
      ? "Use the language of the user's request. Keep names concise and describe the ideal state as an evolving direction, not a completion checklist."
      : "Use the language of the user's request. Keep names concise and specific.",
    "",
    "Field contract:",
    fieldGuide,
    "",
    "Current form values:",
    JSON.stringify(currentValues),
    "",
    "User request:",
    intent
  ].join("\n");
}

function parseGeneratedFormDraft(text, schema) {
  const raw = typeof text === "string" ? text.trim() : "";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw apiError("INVALID_GENERATED_DRAFT", "The Agent returned malformed structured form data.", 502);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw apiError("INVALID_GENERATED_DRAFT", "The Agent must return a JSON object.", 502);
  }
  const expected = Object.keys(schema);
  const actual = Object.keys(parsed);
  const missing = expected.filter((key) => !Object.prototype.hasOwnProperty.call(parsed, key));
  const unknown = actual.filter((key) => !Object.prototype.hasOwnProperty.call(schema, key));
  if (missing.length > 0 || unknown.length > 0) {
    throw apiError(
      "INVALID_GENERATED_DRAFT",
      `Generated fields do not match the form contract (missing: ${missing.join(", ") || "none"}; unknown: ${unknown.join(", ") || "none"}).`,
      502
    );
  }
  for (const key of expected) {
    if (typeof parsed[key] !== "string") {
      throw apiError("INVALID_GENERATED_DRAFT", `Generated field ${key} must be a string.`, 502);
    }
  }
  validateGeneratedFormEnums(parsed, schema);
  if (Object.hasOwn(schema, "name") && !parsed.name.trim()) {
    throw apiError("INVALID_GENERATED_DRAFT", "Generated name must not be empty.", 502);
  }
  if (Object.hasOwn(schema, "title") && !parsed.title.trim()) {
    throw apiError("INVALID_GENERATED_DRAFT", "Generated title must not be empty.", 502);
  }
  const entityNameField = Object.hasOwn(schema, "name") ? "name"
    : Object.hasOwn(schema, "title") ? "title" : null;
  if (entityNameField) {
    try {
      validateEntityName(
        parsed[entityNameField],
        entityNameField,
        entityNameField === "title" ? "Task" : "Entity"
      );
    } catch {
      throw apiError(
        "INVALID_GENERATED_DRAFT",
        `Generated ${entityNameField} may only contain Chinese characters, English letters, digits, hyphens and underscores, and must not start with a digit.`,
        502
      );
    }
  }
  return Object.fromEntries(expected.map((key) => [key, parsed[key].trim()]));
}

function validateGeneratedFormEnums(fields, schema) {
  if (Object.hasOwn(schema, "profile")
    && !["general", "software", "office", "data", "design"].includes(fields.profile)) {
    throw apiError("INVALID_GENERATED_DRAFT", "Generated Project profile is invalid.", 502);
  }
}

async function presentWorkerSessionWithOrigin(projectService, task) {
  return projectService.store.readEntityWorkerSessionPresentation(task.id, { includeOrigin: true });
}

async function presentWorkerSessionWithScheduledWake(projectService, task) {
  return projectService.store.readEntityWorkerSessionPresentation(task.id, { includeOrigin: false });
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw apiError("INVALID_JSON", "Request body must be valid JSON.", 400);
  }
}

function sendEntityJson(response, status, payload, extraHeaders = {}) {
  if (response.headersSent) return;
  logHttpFailure("entityHttpApi.response", response, status, payload);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extraHeaders });
  response.end(JSON.stringify(payload));
}

function roundedMilliseconds(value) {
  return Math.round(Math.max(0, value) * 100) / 100;
}

const sendJson = sendEntityJson;

const readEntityJson = readJson;
