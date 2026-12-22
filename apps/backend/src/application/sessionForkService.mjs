import { isWorkspaceOutcomeUnknown } from "./projectWorkspaceOutcome.mjs";
import { createHash } from "node:crypto";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { DESKTOP_TASK_CREATOR, isDirectTaskCreator } from "../contracts/projectSessionStartCommand.mjs";
import { verifyStartupReceipt } from "../contracts/projectSessionStartupReceipt.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";

const priorities = new Set(["low", "medium", "high"]);
const fields = ["requestId", "itemId", "sourceBindingId", "title", "priority"];
function fail(code, message, statusCode = 409) { throw Object.assign(new Error(message), { code, statusCode }); }
function json(value) { try { return JSON.parse(value ?? "null"); } catch { return null; } }

function requireUser(actorId) {
  if (!isDirectTaskCreator(actorId)) fail("FORK_USER_REQUIRED", "仅已认证的用户可以创建会话分支。", 403);
}

// Provider history comes from the selected binding. Only the trusted transport
// identifies the user, and that identity is never sent to the Provider as a Role.
export class SessionForkService {
  constructor({ store, registry, sessionService, startProjectSession, createChat,
    copyMetadata = async raw => raw, onChanged = () => {}, onWorkerPublished }) {
    Object.assign(this, { store, registry, sessionService, startProjectSession, createChat, copyMetadata, onChanged, onWorkerPublished });
    this.inFlight = new Map();
  }

  async source(sessionId, itemId, { replay = false } = {}) {
    const reference = await this.sessionService.referenceFor(sessionId);
    const { session, item, end, scope } = await this.store.readSessionForkSource(reference, itemId);
    const source = { reference, session, item, scope, startOrdinal: end.start_ordinal, endOrdinal: end.ordinal,
      point: { turnId: item.turn_id, itemId: item.id,
        providerMessageId: json(item.raw_metadata_json)?.forkPoint?.messageId ?? null } };
    if (replay) return source;
    if (["running", "blocked"].includes(session.status)
      && !this.registry.supports(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY)) {
      fail("FORK_SOURCE_BUSY", "请等待当前会话结束执行后再创建分支。");
    }
    this.registry.assertExecutionAllowed?.(reference.providerId);
    this.registry.requireCapability(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_FORK);
    const provider = this.registry.get(reference.providerId);
    if (typeof provider.validateForkPoint === "function") await provider.validateForkPoint(source);
    return source;
  }

  async preview(sessionId, itemId, { actorId } = {}) {
    requireUser(actorId);
    const { session, reference, point, item, scope } = await this.source(sessionId, itemId);
    const turnNumber = await this.store.readSessionForkTurnNumber(session.id, reference.bindingId, item.ordinal);
    return { schemaVersion: 1, sourceSessionId: session.id, sourceItemId: itemId,
      sourceBindingId: reference.bindingId, turnId: point.turnId, kind: session.sessionKind,
      suggestedTitle: `${Array.from(generatedEntityTitle(session.title)).slice(0, 60).join("")}分支`,
      projectName: scope.projectName, agentName: scope.agentName,
      providerName: this.registry.get(reference.providerId).descriptor.displayName,
      model: session.external?.currentModel ?? null,
      reasoningLevel: session.external?.currentReasoningLevel ?? null,
      sourceSessionTitle: session.title, sourceTurnNumber: turnNumber,
      sourceExcerpt: String(item.presentation_text || item.text || "").trim().slice(0, 280),
      priority: scope.priority, hasWorktree: Boolean(scope.worktreeId) };
  }

  async create(sessionId, input, { actorId } = {}, { revalidate, publish } = {}) {
    requireUser(actorId);
    // A paired actor in a journal is attribution only. Every attempt, even a
    // join or replay, needs the live request's device grant.
    if (actorId !== DESKTOP_TASK_CREATOR && (typeof revalidate !== "function" || typeof publish !== "function")) {
      fail("FORK_USER_REQUIRED", "请使用已认证的设备重试原分支请求。", 403);
    }
    const grant = {
      check() { revalidate?.(); return actorId; },
      publish: publish ?? (action => action())
    };
    grant.check();
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))
      || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId)
      || typeof input.itemId !== "string" || !input.itemId.trim()
      || typeof input.sourceBindingId !== "string" || !input.sourceBindingId.trim()) fail("INVALID_FORK_INPUT", "分叉请求不完整。", 400);
    if (typeof input.title !== "string" || input.title.length > 16000) fail("INVALID_FORK_INPUT", "分支信息无效。", 400);
    if (input.priority !== undefined && !priorities.has(input.priority)) fail("INVALID_FORK_INPUT", "分支优先级无效。", 400);
    validateEntityName(input.title, "title", "分支");
    const fingerprint = createHash("sha256").update(JSON.stringify([sessionId, ...fields.map(key => input[key] ?? null)])).digest("hex");
    const running = this.inFlight.get(input.requestId);
    if (running) {
      if (running.actorId !== actorId || running.fingerprint !== fingerprint) fail("FORK_IDEMPOTENCY_CONFLICT", "分支请求与原操作不符。");
      return running.promise;
    }
    const promise = this.#create(sessionId, { ...input }, actorId, fingerprint, grant)
      .finally(() => this.inFlight.delete(input.requestId));
    this.inFlight.set(input.requestId, { actorId, fingerprint, promise });
    return promise;
  }

  async #create(sessionId, input, actorId, fingerprint, grant) {
    let operation = await this.operation(input.requestId);
    if (operation) this.#assertRequest(operation, actorId, fingerprint);
    const source = await this.source(sessionId, input.itemId, { replay: operation?.state === "ready" });
    // Only the transport can recheck a live grant. Never persist it or pass it to the Provider.
    grant.check();
    if (source.reference.bindingId !== input.sourceBindingId) fail("FORK_SOURCE_CHANGED", "确认期间源会话已变化，请重新打开分叉窗口。");
    if (!operation) {
      const claim = await this.store.claimSessionFork({ input, actorId, fingerprint, reference: source.reference });
      operation = claim.operation;
      if (claim.claimed) return this.#drive(input, source, operation, grant);
      this.#assertRequest(operation, actorId, fingerprint);
    }
    if (operation.source_session_id !== source.session.id || operation.source_binding_id !== source.reference.bindingId
        || operation.source_item_id !== input.itemId) fail("FORK_SOURCE_CHANGED", "分支来源发生变化。");
    if (operation.state === "ready") {
      const result = json(operation.result_json);
      if (!result?.session?.id) fail("FORK_TARGET_MISSING", "分支回执缺少目标会话。");
      return { ...result, session: await this.store.getSession(result.session.id) ?? result.session };
    }
    if (operation.state === "finalizing") {
      const session = await this.store.getSession(operation.target_session_id);
      if (!session) fail("FORK_TARGET_MISSING", "分支会话已被移除。");
      return this.#finish(input, source, session, grant);
    }
    // A worker startup is durably idempotent. Resume only that same operation.
    // A Chat has no such startup journal and must never relaunch on a lost reply.
    if (operation.state === "creating" && source.session.sessionKind === "worker" && operation.target_session_id) {
      return this.#drive(input, source, operation, grant);
    }
    fail(operation.error_code ?? "FORK_NOT_READY", operation.error_message ?? "上一次分叉尚未完成，请检查新建会话后再操作。");
  }

  #assertRequest(operation, actorId, fingerprint) {
    const savedActor = json(operation.input_json)?.actorId;
    if (operation.fingerprint !== fingerprint || savedActor !== actorId) {
      fail("FORK_IDEMPOTENCY_CONFLICT", "分支请求与原操作不符。");
    }
  }

  operation(requestId) { return this.store.readSessionForkOperation(requestId); }
  forWorkerSession(id) { return this.store.readSessionForkForWorkerSession(id); }
  recordTarget(requestId, sessionId) { return this.store.recordSessionForkTarget(requestId, sessionId); }
  assertCanDispatch(sessionId) { return this.store.assertSessionForkDispatchReady(sessionId); }

  async contextForWorkerSession(workerSessionId) {
    const operation = await this.forWorkerSession(workerSessionId);
    if (!operation) return null;
    if (operation.state !== "creating") fail("FORK_NOT_ACTIVE", "分叉操作已结束。");
    const source = await this.source(operation.source_session_id, operation.source_item_id);
    if (source.reference.bindingId !== operation.source_binding_id) fail("FORK_SOURCE_CHANGED", "源会话的运行绑定发生了变化。");
    return source;
  }

  async #drive(input, source, operation, grant) {
    let session;
    try {
      const actorId = grant.check();
      if (source.session.sessionKind === "worker") {
        const started = await this.startProjectSession({
          workerSessionId: operation.target_session_id, assigneeAgentId: source.session.agentId,
          providerId: source.reference.providerId, title: input.title, idempotencyKey: `fork:${input.requestId}`,
          sourceSessionId: actorId, dispatchInitialTurn: false,
          ...(source.session.external?.currentModel ? { model: source.session.external.currentModel } : {}),
          ...(source.session.external?.currentReasoningLevel ? { reasoningLevel: source.session.external.currentReasoningLevel } : {}) }, grant.check);
        if (started?.status === "pending") fail("FORK_START_PENDING", "分支会话仍在准备中，请稍后重试原请求。");
        if (started?.status !== "ready") fail(started?.error?.code ?? "FORK_START_FAILED", started?.error?.message ?? "分支会话未能启动。");
        const target = operation.target_session_id;
        if (started.session?.id !== target || started.session.workerSessionId !== target
            || started.session.awaitingStartupBinding || !verifyStartupReceipt(started.receipt)
            || started.receipt.workerSessionId !== target || started.receipt.logicalSessionId !== target
            || !started.receipt.providerBindingId || started.receipt.projectId !== source.session.projectId) {
          fail("FORK_NOT_READY", "分支启动回执与预留的任务会话不符。");
        }
        session = started.session;
      } else {
        session = await this.createChat({ source, input });
      }
      return await this.#finish(input, source, session, grant);
    } catch (error) {
      if (isWorkspaceOutcomeUnknown(error) || error.code === "FORK_START_PENDING") throw error;
      await this.store.recordSessionForkFailure(input.requestId, { code: error.code ?? "FORK_FAILED", message: error.message });
      throw error;
    }
  }

  async #finish(input, source, session, grant) {
    const operation = await this.store.beginSessionForkFinalization(input.requestId, session.id, grant.check());
    await this.copyTimeline(source, session, json(operation.input_json)?.targetBindingId, grant.check);
    const { publishedStartup, ...result } = await grant.publish(() =>
      this.store.commitSessionFork(input.requestId, source, session.id, grant.check()));
    if (publishedStartup) await this.onWorkerPublished(publishedStartup);
    this.onChanged("SessionStarted", { session: result.session, provider: source.reference.providerId,
      source: { type: result.workerSessionId ? "entity" : "conversation-fork" } });
    this.onChanged("SessionForked", result);
    return result;
  }

  async copyTimeline(source, target, bindingId, authorize) {
    const targetReference = await this.sessionService.referenceFor(target.id);
    if (!bindingId || targetReference.bindingId !== bindingId) fail("FORK_TARGET_CHANGED", "分支运行绑定发生了变化。");
    const imageCache = new Map();
    let after = 0;
    while (true) {
      const rows = await this.store.readSessionForkTimelinePage(source, after);
      if (!rows.length) break;
      const copies = [];
      for (const row of rows) {
        if (["approval", "choice", "userInput", "collaborationConfirmation"].includes(row.type)) continue;
        const raw = await this.copyMetadata(json(row.raw_metadata_json) ?? {}, source.reference, targetReference, imageCache);
        delete raw.forkPoint;
        raw.inheritedFrom = { sessionId: source.session.id, itemId: row.id };
        copies.push({ row, raw });
      }
      await this.store.appendSessionForkTimeline(source, target.id, bindingId, copies, authorize());
      after = rows.at(-1).ordinal;
      if (rows.length < 128) break;
    }
  }
}
