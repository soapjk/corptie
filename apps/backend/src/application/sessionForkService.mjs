import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash, randomUUID } from "node:crypto";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";

const terminal = new Set(["completed", "complete", "interrupted", "cancelled", "canceled", "failed"]);
const priorities = new Set(["low", "medium", "high"]);
function fail(code, message, statusCode = 409) { throw Object.assign(new Error(message), { code, statusCode }); }
function json(value) { try { return JSON.parse(value ?? "null"); } catch { return null; } }

/** User-confirmed conversation branching. Provider history and product identity remain separate. */
export class SessionForkService {
  constructor({ store, registry, sessionService, projectService, startProjectSession, createChat,
    copyMetadata = async raw => raw, onChanged = () => {} }) {
    Object.assign(this, { store, registry, sessionService, projectService, startProjectSession, createChat, copyMetadata, onChanged });
    this.inFlight = new Map();
  }

  async source(sessionId, itemId) {
    const reference = await this.sessionService.referenceFor(sessionId);
    const session = (await this.store.getSession(reference.sessionId));
    if (!session || !["worker", "assistantChat"].includes(session.sessionKind)) {
      fail("FORK_KIND_UNSUPPORTED", "仅普通 Chat 和 Task 支持消息分叉。");
    }
    if (session.archived || (["running", "blocked"].includes(session.status)
      && !this.registry.supports(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY))) {
      fail("FORK_SOURCE_BUSY", "请等待当前会话结束执行后再创建分支。");
    }
    this.registry.requireCapability(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_FORK);
    const {item,end}=await this.store.readSessionForkSource(reference,itemId);
    const source = { reference, session, item, startOrdinal: end.start_ordinal, endOrdinal: end.ordinal,
      point: { turnId: item.turn_id, itemId: item.id,
        providerMessageId: json(item.raw_metadata_json)?.forkPoint?.messageId ?? null } };
    const provider = this.registry.get(reference.providerId);
    if (typeof provider.validateForkPoint === "function") await provider.validateForkPoint(source);
    return source;
  }

  async preview(sessionId, itemId) {
    const { session, reference, point, item } = await this.source(sessionId, itemId);
    const task = session.taskId ? (await this.store.getTask(session.taskId)) : null;
    const project = task ? (await this.store.getProject(task.project_id)) : null;
    const agent = (await this.store.getAgent(session.agentId));
    const turnNumber=await this.store.readSessionForkTurnNumber(session.id,reference.bindingId,item.ordinal);
    return { schemaVersion: 1, sourceSessionId: session.id, sourceItemId: itemId,
      sourceBindingId: reference.bindingId, turnId: point.turnId, kind: session.sessionKind,
      suggestedTitle: `${Array.from(generatedEntityTitle(session.title)).slice(0, 60).join("")}分支`,
      projectName: project?.name ?? null, agentName: agent?.name ?? null,
      providerName: this.registry.get(reference.providerId).descriptor.displayName,
      model: session.external?.currentModel ?? null,
      reasoningLevel: session.external?.currentReasoningLevel ?? null,
      sourceSessionTitle: session.title, sourceTurnNumber: turnNumber,
      sourceExcerpt: String(item.presentation_text || item.text || "").trim().slice(0, 280),

       priority: task?.priority ?? "medium",
      hasWorktree: Boolean((await this.store.getLogicalSessionByLegacySessionId(session.id))?.activeWorkspaceId) };
  }

  async create(sessionId, input) {
    const fields = ["requestId", "itemId", "sourceBindingId", "title", "priority"];
    if (!input || Object.keys(input).some(key => !fields.includes(key))
      || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")
      || typeof input.itemId !== "string" || typeof input.sourceBindingId !== "string") fail("INVALID_FORK_INPUT", "分叉请求不完整。", 400);
    for (const key of ["title"]) {
      if (input[key] !== undefined && (typeof input[key] !== "string" || input[key].length > 16000)) fail("INVALID_FORK_INPUT", "分支信息过长。", 400);
    }
    if (input.priority !== undefined && !priorities.has(input.priority)) fail("INVALID_FORK_INPUT", "分支优先级无效。", 400);
    validateEntityName(input.title, "title", "分支");
    const fingerprint = createHash("sha256").update(JSON.stringify([sessionId, ...fields.map(key => input[key] ?? null)])).digest("hex");
    const existing = (await this.operation(input.requestId));
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail("FORK_IDEMPOTENCY_CONFLICT", "该创建请求已经用于不同的分支信息。");
      if (this.inFlight.has(input.requestId)) return this.inFlight.get(input.requestId);
      if (existing.state === "ready") {
        const result = json(existing.result_json);
        return { ...result, session: (await this.store.getSession(result.session.id)) ?? result.session };
      }
      if (existing.state === "finalizing" && existing.target_session_id) {
        // Reserve the retry before the first asynchronous route lookup. Two
        // restored callers must share all history and attachment copying.
        const promise = this.resumeFinalization(input, existing)
          .finally(() => this.inFlight.delete(input.requestId));
        this.inFlight.set(input.requestId, promise);
        return promise;
      }
      fail(existing.error_code ?? "FORK_OUTCOME_UNCERTAIN", existing.error_message ?? "上一次分叉尚未完成，请检查新建会话后再操作。");
    }
    const source = await this.source(sessionId, input.itemId);
    if (source.reference.bindingId !== input.sourceBindingId) fail("FORK_SOURCE_CHANGED", "确认期间源会话已变化，请重新打开分叉窗口。");
    // Another request may have claimed the key during asynchronous validation.
    if ((await this.operation(input.requestId))) return this.create(sessionId, input);
    const taskId = source.session.sessionKind === "worker" ? `task:${randomUUID()}` : null;
    const claim=await this.store.claimSessionFork({input,fingerprint,reference:source.reference,taskId});
    if(!claim.claimed)return this.create(sessionId,input);
    const promise = this.drive(input, source, taskId).finally(() => this.inFlight.delete(input.requestId));
    this.inFlight.set(input.requestId, promise);
    return promise;
  }

  async resumeFinalization(input, existing) {
    const source = await this.source(existing.source_session_id, existing.source_item_id);
    if (source.reference.bindingId !== existing.source_binding_id) fail("FORK_SOURCE_CHANGED", "源会话的运行绑定发生了变化。");
    const session = await this.store.getSession(existing.target_session_id);
    if (!session) fail("FORK_TARGET_MISSING", "分支会话已被移除。");
    return this.finish(input, source, session, existing.target_task_id);
  }

  async operation(requestId) {return (await this.store.readSessionForkOperation(requestId));}
  async forTask(taskId) {return (await this.store.readSessionForkForTask(taskId));}
  async recordTarget(requestId,sessionId) {return (await this.store.recordSessionForkTarget(requestId,sessionId));}
  async assertCanDispatch(sessionId) {return (await this.store.assertSessionForkDispatchReady(sessionId));}
  async contextForTask(taskId) {
    const operation = (await this.forTask(taskId));
    if (!operation) return null;
    if (operation.state !== "creating") fail("FORK_NOT_ACTIVE", "分叉操作已结束。");
    const source = await this.source(operation.source_session_id, operation.source_item_id);
    if (source.reference.bindingId !== operation.source_binding_id) fail("FORK_SOURCE_CHANGED", "源会话的运行绑定发生了变化。");
    return source;
  }

  async drive(input, source, taskId) {
    let session = null;
    try {
      if (taskId) {
        const parent = (await this.store.getTask(source.session.taskId));
        const workspace = (await this.store.getTaskWorkspaceContext(parent));
        if (!workspace?.repository?.id) fail("FORK_WORKSPACE_UNSUPPORTED", "当前 Task 文件空间没有 Git Worktree，暂不能创建文件分支。");
        await this.projectService.createTask({ id: taskId, projectId: parent.project_id,
          title: input.title,

          priority: input.priority ?? parent.priority,
          mainAgentId: parent.main_agent_id }, { creationPending: true, creationOrigin: { originType: "direct_user", operationId: input.requestId } });
        const started = await this.startProjectSession({ taskId, assigneeAgentId: parent.main_agent_id,
          providerId: source.reference.providerId,
          title: input.title, idempotencyKey: `fork:${input.requestId}`,
          sourceSessionId: source.reference.logicalSessionId, dispatchInitialTurn: false,
          ...(source.session.external?.currentModel ? { model: source.session.external.currentModel } : {}),
          ...(source.session.external?.currentReasoningLevel ? { reasoningLevel: source.session.external.currentReasoningLevel } : {}) });
        if (started.status !== "ready" || !started.session) fail(started.error?.code ?? "FORK_START_FAILED", started.error?.message ?? "分支会话未能启动。");
        session = started.session;
      } else {
        session = await this.createChat({ source, input });
      }
      await this.store.beginSessionForkFinalization(input.requestId,session.id);
      return await this.finish(input, source, session, taskId);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      await this.store.recordSessionForkFailure(input.requestId,{code:error.code??'FORK_FAILED',message:error.message});
      throw error;
    }
  }

  async finish(input, source, session, taskId) {
    await this.copyTimeline(source, session);
    const result=await this.store.commitSessionFork(input.requestId,source,session.id,taskId);
    this.onChanged("SessionForked", result);
    return result;
  }

  async copyTimeline(source,target) {
    const binding=(await this.store.getLogicalSessionByLegacySessionId(target.id))?.activeBinding;
    if(!binding)fail('FORK_BINDING_MISSING','New branch has no runtime binding.');
    const targetReference=await this.sessionService.referenceFor(target.id),imageCache=new Map();
    let after=0;
    while(true){
      const rows=await this.store.readSessionForkTimelinePage(source,after);if(!rows.length)break;
      const copies=[];
      for(const row of rows){
        if(['approval','choice','userInput','collaborationConfirmation'].includes(row.type))continue;
        const raw=await this.copyMetadata(json(row.raw_metadata_json)??{},source.reference,targetReference,imageCache);
        delete raw.forkPoint;raw.inheritedFrom={sessionId:source.session.id,itemId:row.id};copies.push({row,raw});
      }
      await this.store.appendSessionForkTimeline(source,target.id,binding.bindingId,copies);
      after=rows.at(-1).ordinal;if(rows.length<128)break;
    }
  }
}
