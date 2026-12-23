import { logError } from "../utils/errorDiagnostics.mjs";
import { sessionBusyBeforeDispatch } from "../utils/dispatchDecision.mjs";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { validateInteractionAnswers } from "../application/interactionInput.mjs";
import { elicitationInput, elicitationResponse, interactionError } from "../application/structuredInteraction.mjs";
import { acpMcpServers, acpPromptContent, openAcpConversation } from "./acpConversation.mjs";
import { projectAcpUpdate } from "./acpTimeline.mjs";
import { connectAcpAgent } from "./acpConnection.mjs";
import { openAcpSession } from "./acpSession.mjs";
import { createdAtFromOrNow } from "../utils/timestamps.mjs";
import { defaultWorkspacePath } from "../utils/workspacePaths.mjs";
import { providerMessageWithSessionContext } from "../utils/sessionContextMessage.mjs";
import { readClaudeTurnsForReconciliation, recoverClaudeSessionIdentity } from "./claudeSessionIdentity.mjs";
import { runClaudeBackgroundPrompt } from "./claudeBackgroundOperation.mjs";
import { createClaudeTimelineWriter } from "./claudeTimelineWriter.mjs";
import { timelineItem, timelineNotice } from "../domain/timelineItemContract.mjs";
import { claudeSessionDetail, claudeSessionSummary, hasPendingChoices } from "./claudeSessionProjection.mjs";
import {
  finalizeClaudeTurnItems,
  unavailableClaudeAccountUsage,
  shortTitle
} from "./claudeMessageProjection.mjs";
import { claudePermissionMode, normalizeClaudeEffortLevel, normalizeClaudeRuntimeOptions } from "./claudeRuntimeOptions.mjs";
export { normalizeClaudeEffortLevel, normalizeClaudeRuntimeOptions } from "./claudeRuntimeOptions.mjs";
import {
  claudeConnectionTestOptions,
  claudeSecretValues,
  normalizeClaudeProviderError
} from "../agent-provider/providers/claudeProviderConfiguration.mjs";

export class ClaudeAgentManager {
  constructor(options = {}) {
    this.executable = options.executable;
    this.connect = options.connect;
    this.connectionOptions = options.connectionOptions;
    this.sessions = new Map();
    this.store = options.store ?? null;
    this.maxItems = options.maxItems ?? 2_000;
    this.structuredPlanEvents = options.structuredPlanEvents !== false;
    this.onTurnSettled = options.onTurnSettled ?? null;
    this.onProviderEvent = options.onProviderEvent ?? null;
    this.resolveRuntimeOptions = options.resolveRuntimeOptions ?? null;
    this.environment = options.environment ?? (() => process.env);
    this.secretValues = () => [...claudeSecretValues(this.environment()),
      options.connectionOptions?.()?.settings?.apiKeyHelper].filter(Boolean);
    this.timelineWriter = createClaudeTimelineWriter({
      maxItems: () => this.maxItems,
      emitProviderEvent: (...args) => this.emitProviderEvent(...args)
    });

  }

  start(input = {}) {
    const id = input.id || randomUUID();
    const createdAt = createdAtFromOrNow();
    const hasInitialPrompt = typeof input.prompt === "string" && input.prompt.trim().length > 0;
    const session = {
      id,
      title: shortTitle(input.title || input.prompt || "Claude Code"),
      agentName: "Claude Code",
      sessionKind: input.sessionKind ?? null,
      provider: "claude-sdk",
      accent: "amber",
      command: "claude-sdk",
      args: [],
      cwd: input.cwd || defaultWorkspacePath(),
      sandbox: input.sandbox ?? "workspace-write",
      approvalPolicy: input.approvalPolicy ?? "on-request",
      permissionMode: claudePermissionMode(input.sandbox, input.approvalPolicy),
      createdAt,
      updatedAt: createdAt,
      status: hasInitialPrompt ? "running" : "complete",
      archived: input.archived === true,
      pinned: input.pinned === true,
      sortOrder: input.sortOrder ?? null,
      agentSessionId: input.agentSessionId ?? null,
      currentModel: input.model ?? null,
      currentReasoningLevel: normalizeClaudeEffortLevel(input.reasoningLevel),
      initialPrompt: input.prompt ?? "",
      phase: "ready",
      connectionReady: true,
      lastInputAt: null,
      lastOutputAt: null,
      nextItemSeq: Number(input.nextItemSeq ?? 1),
      nextTurnSeq: Number(input.nextTurnSeq ?? 1),
      currentTurnId: input.currentTurnId ?? null,
      items: Array.isArray(input.items) ? input.items.slice(-this.maxItems) : [],
      pendingChoice: null,
      pendingDecision: null,
      pendingChoices: new Map(),
      query: null,
      queryTask: null,
      interruptRequested: false,
      turnState: "idle",
      streamingAssistant: null
    };
    session.runtimeOptions = normalizeClaudeRuntimeOptions({
      ...(input.runtimeOptions ?? {}),
      ...(input.toolHost?.providerAttachment ?? {}),
      ...(Array.isArray(input.runtimeWorkspaceRoots)
        ? { additionalDirectories: input.runtimeWorkspaceRoots }
        : {})
    });
    if (typeof input.recoveryContext === "string" && input.recoveryContext.trim()) {
      const current = session.runtimeOptions.systemPrompt;
      const base = current?.type === "preset"
        ? current
        : { type: "preset", preset: "claude_code", append: typeof current === "string" ? current : "" };
      session.runtimeOptions.systemPrompt = {
        ...base,
        append: [base.append, input.recoveryContext.trim()].filter(Boolean).join("\n\n")
      };
    }
    this.sessions.set(id, session);
    console.log(`[claude-acp] session created id=${id} cwd=${session.cwd}`);
    if (hasInitialPrompt) {
      void this.send(id, input.prompt.trim());
    }
    return this.toSessionSummary(session);
  }

  get(id) {
    return this.sessions.get(id) ?? null;
  }

  async fork(input, { forkSource }) {
    const source = await this.sessionForOperation(forkSource.reference.providerSessionId);
    if (source.turnState !== "idle" || !source.agentSessionId || !forkSource.point.providerMessageId) {
      throw Object.assign(new Error("Claude 历史中缺少可验证的分叉消息位置，请选择更新后的完整回复。"), { code: "FORK_POINT_UNAVAILABLE" });
    }
    const agentSessionId = await this.forkTranscript(source.agentSessionId, input.cwd ?? source.cwd, forkSource.point.providerMessageId);
    return this.start({ ...input, prompt: "", agentSessionId });
  }

  async withConnection(cwd, operation) {
    const connect = this.connect ?? connectAcpAgent;
    const connection = await connect({ providerId: "claude-sdk", cwd, env: this.environment(),
      executable: this.executable?.(), onUpdate() {} });
    try { return await operation(connection); }
    finally { connection.close(); }
  }

  forkTranscript(sessionId, cwd, forkMessageId) {
    return this.withConnection(cwd, async connection => (await openAcpSession(connection, {
      cwd, sessionId, fork: true, forkMessageId
    })).id);
  }

  async storedSession(id) {
    if (this.store?.readClaudeStoredSession) return this.store.readClaudeStoredSession(id);
    const direct = await this.store?.getSession(`pty:${id}`) ?? await this.store?.getSession(id);
    if (direct) return direct;
    const logical = await this.store?.getLogicalSessionByProviderSessionId?.("claude-sdk", id);
    return logical?.legacySessionId ? this.store?.getSession(logical.legacySessionId) : null;
  }

  async persistSessionIdentity(session) {
    if (!session.agentSessionId) return;
    if (this.store?.persistClaudeSessionIdentity) return this.store.persistClaudeSessionIdentity(session.id, session.agentSessionId);
    const stored = await this.storedSession(session.id);
    if (stored && stored.external?.agentSessionId !== session.agentSessionId) {
      await this.store?.upsertSession?.({...stored, agentSessionId:session.agentSessionId,
        external:{...stored.external, agentSessionId:session.agentSessionId}}, {allowCreate:false});
    }
  }

  has(id) {
    return Boolean(this.get(id));
  }

  async rename(id, title) {
    const nextTitle = shortTitle(title);
    const session = this.get(id);
    if (session) {
      session.title = nextTitle;
      session.updatedAt = new Date().toISOString();
      return this.toSessionSummary(session);
    }
    const stored = await this.store?.getSession(id) ?? null;
    return stored ? { ...stored, title: nextTitle, updatedAt: new Date().toISOString() } : null;
  }

  detail(id) {
    const session = this.get(id);
    return session ? this.toDetail(session) : (this.store?.getDetail(id) ?? null);
  }

  async read(id) {
    if (!this.get(id)) {
      await this.reconnect(id, { startQuery: false });
    }
    return this.detail(id);
  }

  async readSessionUsage(id) {
    return this.get(id)?.contextUsage ?? null;
  }

  async readAccountUsage(id) {
    return unavailableClaudeAccountUsage(this.get(id)?.currentModel);
  }

  async testConnection(configuration = {}) {
    const startedAt = Date.now();
    const resolved = claudeConnectionTestOptions(configuration, {
      environment: this.environment()
    });
    resolved.secretValues.push(...this.secretValues());
    const options = resolved.queryOptions;
    const reply = await runClaudeBackgroundPrompt({ executionPolicy: "no-tools", prompt: "Reply with OK.",
      model: options.model, maxTurns: options.maxTurns, maxBudgetUsd: options.maxBudgetUsd, timeoutMs: resolved.timeoutMs
    }, { environment: () => options.env, executable: this.executable, connect: this.connect, connectionOptions: this.connectionOptions });
    if (!reply.text.trim()) throw new Error("Claude connection returned an empty reply");
    return { ok: true, provider: "claude-sdk", model: options.model ?? null,
      durationMs: Date.now() - startedAt, authentication: resolved.validation.configuration.apiKey };
  }

  async send(id, message, options = {}) {
    const session = this.get(id);
    if (!session) {
      throw new Error("Claude session not found");
    }
    if (hasPendingChoices(session)) {
      throw sessionBusyBeforeDispatch("Claude is waiting for your approval choice");
    }
    if (session.turnState === "running") {
      throw sessionBusyBeforeDispatch("Claude session is still processing the previous request");
    }
    const value = String(typeof message === "string" ? message : message?.text ?? "").trim();
    const images = Array.isArray(message?.images) ? message.images : [];
    if (!value && images.length === 0) {
      throw new Error("Input text or an image is required");
    }

    if (options.publishedToolOptions && !hasRuntimeOptionValues(session.runtimeOptions)) {
      session.runtimeOptions = normalizeClaudeRuntimeOptions(options.publishedToolOptions);
    }
    if (options.delegatedWorktrees || session.previousWorkspaceDirectories) {
      const runtimeOptions = await this.runtimeOptionsFor(session);
      const original = session.previousWorkspaceDirectories ?? runtimeOptions.additionalDirectories ?? [];
      const directories = options.delegatedWorktrees ?? original;
      session.previousWorkspaceDirectories = options.delegatedWorktrees ? original : null;
      if (JSON.stringify(runtimeOptions.additionalDirectories ?? []) !== JSON.stringify(directories)) {
        await this.closeIdleQuery(session);
        session.runtimeOptions = { ...runtimeOptions, additionalDirectories: directories };
      }
    }
    const providerValue = providerMessageWithSessionContext(value, options.contextPrompt);
    const content = await acpPromptContent(providerValue, images);
    const conversation = await this.ensureQueryStarted(session);
    if (session.turnState !== "idle") throw sessionBusyBeforeDispatch("Claude session is busy");
    const { currentModel, currentReasoningLevel } = session;
    session.turnState = "running";
    try {
      if (currentModel) await conversation.configure("model", currentModel);
      if (currentReasoningLevel) await conversation.configure("thought_level", currentReasoningLevel);
      options.assertDispatchCurrent?.();
    } catch (error) {
      session.turnState = "idle";
      throw error;
    }
    session.interruptRequested = false;
    session.streamingAssistant = null;
    session.status = "running";
    session.phase = "input_sent";
    const turnId = randomUUID();
    session.currentTurnId = turnId;
    session.nextTurnSeq += 1;
    session.lastInputAt = new Date().toISOString();
    session.updatedAt = session.lastInputAt;
    if (options.localVisibility !== "status_only") {
      this.appendItem(session, timelineItem({
        type: "userMessage",
        canonical: { text: value },
        status: "sent"
      }));
    }
    this.emitProviderEvent(session, {
      type: "turn.started",
      turnId,
      occurredAt: session.updatedAt
    });
    console.log(`[claude-acp] send queued id=${id} chars=${value.length}`);
    session.acpPlans = new Map();
    session.queryTask = conversation.prompt(content, { corptie: { turnId } }).then(result => {
      if (session.query !== conversation || session.interruptRequested) return;
      if (result.stopReason === "cancelled") {
        session.turnState = "idle";
        session.phase = "ready";
        session.status = "complete";
        this.notifyTurnSettled(session, { turnId, status: "cancelled" });
      } else if (result.stopReason !== "end_turn") {
        throw new Error("ACP: " + result.stopReason);
      } else {
        this.settleClaudeResult(session, { turnId, succeeded: true });
      }
    }).catch(error => {
      if (session.interruptRequested) return;
      const failure = normalizeClaudeProviderError(error, { secretValues: this.secretValues() });
      this.settleClaudeResult(session, { turnId, succeeded: false, failure, text: failure.message });
    }).finally(() => this.resolveAllPendingChoices(session, "Turn ended"));

    return { ...this.toSessionSummary(session), turnId, delivery: "accepted" };
  }

  async switchWorkspace(id, cwd) {
    const session = await this.sessionForOperation(id);
    if (session.turnState !== "idle") {
      const error = new Error("Claude must finish the active turn before switching workspaces.");
      error.code = "SESSION_BUSY";
      throw error;
    }
    await this.closeIdleQuery(session);
    if (session.agentSessionId) {
      session.agentSessionId = await this.forkTranscript(session.agentSessionId, cwd);
    }
    session.cwd = cwd;
    session.updatedAt = new Date().toISOString();
    session.phase = "ready";
    session.status = "complete";
    return this.toSessionSummary(session);
  }

  async switchModel(id, model) {
    const session = this.get(id);
    if (!session) {
      throw new Error("Claude session not found");
    }
    const nextModel = String(model ?? "").trim();
    if (!nextModel) {
      throw new Error("Model is required");
    }
    if (session.query && session.turnState === "idle") {
      await session.query.configure("model", nextModel);
    }
    // Do not publish a model which the ACP session rejected.
    session.currentModel = nextModel;
    session.updatedAt = new Date().toISOString();
    return this.toSessionSummary(session);
  }

  async switchReasoning(id, level) {
    const session = await this.sessionForOperation(id);
    const nextLevel = normalizeClaudeEffortLevel(level);
    if (!nextLevel) {
      throw new Error("Unsupported Claude reasoning level");
    }
    if (session.query && session.turnState === "idle") {
      await session.query.configure("thought_level", nextLevel);
    }
    session.currentReasoningLevel = nextLevel;
    session.updatedAt = new Date().toISOString();
    return this.toSessionSummary(session);
  }

  async updatePermissions(id, permissions = {}) {
    const session = await this.sessionForOperation(id);
    const sandbox = String(permissions.sandbox ?? "").trim();
    const approvalPolicy = String(permissions.approvalPolicy ?? "").trim();
    if (!["workspace-write", "danger-full-access", "read-only"].includes(sandbox)) {
      throw new Error("Unsupported sandbox mode");
    }
    if (!["on-request", "ask-risky", "never", "on-failure"].includes(approvalPolicy)) {
      throw new Error("Unsupported approval policy");
    }

    const permissionMode = claudePermissionMode(sandbox, approvalPolicy);
    if (session.turnState === "idle") {
      // An idle ACP connection can be recreated, ensuring all launch-time
      // permission flags match before the next instruction.
      await this.closeIdleQuery(session);
    } else {
      if (!session.query) {
        throw new Error("Claude session is not connected");
      }
      await session.query.setMode(permissionMode);
      this.applyPermissionModeToPendingChoices(session, permissionMode);
    }
    session.sandbox = sandbox;
    session.approvalPolicy = approvalPolicy;
    session.permissionMode = permissionMode;
    session.updatedAt = new Date().toISOString();
    return this.toSessionSummary(session);
  }

  interruptApprovalTurns() {
    const stops = [];
    for (const session of this.sessions.values()) {
      const turnId = session.currentTurnId;
      if (!turnId || !session.query || session.interruptRequested || session.phase !== "waiting_approval" ||
          ![...session.pendingChoices.values()].some(entry => entry.turnId === turnId)) continue;
      stops.push(this.interrupt(session.id, turnId));
      this.resolveAllPendingChoices(session);
    }
    return stops;
  }

  async interrupt(id, expectedTurnId) {
    const session = this.get(id);
    const currentTurnId = session?.currentTurnId;
    if (expectedTurnId && currentTurnId && currentTurnId !== expectedTurnId) {
      throw Object.assign(new Error("The target execution changed before interruption."), { code: "SESSION_INTERRUPT_TARGET_CHANGED", statusCode: 409 });
    }
    if (!session) {
      // The provider process can exit (or the Adapter can be reconstructed on
      // restart) while Corptie still tracks a running turn. Surface a coded
      // error so the interrupt boundary can settle the persisted turn locally
      // instead of failing the user's stop with an opaque UNKNOWN.
      throw Object.assign(new Error("Claude session not found"), {
        code: "PROVIDER_SESSION_UNAVAILABLE",
        providerSessionId: id
      });
    }
    if (!session.query && session.turnState === "idle" && session.status !== "running") {
      throw Object.assign(new Error("Claude session is not active"), {
        code: "PROVIDER_TURN_NOT_ACTIVE",
        providerSessionId: id,
        turnId: session.currentTurnId ?? null
      });
    }
    const query = session.query;
    const queryTask = session.queryTask;
    session.interruptRequested = true;
    if (query) {
      try {
        await query.cancel();
      } catch (error) {
        // Closing the ACP connection below is the authoritative cancellation path. The
        // ACP connection can reject cancellation when its child process has already exited.
        const failure = normalizeClaudeProviderError(error, {
          secretValues: this.secretValues()
        });
        console.warn(`[claude-acp] interrupt request failed id=${session.id} code=${failure.code}`);
      }

      // Claude background agents share the ACP process with their parent turn.
      // Interrupting only the foreground turn can leave those agents alive, so
      // close the entire stream and resume it lazily on the next user message.
      try {
        await query.close();
      } catch (error) {
        const failure = normalizeClaudeProviderError(error, {
          secretValues: this.secretValues()
        });
        console.warn(`[claude-acp] query close failed id=${session.id} code=${failure.code}`);
      }
      if (queryTask) await queryTask.catch(() => {});
      session.query = null;
      session.queryTask = null;
    }
    this.resolveAllPendingChoices(session, "Claude Code turn interrupted in Corptie.");
    session.pendingChoice = null;
    session.pendingDecision = null;
    session.pendingChoices?.clear();
    session.streamingAssistant = null;
    session.interruptRequested = false;
    session.turnState = "idle";
    session.phase = "ready";
    session.status = "complete";
    session.updatedAt = new Date().toISOString();
    // Do not write a timeline item here. Interruption is Turn lifecycle state,
    // expressed once by the projector's `turn.cancelled` notice for every
    // Provider; an adapter-owned card appended on each click was the reason a
    // stopped Claude Turn piled up duplicated "interrupted" cards.
    this.notifyTurnSettled(session, {
      turnId: session.currentTurnId,
      status: "cancelled",
      error: null
    });
    return this.toSessionSummary(session);
  }

  async clear(id) {
    const session = await this.sessionForOperation(id);
    if (session.turnState === "running") {
      const error = new Error("The current task is still running. Stop it before using /clear.");
      error.code = "SESSION_BUSY";
      throw error;
    }

    this.resolveAllPendingChoices(session, "Conversation cleared in Corptie.");
    await this.closeIdleQuery(session);

    const clearedAt = new Date().toISOString();
    session.agentSessionId = null;
    session.initialPrompt = "";
    session.status = "complete";
    session.phase = "ready";
    session.turnState = "idle";
    session.currentTurnId = null;
    session.items = [];
    session.nextItemSeq = 1;
    session.nextTurnSeq = 1;
    session.pendingChoice = null;
    session.pendingDecision = null;
    session.pendingChoices.clear();
    session.query = null;
    session.queryTask = null;
    session.interruptRequested = false;
    session.streamingAssistant = null;
    session.lastInputAt = null;
    session.lastOutputAt = null;
    session.updatedAt = clearedAt;
    return this.toSessionSummary(session);
  }

  async sessionForOperation(id) {
    let session = this.get(id);
    if (!session) {
      await this.reconnect(id);
      session = this.get(id);
    }
    if (!session) throw new Error("Claude session not found");
    return session;
  }

  async closeIdleQuery(session) {
    const query = session.query;
    const queryTask = session.queryTask;
    if (query) await query.close();
    if (queryTask) await queryTask.catch(() => {});
    session.query = null;
    session.queryTask = null;
  }

  async close() {
    for (const session of this.sessions.values()) {
      this.resolveAllPendingChoices(session, "Corptie Backend is restarting for Data Root migration.");
      await this.closeIdleQuery(session);
      session.turnState = "idle";
    }
    this.sessions.clear();
  }

  applyPermissionModeToPendingChoices(session, permissionMode) {
    if (!(session.pendingChoices?.size > 0) || !["bypassPermissions", "dontAsk"].includes(permissionMode)) {
      return;
    }
    const allow = permissionMode === "bypassPermissions";
    const decisions = new Set(session.pendingChoices.values());
    if (session.pendingDecision) decisions.add(session.pendingDecision);
    for (const pendingDecision of decisions) {
      const option = pendingDecision.choice.options.find(entry => allow
        ? ["approve", "approve_always"].includes(entry.role) : entry.role === "deny");
      pendingDecision.resolve(option ? { optionId: option.id } : null);
    }
    session.pendingChoices.clear();
    session.pendingChoice = null;
    session.pendingDecision = null;
    session.items = session.items.map((item) => item.type === "choice" && item.status === "pending"
      ? { ...item, status: allow ? "allowed" : "denied" }
      : item);
    if (session.pendingInteractions?.size > 0) return;
    session.turnState = "running";
    session.phase = "working";
    session.status = "running";
  }

  terminate(id) {
    const session = this.get(id);
    if (!session) {
      return null;
    }
    this.resolveAllPendingChoices(session, "Session terminated in Corptie.");
    session.turnState = "idle";
    session.status = "cancelled";
    session.phase = "cancelled";
    session.updatedAt = new Date().toISOString();
    session.query?.close();
    session.query = null;
    return this.toSessionSummary(session);
  }

  readTurnsForReconciliation(reference) {
    const session = this.get(reference.providerSessionId);
    const external = reference.metadata?.session?.external;
    return readClaudeTurnsForReconciliation({ configDirectory: this.environment()?.CLAUDE_CONFIG_DIR,
      cwd: session?.cwd ?? external?.cwd, sessionId: session?.agentSessionId ?? external?.agentSessionId });
  }

  async delete(id, reference = {}) {
    const session = this.get(id);
    if (session) {
      this.resolveAllPendingChoices(session, "Session deleted in Corptie.");
      session.query?.close();
      session.query = null;
    }
    const cwd = session?.cwd ?? reference.metadata?.session?.external?.cwd;
    const configDirectory = this.environment()?.CLAUDE_CONFIG_DIR;
    const transcript = session?.agentSessionId ?? reference.metadata?.session?.external?.agentSessionId
      ?? await recoverClaudeSessionIdentity({configDirectory,cwd,logicalSessionId:reference.logicalSessionId,
        forDeletion: Boolean(reference.hadConversation)});
    if (transcript) {
      if (!configDirectory) {
        throw Object.assign(new Error("Isolated Claude transcript directory is unavailable"),{code:"CLAUDE_TRANSCRIPT_DIRECTORY_UNAVAILABLE"});
      }
      const launchDir = await realpath(cwd ?? configDirectory).catch(error => {
        if (error.code === "ENOENT") return configDirectory;
        throw error;
      });
      try { await this.withConnection(launchDir, connection => connection.agent.request("session/delete", { sessionId: transcript })); }
      catch (error) { if (error.code !== -32002) throw error; }
    }
    this.sessions.delete(id);
    return true;
  }

  async worktreeProcesses(id, { path, release }) {
    const session = this.get(id);
    const query = session?.query;
    const pids = await query?.managedProcesses?.(path) ?? [];
    if (!session || session.query !== query || session.turnState !== "idle" || session.currentTurnId) return [];
    if (release && pids.length) await this.closeIdleQuery(session);
    return pids;
  }

  async disconnect(id) {
    const session = this.get(id);
    if (!session) return { status: "disconnected" };
    if (session.turnState !== "idle" || session.currentTurnId) {
      const error = new Error("Claude Session still has an active Turn.");
      error.code = "SESSION_BUSY";
      throw error;
    }
    this.resolveAllPendingChoices(session, "Session runtime released after archival.");
    await this.closeIdleQuery(session);
    this.sessions.delete(id);
    return { status: "disconnected" };
  }

  async reconnect(id, options = {}) {
    if (this.get(id)) {
      const session = this.get(id);
      if (options.runtimeOptions) {
        const nextRuntimeOptions = normalizeClaudeRuntimeOptions(options.runtimeOptions);
        const runtimeChanged = JSON.stringify(session.runtimeOptions ?? {}) !== JSON.stringify(nextRuntimeOptions);
        if (runtimeChanged) {
          if (session.turnState !== "idle" || session.currentTurnId) {
            const error = new Error("Claude Tool configuration cannot refresh during an active Turn.");
            error.code = "PROVIDER_TOOL_REFRESH_DURING_TURN";
            throw error;
          }
          const previousQuery = session.query;
          const previousQueryTask = session.queryTask;
          await previousQuery?.close?.();
          if (previousQueryTask) await previousQueryTask.catch(() => {});
          if (session.query === previousQuery) session.query = null;
          if (session.queryTask === previousQueryTask) session.queryTask = null;
          session.runtimeOptions = nextRuntimeOptions;
        }
        if (options.startQuery !== false) await this.ensureQueryStarted(session);
      }
      return this.toSessionSummary(session);
    }
    const stored = options.storedSession ?? await this.storedSession(id);
    if (!stored || stored.external?.provider !== "claude-sdk") {
      return null;
    }
    const raw = stored.rawStatus ?? {};
    const storedItems = await this.store?.getItems(stored.id, this.maxItems, "claude-sdk") ?? [];
    let agentSessionId = stored.external?.agentSessionId ?? raw.agentSessionId ?? null;
    const logical = await this.store?.getLogicalSessionByLegacySessionId?.(stored.id);
    const activeBindingId = options.bindingId ?? logical?.activeBinding?.bindingId ?? null;
    const currentBindingHasConversation = activeBindingId
      ? typeof this.store?.hasSessionTurnForBinding === "function"
        ? await this.store.hasSessionTurnForBinding(stored.id, activeBindingId)
        : storedItems.some((item) => item.bindingId === activeBindingId
          && ["agentMessage", "userMessage"].includes(item.type))
      : storedItems.some((item) => ["agentMessage", "userMessage"].includes(item.type));
    if (!agentSessionId && currentBindingHasConversation) {
      agentSessionId = await recoverClaudeSessionIdentity({
        configDirectory: this.environment()?.CLAUDE_CONFIG_DIR,
        cwd: stored.external?.cwd, logicalSessionId: logical?.logicalSessionId
      });
      if (!agentSessionId) throw Object.assign(new Error("Claude Session identity could not be verified; refusing to start a new conversation."), {
        code: "PROVIDER_SESSION_UNAVAILABLE", safeToRetry: true
      });
    }
    const session = {
      id,
      title: stored.title || "Claude Code",
      agentName: stored.agent || "Claude Code",
      sessionKind: stored.sessionKind,
      provider: "claude-sdk",
      accent: stored.accent || "amber",
      command: "claude-sdk",
      args: [],
      cwd: stored.external?.cwd || raw.cwd || defaultWorkspacePath(),
      sandbox: raw.sandbox ?? "workspace-write",
      approvalPolicy: raw.approvalPolicy ?? "on-request",
      permissionMode: raw.permissionMode ?? claudePermissionMode(raw.sandbox, raw.approvalPolicy),
      createdAt: stored.createdAt,
      updatedAt: new Date().toISOString(),
      status: ["running", "blocked", "failed", "cancelled"].includes(stored.status)
        ? "complete"
        : stored.status,
      archived: stored.archived === true,
      pinned: stored.pinned === true,
      sortOrder: stored.sortOrder ?? null,
      agentSessionId,
      currentModel: stored.external?.currentModel ?? raw.currentModel ?? null,
      currentReasoningLevel: normalizeClaudeEffortLevel(
        stored.external?.currentReasoningLevel ?? raw.currentReasoningLevel
      ),
      initialPrompt: raw.initialPrompt ?? "",
      phase: agentSessionId ? "reconnecting" : "ready",
      connectionReady: true,
      lastInputAt: raw.lastInputAt ?? null,
      lastOutputAt: raw.lastOutputAt ?? null,
      nextItemSeq: Number(raw.nextItemSeq ?? 1),
      nextTurnSeq: Number(raw.nextTurnSeq ?? 1),
      currentTurnId: null,
      items: [],
      pendingChoice: null,
      pendingDecision: null,
      pendingChoices: new Map(),
      query: null,
      queryTask: null,
      interruptRequested: false,
      turnState: "idle",
      streamingAssistant: null
    };
    session.runtimeOptions = options.runtimeOptions
      ? normalizeClaudeRuntimeOptions(options.runtimeOptions)
      : null;
    // Product history is Corptie-owned. Reconnect restores only the durable
    // Corptie Timeline and never imports the Provider-native transcript.
    session.items = storedItems.slice(-this.maxItems);
    session.nextItemSeq = Math.max(session.nextItemSeq, nextSeqFromItems(session.items));
    session.nextTurnSeq = Math.max(session.nextTurnSeq, nextTurnSeqFromItems(session.id, session.items));
    this.sessions.set(id, session);
    await this.persistSessionIdentity(session);
    const startQuery = options.startQuery !== false;
    console.log(`[claude-acp] reconnecting id=${id} resume=${agentSessionId ?? "fresh"} startQuery=${startQuery}`);
    if (startQuery && options.runtimeOptions) {
      // Explicit runtime preparation must finish before tool observation, even
      // for a restored binding that has not acquired an ACP Session id yet.
      await this.ensureQueryStarted(session);
    } else if (agentSessionId && startQuery) {
      await this.ensureQueryStarted(session);
    }
    return this.toSessionSummary(session);
  }

  async probeBinding(id) {
    await this.reconnect(id, { startQuery: false });
    const session = this.get(id);
    if (!session) {
      const error = new Error("Claude Provider Session was not found.");
      error.code = "PROVIDER_SESSION_UNAVAILABLE";
      error.safeToRetry = true;
      throw error;
    }
    // Opening the ACP session is Claude's concrete resume/readiness boundary.
    // It performs no Turn and consumes no user message.
    await this.ensureQueryStarted(session);
    return { ready: true, providerSessionId: id };
  }

  respondToChoice(id, input = {}) {
    const session = this.get(id);
    if (!session) {
      throw new Error("Claude session not found");
    }
    const choiceId = String(input.choiceId || input.itemId || "").trim();
    const pendingDecision = choiceId
      ? session.pendingChoices?.get(choiceId)
      : latestPendingDecision(session);
    const options = pendingDecision?.choice?.options ?? [];
    const optionIndex = Number.isInteger(input.optionIndex)
      ? input.optionIndex
      : options.findIndex((option) => option.id === input.optionId);
    const option = optionIndex >= 0 ? options[optionIndex] : null;
    if (!option || !pendingDecision) {
      if (choiceId && isChoiceItemAlreadyHandled(session, choiceId)) {
        return this.toSessionSummary(session);
      }
      throw new Error("No active Claude choice prompt");
    }

    const resolution = { optionId: option.id };
    pendingDecision.resolve(resolution);
    session.pendingChoices?.delete(pendingDecision.choice.id);
    session.pendingChoice = latestPendingChoice(session);
    session.pendingDecision = latestPendingDecision(session);
    session.turnState = hasPendingChoices(session) ? "requires_action" : "running";
    session.phase = hasPendingChoices(session) ? "waiting_approval" : "working";
    session.updatedAt = new Date().toISOString();
    this.markPendingChoiceItemsSelected(session, option.id, pendingDecision.choice.id);
    return this.toSessionSummary(session);
  }

  async ensureQueryStarted(session) {
    if (session.query) return session.query;
    if (session.queryStartTask) return session.queryStartTask;
    const startWorkerSession = (async () => {
      const { additionalDirectories, mcpServers, systemPrompt, ...runtime } = await this.runtimeOptionsFor(session);
      const instructions = typeof systemPrompt === "string" ? systemPrompt : systemPrompt?.append;
      let conversation;
      conversation = await openAcpConversation({
        providerId: "claude-sdk", cwd: session.cwd, env: this.environment(), executable: this.executable?.(),
        clientCapabilities: { elicitation: { form: {}, url: {} } },
        onUpdate: update => projectAcpUpdate(this, session, update),
        onPermission: ({ params, signal }) => this.requestAcpPermission(session, params, signal),
        onElicitation: ({ params, signal }) => this.handleElicitation(session, params, { signal }),
        onDisconnect: () => {
          if (session.query === conversation) session.query = null;
          this.emitProviderEvent(session, { type: "provider.error", willRetry: false,
            error: { code: "PROVIDER_CONNECTION_LOST", message: "Claude ACP 连接已断开。", retryable: true } });
        }
      }, { cwd: session.cwd, sessionId: session.agentSessionId, mcpServers: acpMcpServers(mcpServers),
        additionalDirectories, systemPrompt: instructions ? { mode: typeof systemPrompt === "string" ? "override" : "append",
          content: [{ type: "text", text: instructions }] } : undefined,
        metadata: { claudeCode: { options: { ...runtime, ...this.connectionOptions?.() } } }
      }, this.connect);
      try {
        await conversation.setMode(session.permissionMode);
        if (session.currentModel) await conversation.configure("model", session.currentModel);
        if (session.currentReasoningLevel) await conversation.configure("thought_level", session.currentReasoningLevel);
        session.agentSessionId = conversation.id;
        await this.persistSessionIdentity(session);
        session.query = conversation;
        return conversation;
      } catch (error) {
        conversation.close();
        throw error;
      }
    })();
    session.queryStartTask = startWorkerSession;
    try {
      const startedQuery = await startWorkerSession;
      console.log("[claude-acp] query startup", JSON.stringify({
        sessionId: session.id, agentSessionId: session.agentSessionId ?? null, status: "started"
      }));
      return startedQuery;
    } catch (error) {
      if (!session.interruptRequested && error?.name !== "AbortError") logError("claude-sdk.query-startup", error, { sessionId: session.id });
      console.error("[claude-acp] query startup", JSON.stringify({
        sessionId: session.id, agentSessionId: session.agentSessionId ?? null, status: "failed"
      }));
      throw error;
    } finally {
      if (session.queryStartTask === startWorkerSession) session.queryStartTask = null;
    }
  }

  async runtimeOptionsFor(session) {
    // An empty object means "the Tool Host had nothing to attach yet", never a
    // complete configuration: normalizeClaudeRuntimeOptions({}) is {}, and {} is
    // truthy, so a bare check here would cache the empty result for the whole
    // Session and silently drop every Corptie tool with no way to recover.
    if (hasRuntimeOptionValues(session.runtimeOptions)) return session.runtimeOptions;
    if (typeof this.resolveRuntimeOptions !== "function") return session.runtimeOptions ?? {};
    session.runtimeOptions = normalizeClaudeRuntimeOptions(
      await this.resolveRuntimeOptions(session.id)
    );
    return session.runtimeOptions;
  }

  async runBackgroundPrompt(input = {}) {
    return runClaudeBackgroundPrompt(input, {
      connect: this.connect, executable: this.executable, connectionOptions: this.connectionOptions, environment: this.environment
    });
  }

  requestAcpPermission(session, request, signal) {
    const cancelled = { outcome: { outcome: "cancelled" } };
    if (signal?.aborted || !request.options?.length) return cancelled;
    const id = session.id + ":choice:" + session.nextItemSeq;
    const choice = { id, kind: "acp", title: request.toolCall.title ?? "Tool",
      text: request.toolCall.title ?? "", options: request.options.map((entry, index) => ({
        id: entry.optionId, label: entry.name, index, selected: false, role: entry.kind === "allow_always"
          ? "approve_always" : entry.kind === "allow_once" ? "approve" : "deny"
      })) };
    session.turnState = "requires_action";
    session.phase = "waiting_approval";
    this.appendItem(session, { ...choice, type: "choice", status: "pending" });
    return new Promise(resolve => {
      const abort = () => {
        session.pendingChoices.delete(id);
        session.pendingChoice = latestPendingChoice(session);
        session.pendingDecision = latestPendingDecision(session);
        resolve(cancelled);
      };
      const pending = { choice, turnId: session.currentTurnId, resolve: selection => {
        signal?.removeEventListener("abort", abort);
        resolve(choice.options.some(entry => entry.id === selection?.optionId)
          ? { outcome: { outcome: "selected", optionId: selection.optionId } } : cancelled);
      } };
      session.pendingChoices.set(id, pending);
      session.pendingChoice = choice;
      session.pendingDecision = pending;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  settleClaudeResult(session, result) {
    this.expireInteractions(session);
    session.turnState = "idle";
    session.phase = result.succeeded ? "ready" : "failed";
    session.status = result.succeeded ? "complete" : "failed";
    finalizeClaudeTurnItems(
      session,
      result.turnId,
      result.succeeded ? "complete" : "failed"
    );
    if (!result.notified) {
      result.notified = true;
      const finalItem = session.items.findLast(item => item.turnId === result.turnId
        && item.type === "agentMessage" && item.presentationRole === "final_answer");
      if (finalItem) this.emitProviderEvent(session, {
        type: "assistant.message.completed", turnId: result.turnId, item: { ...finalItem }
      });
      this.notifyTurnSettled(session, {
        turnId: result.turnId,
        status: result.succeeded ? "completed" : "failed",
        error: result.succeeded ? null : {
          code: result.failure?.code ?? "CLAUDE_REQUEST_FAILED",
          message: result.text,
          retryable: result.failure?.retryable === true
        }
      });
    }
  }

  updateStreamingAssistant(session, text, options = {}) {
    const value = String(text ?? "");
    if (!value) return null;
    const existing = session.streamingAssistant;
    if (!existing) {
      const item = this.appendItem(session, {
        // A Turn can contain many assistant messages separated by tool calls.
        // Only deltas of this message share an id, never the entire Turn.
        id: `${session.id}:stream:${session.currentTurnId ?? session.nextTurnSeq}:${session.nextItemSeq}`,
        ...timelineItem({
          type: "agentMessage",
          agentName: session.agentName || "Claude Code",
          canonical: { text: value },
          presentationRole: "commentary"
        }),
        ...(options.providerMessageId ? { rawMetadataJSON: JSON.stringify({ forkPoint: { messageId: options.providerMessageId } }) } : {})
      });
      session.streamingAssistant = { itemId: item.id, text: value };
      return item;
    }
    const index = session.items.findIndex((item) => item.id === existing.itemId);
    if (index < 0) {
      session.streamingAssistant = null;
      return this.updateStreamingAssistant(session, value, options);
    }
    const item = {
      ...session.items[index],
      text: value,
      ...(options.providerMessageId ? { rawMetadataJSON: JSON.stringify({
        ...JSON.parse(session.items[index].rawMetadataJSON ?? "{}"),
        forkPoint: { messageId: options.providerMessageId }
      }) } : {}),
      // ACP message completion closes a message, not the product Turn.
      // Formal-answer promotion happens only when the Turn settles.
      presentationRole: "commentary"
    };
    session.items[index] = item;
    session.streamingAssistant = { itemId: item.id, text: value };
    this.emitProviderEvent(session, {
      type: "assistant.message.delta",
      turnId: item.turnId,
      itemId: item.id,
      item,
      occurredAt: session.updatedAt
    });
    return item;
  }

  toDetail(session) {
    return claudeSessionDetail(session, this.maxItems);
  }

  toSessionSummary(session) {
    return claudeSessionSummary(session, session, this.toDetail(session));
  }

  appendItem(session, item) {
    return this.timelineWriter.appendItem(session, item);
  }

  markPendingChoiceItemsSelected(session, optionId, choiceId = null) {
    session.items = session.items.map((item) => {
      if (item.type !== "choice" || !Array.isArray(item.options) || item.status === "selected") {
        return item;
      }
      if (choiceId && item.id !== choiceId) {
        return item;
      }
      return {
        ...item,
        status: "selected",
        options: item.options.map((option) => ({
          ...option,
          selected: option.id === optionId
        }))
      };
    });
    for (const item of session.items) {
      if (item.type === "choice" && item.status === "selected" && (!choiceId || item.id === choiceId)) {
        this.emitProviderEvent(session, {
          type: "approval.resolved",
          turnId: item.turnId,
          itemId: item.id,
          item,
          occurredAt: session.updatedAt
        });
      }
    }
  }

  resolveAllPendingChoices(session, message) {
    this.expireInteractions(session);
    for (const pendingDecision of session.pendingChoices?.values?.() ?? []) {
      pendingDecision.resolve(null);
    }
    session.pendingChoices?.clear?.();
    if (session.pendingDecision) {
      session.pendingDecision.resolve(null);
    }
    session.pendingChoice = null;
    session.pendingDecision = null;
  }

  async handleElicitation(session, request, options = {}) {
    try {
      return await this.waitForInteraction(session, elicitationInput(request), input => {
        const response = elicitationResponse(request, input);
        // Claude exposes MCP ElicitResult (optional object), whereas Codex
        // app-server requires an explicit nullable content field.
        return response.content == null ? { action: response.action } : response;
      }, options.signal);
    } catch (error) {
      this.appendItem(session, timelineNotice({
        kind: "unsupportedInteraction", text: "外部工具的表单无法安全展示，已取消请求。"
      }));
      return { action: "cancel" };
    }
  }

  waitForInteraction(session, model, translate, signal) {
    if (signal?.aborted) return Promise.resolve(translate({ action: "cancel" }));
    session.pendingInteractions ??= new Map();
    session.turnState = "requires_action";
    session.phase = "waiting_approval";
    const item = this.appendItem(session, {
      ...timelineItem({ type: "userInput", canonical: { text: model.questions[0].question }, status: "pending" }),
      userInput: model,
      rawMetadataJSON: JSON.stringify({ userInput: model })
    });
    return new Promise(resolve => {
      const abort = () => this.settleInteraction(session, item.id, "expired", translate({ action: "cancel" }));
      session.pendingInteractions.set(item.id, { model, translate, resolve,
        cleanup: () => signal?.removeEventListener("abort", abort) });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  respondToUserInput(id, input) {
    const session = this.get(id);
    if (!session) throw Object.assign(new Error("Session not found."), { code: "USER_INPUT_NOT_PENDING" });
    const pending = session.pendingInteractions?.get(input.itemId);
    if (!pending) throw Object.assign(new Error("Question is no longer pending."), { code: "USER_INPUT_NOT_PENDING" });
    if (input.action !== "cancel" && !validateInteractionAnswers(pending.model, input.answers)) throw interactionError();
    const response = pending.translate(input);
    this.settleInteraction(session, input.itemId, input.action === "cancel" ? "cancelled" : "submitted", response);
    return this.toSessionSummary(session);
  }

  settleInteraction(session, id, status, response) {
    const pending = session.pendingInteractions?.get(id);
    if (!pending) return;
    session.pendingInteractions.delete(id);
    pending.cleanup();
    const index = session.items.findIndex(item => item.id === id);
    if (index >= 0) {
      const item = { ...session.items[index], status };
      session.items[index] = item;
      this.emitProviderEvent(session, { type: status === "submitted" ? "interaction.submitted" : "interaction.resolved",
        turnId: item.turnId, itemId: id, item, occurredAt: new Date().toISOString() });
    }
    pending.resolve(response);
  }

  expireInteractions(session) {
    for (const [id, pending] of session.pendingInteractions ?? []) {
      this.settleInteraction(session, id, "expired", pending.translate({ action: "cancel" }));
    }
  }

  notifyTurnSettled(session, event) {
    if (typeof this.onTurnSettled !== "function") return;
    const hasAgentMessage = session.items.some((item) =>
      item.turnId === event.turnId
      && item.type === "agentMessage"
      && item.presentationRole === "final_answer"
      && typeof item.text === "string"
      && item.text.trim().length > 0
    );
    queueMicrotask(() => Promise.resolve(this.onTurnSettled({
      providerSessionId: session.id,
      session: this.toSessionSummary(session),
      hasAgentMessage,
      ...event
    })).catch((error) => {
      if (error?.name !== "AbortError") logError("claude-sdk.turn-settled-callback", error, { sessionId: session.id });
    }));
  }

  emitProviderEvent(session, event) {
    if (typeof this.onProviderEvent !== "function" || !event?.type) return;
    queueMicrotask(() => Promise.resolve(this.onProviderEvent({
      providerSessionId: session.id,
      providerEventId: event.providerEventId ?? null,
      turnId: event.turnId ?? session.currentTurnId ?? null,
      itemId: event.itemId ?? event.item?.id ?? null,
      occurredAt: event.occurredAt ?? session.updatedAt,
      ...event
    })).catch((error) => {
      if (error?.name !== "AbortError") logError("claude-sdk.provider-event-callback", error, { sessionId: session.id, operation: event.type });
    }));
  }
}



function latestPendingDecision(session) {
  const values = Array.from(session.pendingChoices?.values?.() ?? []);
  return values.length > 0 ? values[values.length - 1] : null;
}

function latestPendingChoice(session) {
  return latestPendingDecision(session)?.choice ?? null;
}

function isChoiceItemAlreadyHandled(session, choiceId) {
  return session.items.some((item) => item.id === choiceId && item.type === "choice" && item.status === "selected");
}



function nextSeqFromItems(items = []) {
  return items.length + 1;
}

function nextTurnSeqFromItems(sessionId, items = []) {
  let max = 0;
  const pattern = new RegExp(`^${escapeRegExp(sessionId)}:turn:(\\d+)$`);
  for (const item of items) {
    const match = String(item.turnId ?? "").match(pattern);
    if (match) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return max + 1;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasRuntimeOptionValues(options) {
  return Boolean(options) && typeof options === "object" && Object.keys(options).length > 0;
}
