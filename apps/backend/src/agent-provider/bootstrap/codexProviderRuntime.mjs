import { unsupportedAudio, voiceClips } from "../../application/voiceClip.mjs";
import { acpNoticeItem, acpContentText, acpToolContentText, acpPlanSnapshot } from "../../adapters/acpTimeline.mjs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { sessionBusyBeforeDispatch } from "../../utils/dispatchDecision.mjs";
import { isDeepStrictEqual, promisify } from "node:util";
import { measureCurrentStartup } from "../../utils/startupTiming.mjs";
import { createRequire } from "node:module";
import Ajv from "ajv";
import { join } from "node:path";
import { runCodexStateOperation } from "../../runtime/codexStateWorkerRunner.mjs";
import { codexUserInputItem } from "../../adapters/codexUserInput.mjs";
import { acpTurnUsage } from "../../adapters/turnTokenUsage.mjs";
import { asyncQuestionInput, elicitationInput, elicitationResponse } from "../../application/structuredInteraction.mjs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { acpMcpServers, acpPromptContent, openAcpConversation } from "../../adapters/acpConversation.mjs";
import { connectAcpAgent } from "../../adapters/acpConnection.mjs";
import { CodexLiveThreadCache, recoverCodexAnswers } from "../../adapters/codexLiveThreadCache.mjs";
import { acpPermissionItem } from "../../adapters/codexApprovalProtocol.mjs";
import { codexNoToolsConfig } from "../../adapters/codexNoToolsPolicy.mjs";
import { normalizeCodexSandbox } from "../../utils/codexPermissions.mjs";
import { codexFastModeOption } from "../../utils/codexRuntimeConfig.mjs";
import { providerSafeToolText } from "../../utils/providerRawMetadata.mjs";

import { logError } from "../../utils/errorDiagnostics.mjs";

const runFile = promisify(execFile);
const require = createRequire(import.meta.url);
const resolveOption = value => typeof value === "function" ? value() : value;
const unsupported = operation => Object.assign(new Error(`ACP does not expose ${operation}.`), { code: "CAPABILITY_UNSUPPORTED" });
const localCommand = Symbol("ACP local command");

// Retain the start and complete trailing lines within the timeline preview budget.
// Redact after joining chunks: a credential can straddle two notifications.
function appendOutput(buffer, data) {
  const text = (buffer?.tail ?? "") + data;
  if (text.length <= (buffer?.head === undefined ? 2000 : 1000)) return { head: buffer?.head, tail: text };
  // Copy both slices so a tiny preview cannot retain a huge backing string.
  return { head: buffer?.head ?? Buffer.from(text.slice(0, 990)).toString(),
    tail: Buffer.from(text.slice(-1000)).toString() };
}

function commandPreview({ head, tail }) {
  if (head === undefined) return providerSafeToolText(tail);
  const firstNewline = tail.indexOf("\n");
  return providerSafeToolText(head + "\n…\n" + (firstNewline < 0 ? "" : tail.slice(firstNewline + 1)));
}

export async function readRateLimitsWithEnvironment(environment, command) {
  const env = { ...environment, CODEX_PATH: command };
  delete env.CORPTIE_ACP_ACCOUNT_AUTH;
  delete env.APP_SERVER_LOGS;
  const { stdout } = await runFile(process.execPath, [require.resolve("@agentclientprotocol/codex-acp"), "corptie-read-quota"],
    { env, timeout: 25_000, maxBuffer: 1024 * 1024 });
  const quota = JSON.parse(stdout);
  if (!quota?.rateLimits && !Object.keys(quota?.rateLimitsByLimitId ?? {}).length) {
    throw new Error("Codex returned no rate limit windows");
  }
  return { ...quota, available: true };
}

function protectLiteralPrompt(content, command) {
  if (!command && content[0]?.type === "text" && content[0].text.trimStart().startsWith("/")) {
    content.unshift({ type: "text", text: "User message follows." });
  }
}
const cancelled = () => ({ outcome: { outcome: "cancelled" } });

export class CodexProviderRuntime {
  constructor(options = {}) {
    this.options = options;
    this.client = this;
    this.sessions = new Map();
    this.threadResumeFingerprints = new Map();
    this.threadResumePromises = new Map();
    this.serverRequestsByThread = new Map();
    this.freshThreadIds = new Set();
    this.pendingWarmups = new Set();
    this.cache = new CodexLiveThreadCache({ expireTurnRequests: id => this.expirePermissions(id) });
    this.connect = options.connect ?? connectAcpAgent;
  }

  get transport() { return { initialized: this.sessions.size > 0 }; }

  async connectionOptions(input = {}) {
    const env = await resolveOption(this.options.env);
    const storage = await resolveOption(this.options.storageEnvironment);
    const { mcp_servers, ...config } = input.config ?? {};
    const separateAccount = this.options.externalAuthentication || (storage?.CODEX_HOME && storage.CODEX_HOME !== env.CODEX_HOME);
    if (separateAccount && !this.options.executionAuthentication) throw new Error("缺少所选 Codex 账号的认证入口。");
    return { onUpdate() {}, executionAuthentication: separateAccount ? this.options.executionAuthentication : undefined, providerId: "codex-app-server", cwd: input.cwd ?? tmpdir(),
      executable: await resolveOption(this.options.command), signal: input.signal,
      clientCapabilities: { plan: {}, session: { compaction: {} }, elicitation: { form: {}, url: {} },
        _meta: { terminal_output_delta: true, jetbrains: { air: { version: 1, capabilities: ["sessionIndex"] } } } },
      env: { ...env, ...(storage?.CODEX_HOME ? { CODEX_HOME: storage.CODEX_HOME, CODEX_SQLITE_HOME: storage.CODEX_SQLITE_HOME ?? storage.CODEX_HOME } : {}),
        ...(input.modelProvider ? { MODEL_PROVIDER: input.modelProvider } : {}), CODEX_CONFIG: JSON.stringify({ ...JSON.parse(env.CODEX_CONFIG || "{}"), ...config }) } };
  }

  async initialize() {
    const connection = await this.connect(await this.connectionOptions());
    try { return connection.handshake; } finally { connection.close(); }
  }

  connectRouted(options, route) {
    return measureCurrentStartup("codex.acp.initialize", () => this.connect({ ...options,
      onUpdate: event => route.onUpdate?.(event),
      onPermission: request => route.onPermission(request),
      onElicitation: request => route.onElicitation(request),
      onDisconnect: error => route.onDisconnect(error)
    }));
  }

  // One startup attempt owns this transport until open() takes it. No session,
  // workspace instructions, tools or permission decisions during the handshake.
  async warmSessionRuntime({ signal, ...input }) {
    const options = await this.connectionOptions(input);
    signal.throwIfAborted();
    const pending = new AbortController();
    let connection;
    const discard = () => {
      if (!this.pendingWarmups.delete(discard)) return;
      signal.removeEventListener("abort", discard);
      if (connection) connection.close();
      else pending.abort();
    };
    const route = { onDisconnect: discard, onPermission: cancelled, onElicitation: () => ({ action: "cancel" }) };
    this.pendingWarmups.add(discard);
    signal.addEventListener("abort", discard, { once: true });
    try {
      connection = await this.connectRouted({ ...options, signal: pending.signal }, route);
      if (pending.signal.aborted) { connection.close(); return null; }
    } catch (error) {
      discard();
      throw error;
    }
    return {
      take: (runtime, actual) => {
        if (runtime !== this || actual.signal || actual.cwd !== options.cwd ||
            actual.executable !== options.executable || !isDeepStrictEqual(actual.env, options.env)) {
          discard();
          return null;
        }
        if (!this.pendingWarmups.delete(discard)) return null;
        signal.removeEventListener("abort", discard);
        return { connection, route };
      }
    };
  }

  emit(record, method, params) {
    const event = { method, params: { threadId: record.id, turnId: record.turn?.id, ...params } };
    this.cache.captureLiveItem(method === "corptie/acpItemUpdated" ? { ...event, method: "item/started" } : event);
    this.options.onNotification?.(event);
  }

  async open(input, sessionId, fork = false, previous = null) {
    if (input.executionPolicy === "no-tools") throw unsupported("no-tools outside an isolated background session");
    const record = { cwd: input.cwd ?? tmpdir(), turn: null, policy: input.approvalPolicy,
      fingerprint: fingerprint(input), usage: previous?.usage ?? null, lastTurn: previous?.lastTurn ?? null, messageIds: previous?.messageIds ?? new Map() };
    record.gatewayBindingId = input.dynamicToolMetadata?.providerBindingId ?? null;
    const instructionSources = input.instructionSources ?? [];
    const instructions = [input.developerInstructions, ...await Promise.all(instructionSources.map(path => readFile(path, "utf8")))]
      .filter(Boolean).join("\n\n");
    // The pinned adapter can rebind MCP on a live empty session but cannot
    // replace its system prompt until the first user turn has been persisted.
    const preserveFreshPrompt = previous && this.freshThreadIds.has(sessionId) && previous.cwd === record.cwd;
    record.instructions = preserveFreshPrompt ? previous.instructions : instructions;
    record.pendingInstructions = preserveFreshPrompt && instructions && instructions !== record.instructions ? instructions : null;
    const setup = { cwd: record.cwd, sessionId, fork, forkMessageId: input.forkMessageId,
      mcpServers: acpMcpServers(input.config?.mcp_servers),
      additionalDirectories: input.runtimeWorkspaceRoots?.filter(path => path !== record.cwd),
      systemPrompt: record.instructions ? { mode: "append", content: [{ type: "text", text: record.instructions }] } : undefined };
    try {
      record.conversation = await openAcpConversation({
        ...await this.connectionOptions(input),
        onUpdate: update => this.update(record, update),
        onPermission: request => this.permission(record, request),
        onElicitation: request => this.elicitation(record, request),
        onDisconnect: () => this.release(record)
      }, setup, async options => {
        // Resume on the attachment's process. An unprompted thread exists only
        // there, and an active history writer cannot be opened by a second CLI.
        const prepared = !sessionId && input.runtimeWarmup
          ? await measureCurrentStartup("codex.acp.claim-warmup", async () => (await input.runtimeWarmup)?.take(this, options))
          : null;
        const route = record.route = previous?.route ?? prepared?.route ?? {};
        route.onUpdate = event => {
          if (!record.conversation && ["available_commands_update", "session_info_update"].includes(event.update.sessionUpdate)) {
            (record.setupUpdates ??= []).push(event);
          } else options.onUpdate(event);
        };
        route.onPermission = options.onPermission;
        route.onElicitation = options.onElicitation;
        route.onDisconnect = options.onDisconnect;
        record.connection = previous?.connection ?? prepared?.connection ?? await this.connectRouted(options, route);
        return record.connection;
      });
      for (const event of record.setupUpdates ?? []) {
        if (event.sessionId === record.conversation.id) this.update(record, event.update);
      }
      delete record.setupUpdates;
      record.id = record.conversation.id;
      if (sessionId && !fork && record.id !== sessionId) throw new Error("ACP resumed a different session");
      record.commands ??= new Set(record.conversation.setup.availableCommands?.map(command => command.name));
      await this.configure(record, input);
      this.sessions.set(record.id, record);
      this.threadResumeFingerprints.set(record.id, record.fingerprint);
      if (!sessionId) this.freshThreadIds.add(record.id);
      const speed = codexFastModeOption(record.conversation.configOptions)?.currentValue;
      record.summary = { thread: { id: record.id, cwd: record.cwd,
        currentServiceTier: speed === true || speed === "on" ? "priority" : "default" }, cwd: record.cwd, model: input.model,
        recoveryAttemptId: input.recoveryAttemptId, instructionSources, runtimeWorkspaceRoots: input.runtimeWorkspaceRoots,
        sandbox: input.sandboxPolicy ?? input.sandbox, approvalPolicy: input.approvalPolicy };
      return record.summary;
    } catch (error) {
      record.connection?.close();
      // codex-acp 2.12.1 exposes the native missing-rollout error on resume,
      // while load returns the ACP resource-not-found response.
      const missing = (error.code === -32002 && error.data?.sessionId === sessionId)
        || (error.code === -32603 && error.data?.details === `no rollout found for thread id ${sessionId}`);
      if (sessionId && !fork && missing) {
        throw Object.assign(new Error("Codex session is missing", { cause: error }),
          { code: "PROVIDER_SESSION_UNAVAILABLE", safeToRetry: true, dispatchState: "not_sent", canRecreateUnprompted: true });
      }
      if (sessionId && error.code === -32603 && typeof error.data?.details === "string") {
        const ancestor = /^invalid paginated history lineage for ([a-f0-9-]{36}): missing source rollout$/i.exec(error.data.details);
        if (ancestor) {
          throw Object.assign(new Error(`Codex 无法读取父线程 ${ancestor[1]} 的历史文件，当前会话历史未能加载。`, { cause: error }),
            { code: "PROVIDER_HISTORY_SOURCE_UNAVAILABLE", dispatchState: "not_sent" });
        }
      }
      throw error;
    }
  }

  async startThread(input = {}) {
    if (!input.recoveryAttemptId) return this.open(input);
    // Codex only persists a new thread after its first prompt. Fork a completed
    // isolated checkpoint so the replacement already has a durable rollout.
    const marker = "CORPTIE_RECOVERY_STABILIZED_" + input.recoveryAttemptId;
    return this.runBackground({ executionPolicy: "no-tools", model: input.model,
      timeoutMs: input.timeoutMs ?? 90000, prompt: "Reply exactly " + marker }, async ({ text, threadId }) => {
      if (text.trim() !== marker) throw new Error("Codex did not acknowledge the recovery checkpoint");
      return this.open(input, threadId, true);
    });
  }
  resumeThread(id, input) { return this.ensureThreadResumed(id, input); }
  inspectThreadResume(id, input = {}) {
    const record = this.sessions.get(id);
    return { ready: Boolean(record && (input.bindingReadinessProbe
      ? record.cwd === input.cwd : (record.fingerprint === fingerprint(input)
        && record.gatewayBindingId === (input.dynamicToolMetadata?.providerBindingId ?? null)))),
      canRetryVerification: !this.threadResumePromises.has(id) };
  }
  hasFreshStartupGateway(id, cwd, roots, _sessionId, bindingId) {
    const record = this.sessions.get(id);
    return Boolean(bindingId && record?.gatewayBindingId === bindingId
      && this.freshThreadIds.has(id) && record.cwd === cwd
      && JSON.stringify(record.summary.runtimeWorkspaceRoots ?? [cwd]) === JSON.stringify(roots ?? [cwd]));
  }
  async ensureThreadResumed(id, input = {}) {
    if (this.threadResumePromises.has(id)) {
      await this.threadResumePromises.get(id);
      return this.ensureThreadResumed(id, input);
    }
    if (!input.refreshMcp && !(!this.freshThreadIds.has(id) && this.sessions.get(id)?.pendingInstructions) && this.inspectThreadResume(id, input).ready) return { ...this.requireRecord(id).summary, alreadyLoaded: true };
    const old = this.sessions.get(id);
    if (old?.turn) throw sessionBusyBeforeDispatch("Codex session is busy");
    const operation = this.open(input, id, false, old);
    this.threadResumePromises.set(id, operation);
    try {
      return await operation;
    } catch (error) {
      await this.release(old);
      throw error;
    } finally { this.threadResumePromises.delete(id); }
  }

  forkThread(id, input = {}) {
    const message = input.forkMessageId ?? this.sessions.get(id)?.messageIds.get(input.lastTurnId);
    if (input.lastTurnId && !message) throw unsupported("the selected fork message");
    return this.open({ ...input, forkMessageId: message }, id, true);
  }

  async configure(record, input) {
    const session = record.conversation;
    const sandbox = input.sandbox ?? input.sandboxPolicy?.type;
    if (sandbox) {
      const mode = normalizeCodexSandbox(sandbox);
      if (mode !== record.mode) {
        await session.setMode(mode === "danger-full-access" ? "agent-full-access" : mode);
        record.mode = mode;
      }
    }
    record.policy = input.approvalPolicy ?? record.policy;
    if (input.model) await session.configure("model", input.model);
    const effort = input.reasoningEffort ?? input.config?.model_reasoning_effort;
    if (effort) await session.configure("thought_level", effort);
    if (input.serviceTier !== undefined) {
      const fast = ["fast", "priority"].includes(input.serviceTier);
      if (!fast && ![null, "default", "standard"].includes(input.serviceTier)) throw unsupported("service tier " + input.serviceTier);
      // A model switch can add or remove the selector after session setup.
      const option = codexFastModeOption(session.configOptions);
      if (!option) {
        if (fast) throw unsupported("Fast mode for the selected model");
        return;
      }
      const value = option.type === "boolean" ? fast : (fast ? "on" : "off");
      await session.configure("speed", value, option.id);
      if (codexFastModeOption(session.configOptions)?.currentValue !== value) {
        throw Object.assign(new Error("Codex did not confirm the selected Fast mode."), {
          code: "SERVICE_TIER_CONFIGURATION_UNCONFIRMED", statusCode: 409
        });
      }
    }
  }

  requireRecord(id) {
    const record = this.sessions.get(id);
    if (!record) throw Object.assign(new Error("Codex session requires attachment"), { code: "PROVIDER_SESSION_NOT_ATTACHED" });
    return record;
  }
  async configureNextTurn(id, settings, status, prepare) {
    // startTurn applies saved settings after attachment. Only validate immediately
    // when this runtime already owns an idle conversation.
    const record = this.sessions.get(id);
    if (!record || record.turn || status === "running" || status === "blocked") return;
    try {
      await prepare();
      if (!this.sessions.get(id)?.turn) await this.updateThreadSettings(id, settings);
    } catch (error) {
      if (error.code !== "SESSION_BUSY" || !this.sessions.get(id)?.turn) throw error;
    }
  }
  updateThreadSettings(id, input) {
    const record = this.requireRecord(id);
    if (record.turn) throw Object.assign(new Error("Codex settings require an idle session"), { code: "SESSION_BUSY" });
    return this.configure(record, input);
  }
  async startTurn(id, message, input = {}) {
    const record = this.requireRecord(id);
    if (record.turn || this.threadResumePromises.has(id)) throw sessionBusyBeforeDispatch("Codex turn is active");
    const turn = { id: randomUUID(), userText: typeof message === "string" ? message : message?.text, items: new Map(), accepted: Promise.withResolvers(), dirty: new Set() };
    record.turn = turn;
    try {
      const audioModel = voiceClips(message?.audio)[0]?.model;
      if (audioModel && input.model && audioModel !== input.model) throw unsupportedAudio();
      await this.configure(record, audioModel ? { ...input, model: audioModel } : input);
      const content = await acpPromptContent(typeof message === "string" ? message : message.text, message?.images, message?.audio);
      for (const context of Object.values(input.additionalContext ?? {})) {
        if (typeof context?.value === "string") content.unshift({ type: "text", text: context.value });
      }
      if (record.pendingInstructions && !input[localCommand]) content.unshift({ type: "text", text: record.pendingInstructions });
      protectLiteralPrompt(content, input[localCommand]);
      input.assertDispatchCurrent?.();
      turn.dispatched = true;
      turn.dispatchedAt = Date.now();
      const result = record.conversation.prompt(content, { corptie: { turnId: turn.id } });
      this.schedulePendingRetryCheck(record, turn);
      turn.done = result.then(reply => {
        this.markStarted(record, turn);
        return this.finish(record, turn, reply.stopReason === "end_turn" ? "completed" : reply.stopReason === "cancelled" ? "interrupted" : "failed",
          ["end_turn", "cancelled"].includes(reply.stopReason) ? undefined : new Error("ACP: " + reply.stopReason), reply.usage);
      }, error => {
        if (turn.started || turn.receiptTimedOut) return this.finish(record, turn, "failed", error);
        clearTimeout(turn.retryTimer);
        turn.accepted.reject(error);
        if (record.turn === turn) record.turn = null;
      });
    } catch (error) { if (record.turn === turn) record.turn = null; throw error; }
    // The transport still owns the prompt after a missing ACK. A late event
    // must settle this same turn, and a second send must still see it as busy.
    try {
      if (input.waitForProviderAcknowledgement) await input.waitForProviderAcknowledgement(turn.accepted.promise);
      else await turn.accepted.promise;
    } catch (error) {
      if (error.code === "PROVIDER_DISPATCH_TIMEOUT") {
        turn.receiptTimedOut = true;
        error.providerTurnId = turn.id;
      }
      throw error;
    }
    return { turn: { id: turn.id }, ...(turn.nativeTurnId && { nativeTurnId: turn.nativeTurnId }) };
  }

  async readPromptRetry(record, turn) {
    const env = await resolveOption(this.options.storageEnvironment ?? this.options.env);
    if (!env?.CODEX_HOME) return null;
    return runCodexStateOperation({ operation: "readCapacityRetry", threadId: record.id,
      dispatchedAt: turn.dispatchedAt, runtimeHome: env.CODEX_HOME,
      statePath: join(env.CODEX_SQLITE_HOME ?? env.CODEX_HOME, "logs_2.sqlite") });
  }

  schedulePendingRetryCheck(record, turn) {
    const pending = () => this.sessions.get(record.id) === record && record.turn === turn && !turn.hasProgress;
    if (!pending()) return;
    turn.retryTimer = setTimeout(async () => {
      const retry = await this.readPromptRetry(record, turn).catch(() => null);
      if (!pending()) return;
      if (!retry) { this.schedulePendingRetryCheck(record, turn); return; }
      this.markStarted(record, turn);
      turn.reportedRetryAt = retry.retryAt;
      this.emit(record, "error", { error: { code: retry.code ?? "MODEL_AT_CAPACITY",
        message: retry.code === "MODEL_RATE_LIMITED" ? "模型限流" : "模型容量已满" },
        willRetry: true, capacityRetry: retry });
    }, 5000);
    turn.retryTimer.unref();
  }

  markStarted(record, turn) {
    if (record.turn !== turn || !turn?.dispatched || turn.started) return;
    turn.started = true;
    this.freshThreadIds.delete(record.id);
    this.emit(record, "turn/started", { turn: { id: turn.id, status: "inProgress", ...(turn.nativeTurnId && { nativeTurnId: turn.nativeTurnId }) } });
    turn.accepted.resolve();
  }

  markProgress(record) {
    const turn = record.turn;
    if (!turn?.dispatched || turn.hasProgress) return;
    turn.hasProgress = true;
    clearTimeout(turn.retryTimer);
    this.markStarted(record, turn);
  }

  finish(record, turn, status, error, usage) {
    if (record.turn !== turn) return;
    clearTimeout(turn.retryTimer);
    clearTimeout(turn.flush);
    if (status !== "completed") record.commandOutput?.clear();
    for (const item of turn.items.values()) {
      if (item.type === "agentMessage" || item.type === "reasoning") this.emit(record, "item/completed", { item });
    }
    this.expirePermissions(record.id);
    record.lastTurn = { id: turn.id, status, ...(turn.nativeTurnId && { nativeTurnId: turn.nativeTurnId }), ...(error ? { error: { message: error.message } } : {}) };
    this.emit(record, "turn/completed", { turn: record.lastTurn, turnUsage: acpTurnUsage(usage) });
    record.turn = null;
    return record.lastTurn;
  }

  update(record, update) {
    if (update.sessionUpdate === "available_commands_update") {
      record.commands = new Set(update.availableCommands.map(command => command.name));
      return;
    }
    if (update.sessionUpdate === "session_info_update") {
      const receipt = update._meta?.corptie?.turnStarted;
      const turn = record.turn;
      if (turn && receipt?.turnId === turn.id && typeof receipt.nativeTurnId === "string" && receipt.nativeTurnId.trim()) {
        turn.nativeTurnId ??= receipt.nativeTurnId;
        this.markStarted(record, turn);
      }
      const info = update._meta?.jetbrains?.air;
      if (info && Object.hasOwn(info, "goal")) record.goal = info.goal;
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      if (!Number.isFinite(update.used) || !(update.size > 0)) return;
      record.usage = { usedTokens: update.used, contextWindow: update.size,
        remainingTokens: Math.max(0, update.size - update.used), usedPercent: Math.min(100, update.used / update.size * 100) };
      this.emit(record, "thread/tokenUsage/updated", { tokenUsage: record.usage });
      return;
    }
    const kind = update.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") return this.updateTool(record, update);
    const turn = record.turn;
    if (!turn) return;
    if (kind === "compaction_update") {
      const { compactionId: id, status } = update;
      if (!id || !["in_progress", "completed", "failed", "cancelled"].includes(status)) return;
      const previous = turn.items.get(id);
      if (previous && (previous.type !== "contextCompaction" || previous.status !== "running" || status === "in_progress")) return;
      this.markProgress(record);
      const running = status === "in_progress";
      const now = Date.now();
      const item = { id, type: "contextCompaction", status: running ? "running" : status,
        createdAt: previous?.createdAt ?? new Date(now).toISOString() };
      if (previous) item.durationMs = now - Date.parse(previous.createdAt);
      turn.items.set(id, item);
      this.emit(record, running ? "item/started" : "item/completed", { item });
      return;
    }
    const plan = acpPlanSnapshot(turn, update);
    if (kind === "notice") {
      this.emit(record, "item/completed", { item: { id: randomUUID(), ...acpNoticeItem(update) } });
      return;
    }
    if (kind === "user_message_chunk") this.markStarted(record, turn);
    if (["agent_message_chunk", "agent_thought_chunk"].includes(kind) || plan) this.markProgress(record);
    if (kind === "user_message_chunk" && !turn.userMessageId && update.messageId && update.content?.type === "text"
      && update.content.text === turn.userText) {
      turn.userMessageId = update.messageId;
      this.emit(record, "item/started", { item: { id: update.messageId, type: "userMessage", content: [update.content] } });
    } else if (plan) {
      this.emit(record, "turn/plan/updated", { plan: plan.steps.map(({text, status}) => ({ step: text, status })),
        explanation: plan.explanation, providerEventId: randomUUID() });
    } else if (["agent_message_chunk", "agent_thought_chunk"].includes(kind) && acpContentText(update.content)) {
      const type = kind === "agent_message_chunk" ? "agentMessage" : "reasoning";
      const id = update.messageId ?? turn.id + ":" + type;
      const item = turn.items.get(id) ?? { id, type, text: "" };
      const first = !turn.items.has(id);
      item.text += acpContentText(update.content);
      if (type === "reasoning") item.content = [item.text];
      if (type === "agentMessage") item.phase = update._meta?.jetbrains?.air?.phase ?? "final_answer";
      turn.items.set(id, item);
      if (type === "agentMessage" && update.messageId) {
        record.messageIds.set(turn.id, update.messageId);
        if (record.messageIds.size > 256) record.messageIds.delete(record.messageIds.keys().next().value);
      }
      if (first) this.emit(record, "item/started", { item: { ...item } });
      else {
        turn.dirty.add(id);
        turn.flush ??= setTimeout(() => {
          turn.flush = null;
          for (const changed of turn.dirty) this.emit(record, "corptie/acpItemUpdated", {
            providerEventId: randomUUID(), item: { ...turn.items.get(changed) } });
          turn.dirty.clear();
        }, 120);
      }
    }
  }

  updateTool(record, update) {
    const id = update.toolCallId;
    const turn = record.turn;
    // ACP tool updates carry a call ID, but can arrive after prompt settlement.
    const cached = this.liveItemForThread(record.id, id);
    const start = update.sessionUpdate === "tool_call";
    const turnId = start && turn ? turn.id : cached?.turnId ?? turn?.id;
    if (!turnId) return;
    const current = turn?.id === turnId;
    if (current) this.markProgress(record);
    const finished = ["completed", "failed", "cancelled"].includes(update.status);
    const delta = update._meta?.terminal_output_delta;
    const exit = update._meta?.terminal_exit;
    if (start) record.commandOutput?.delete(id);
    if (!start && ["completed", "failed", "cancelled"].includes(cached?.status) && (delta || exit)) return;
    if (delta?.terminal_id === id && typeof delta.data === "string" && delta.data.length) {
      const buffers = record.commandOutput ??= new Map();
      buffers.set(id, appendOutput(buffers.get(id), delta.data));
    }
    // Output notifications are not new timeline events, even for very chatty processes.
    if (delta && !start && !finished && !exit && update.rawOutput === undefined && !update.content?.length) return;
    const previous = (current && turn.items.get(id)) || (cached?.turnId === turnId && JSON.parse(cached.rawMetadataJSON).payload);
    const changes = update.content?.filter(part => part.type === "diff").map(part => ({
      path: part.path, kind: { type: "update" }, diff: part.newText
    }));
    const output = update.content?.map(acpToolContentText).filter(Boolean).join("\n");
    const search = update.kind === "search" && typeof update.rawInput?.command === "string" && !update.rawInput.server;
    const type = changes?.length ? "fileChange" : previous?.type ?? (update.kind === "execute" || search ? "commandExecution" : "mcpToolCall");
    const item = { ...previous, id, type, status: update.status ?? previous?.status,
      tool: update.title ?? previous?.tool, arguments: update.rawInput ?? previous?.arguments,
      ...(type === "commandExecution" ? { command: update.rawInput?.command ?? previous?.command ?? update.title,
        aggregatedOutput: output || previous?.aggregatedOutput } : {}),
      ...(changes?.length ? { changes } : {}),
      ...(update.rawOutput !== undefined || output ? { result: update.rawOutput ?? output } : {}) };
    if (search) item.searchCommand = true;
    if (exit?.terminal_id === id && Number.isInteger(exit.exit_code)) item.exitCode = exit.exit_code;
    if (finished) {
      const chunks = record.commandOutput?.get(id);
      record.commandOutput?.delete(id);
      if (item.searchCommand && update.rawOutput && typeof update.rawOutput === "object") {
        if (Number.isInteger(update.rawOutput.exit_code)) item.exitCode = update.rawOutput.exit_code;
        const text = update.rawOutput.output;
        delete item.result;
        if (typeof text === "string") {
          item.aggregatedOutput = commandPreview(appendOutput(null, text));
          // Only the native single-search action with an empty result qualifies.
          if (item.status === "failed" && item.exitCode === 1 && text === "" &&
              /^(?:rg|grep)\s+[^;&|<>`$\r\n]+$/.test(item.command)) {
            item.status = "completed";
            item.commandOutcome = "no_matches";
          }
        }
      } else if (type === "commandExecution" && (chunks !== undefined || exit?.terminal_id === id)) {
        item.aggregatedOutput = commandPreview(chunks ?? appendOutput(null, item.aggregatedOutput ?? ""));
      }
    }
    if (current) turn.items.set(id, item);
    this.emit(record, finished ? "item/completed" : "item/started", { turnId, item });
  }

  elicitation(record, { params, signal }) {
    if (!record.turn || (params.sessionId && params.sessionId !== record.id) || signal?.aborted) return { action: "cancel" };
    let interaction;
    try {
      const source = params._meta?.codex;
      if (params.mode === "form" && source?.delivery === "async") {
        // Preserve the native message identity: replay and live delivery
        // must address the same durable, independently answerable card.
        const item = { ...record.turn.items.get(source.messageId), id: source.messageId,
          type: "agentMessage", phase: "final_answer", delivery: "async", questions: source.questions };
        const model = asyncQuestionInput(item);
        if (!model || !item.id) throw new Error("异步问题缺少消息标识或问题定义。");
        item.text ??= model.questions.map(q => q.question).join("\n");
        record.turn.items.set(item.id, item);
        this.emit(record, "item/completed", { item });
        // Corptie answers message-mode cards through the Session queue.
        // Release the transient form without sending a second answer.
        return { action: "cancel" };
      }
      interaction = elicitationInput(params);
    } catch (error) {
      this.emit(record, "item/completed", { item: { id: randomUUID(), type: "warning", text: error.message, status: "completed" } });
      return { action: "cancel" };
    }
    this.markProgress(record);
    const requestId = randomUUID();
    const item = codexUserInputItem(record.id, { interaction, requestId, params: { turnId: record.turn.id } });
    return new Promise(resolve => {
      const requests = this.serverRequestsByThread.get(record.id) ?? new Map();
      const submit = input => {
        const result = elicitationResponse(params, input);
        requests.delete(item.id);
        if (!requests.size) this.serverRequestsByThread.delete(record.id);
        signal?.removeEventListener("abort", abort);
        resolve(result.content === null ? { action: result.action } : result);
        if (input.action !== "cancel") this.emit(record, "corptie/codexUserInputSubmitted", { requestId, item: { ...item, status: "submitted" } });
        this.emit(record, "corptie/codexUserInputResolved", { requestId, item: { ...item, status: input.action === "cancel" ? "cancelled" : "submitted" } });
      };
      const abort = () => submit({ action: "cancel" });
      requests.set(item.id, { item, submit, abort });
      this.serverRequestsByThread.set(record.id, requests);
      signal?.addEventListener("abort", abort, { once: true });
      this.emit(record, "corptie/codexUserInputRequested", { requestId, item });
    });
  }
  respondToUserInput(id, input) {
    const request = this.serverRequestsByThread.get(id)?.get(input.itemId);
    if (!request?.submit) throw Object.assign(new Error("Interaction expired"), { code: "INTERACTION_NOT_PENDING" });
    request.submit(input);
  }

  permission(record, { params, signal }) {
    if (!record.turn || params.sessionId !== record.id || record.policy === "never" || signal?.aborted) return cancelled();
    this.markProgress(record);
    const requestId = randomUUID();
    const item = acpPermissionItem(record.id, record.turn.id, record.cwd, requestId, params);
    return new Promise(resolve => {
      const requests = this.serverRequestsByThread.get(record.id) ?? new Map();
      const finish = response => {
        signal?.removeEventListener("abort", abort);
        requests.delete(item.id);
        if (!requests.size) this.serverRequestsByThread.delete(record.id);
        resolve(response);
        this.emit(record, "item/completed", { item: { ...item, status: "completed" } });
      };
      const abort = () => finish(cancelled());
      requests.set(item.id, { item, finish, abort });
      this.serverRequestsByThread.set(record.id, requests);
      signal?.addEventListener("abort", abort, { once: true });
      this.emit(record, "corptie/codexApprovalRequested", { requestId, item });
    });
  }
  respondToApproval(id, input) {
    const requests = this.serverRequestsByThread.get(id);
    const request = input.itemId ? requests?.get(input.itemId) : requests?.size === 1 ? [...requests.values()][0] : null;
    const role = input.approved === true ? "approve" : "deny";
    const option = request?.item.options?.find(opt => opt.role === role && (!input.optionId || opt.id === input.optionId));
    if (!option) throw Object.assign(new Error("Approval option is unavailable"), { code: "APPROVAL_NOT_PENDING" });
    request.finish({ outcome: { outcome: "selected", optionId: option.id } });
  }
  expirePermissions(id) { for (const request of this.serverRequestsByThread.get(id)?.values() ?? []) request.abort(); }

  interruptApprovalTurns() {
    const stops = [];
    for (const [id, requests] of this.serverRequestsByThread) {
      const turn = this.sessions.get(id)?.turn;
      // Forms share this map with permissions. Only an unresolved permission
      // owned by the current prompt authorizes a stop, never a saved status.
      if (!turn) continue;
      const permissions = [...requests.values()].filter(r => r.finish && r.item.turnId === turn.id);
      if (!permissions.length) continue;
      stops.push(this.interruptTurn(id, turn.id));
      for (const request of permissions) request.abort();
    }
    return stops;
  }
  // Resume restores the thread, not the previous process's prompt handle.
  // Only the owning connection can distinguish idle from unloaded. Never
  // start a fresh client to query status or cancel an unidentified prompt.
  async confirmSessionIdle(record) {
    const capabilities = record.connection.handshake._meta?.jetbrains?.air?.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes("sessionBatchGet")) return false;
    const { id, lastTurn } = record;
    const current = () => this.sessions.get(id) === record && !this.threadResumePromises.has(id)
      && !record.turn && record.lastTurn === lastTurn;
    if (!current()) return false;
    const { sessions } = await record.connection.agent.request("_session/batch_get", { sessionIds: [id] },
      { cancellationSignal: AbortSignal.timeout(5_000), stopWaitingOnCancel: true });
    return current() && sessions?.length === 1 && sessions[0]?.sessionId === id
      && sessions[0]._meta?.jetbrains?.air?.state === "idle";
  }

  async interruptTurn(id, turnId, { stopTurnCommands = false } = {}) {
    const record = this.requireRecord(id);
    if (!record.turn) {
      if (record.lastTurn?.id === turnId || await this.confirmSessionIdle(record).catch(() => false)) {
        throw Object.assign(new Error("No active ACP prompt"), { code: "PROVIDER_TURN_NOT_ACTIVE", turnId, providerSessionId: id });
      }
      throw Object.assign(new Error("Could not confirm Codex session inactivity"), {
        code: "PROVIDER_TURN_STATE_UNKNOWN", statusCode: 409
      });
    }
    if (record.turn.id !== turnId) {
      throw Object.assign(new Error("Active ACP turn changed"), { code: "SESSION_INTERRUPT_TARGET_CHANGED", statusCode: 409 });
    }
    if (stopTurnCommands && record.turn.nativeTurnId) {
      const commandIds = [...record.turn.items.values()]
        .filter(item => item.type === "commandExecution" && item.status === "in_progress")
        .map(item => item.id);
      if (commandIds.length) return record.conversation.cancel({ corptie: {
        nativeTurnId: record.turn.nativeTurnId, commandIds
      } });
    }
    return record.conversation.cancel();
  }
  async request(id, method, params = {}) {
    const existing = this.sessions.get(id)?.connection;
    const conn = existing ?? await this.connect(await this.connectionOptions());
    try { return await conn.agent.request(method, { sessionId: id, ...params }); }
    finally { if (!existing) conn.close(); }
  }
  async executeCommand(id, command) {
    const args = command.arguments?.trim() ?? "";
    if (command.name === "goal") {
      const record = this.requireRecord(id);
      const action = ["pause", "resume", "clear"].includes(args) ? args : "set";
      if (!args) return { goal: record.goal ?? null, text: record.goal?.objective ?? "当前会话没有 Goal。" };
      const objective = args === "edit" ? "" : args.replace(/^edit\s+/, "");
      if (action === "set" && (!objective || objective.length > 4000)) {
        throw Object.assign(new Error("Goal 须为 1–4000 个字符。"), { code: "INVALID_COMMAND_ARGUMENTS" });
      }
      if (action === "set" || action === "resume") {
        const result = await this.startTurn(id, "/goal " + objective, { [localCommand]: true });
        return { ...result, goal: record.goal, text: "Codex 已收到 Goal 请求。" };
      }
      await this.request(id, "_session/goal", { action });
      return { goal: record.goal, text: record.goal?.objective ?? (action === "clear" ? "Goal 已清除。" : "Goal 已更新。") };
    }
    if (!["compact", "review", "status"].includes(command.name) || !this.requireRecord(id).commands?.has(command.name)) throw unsupported("/" + command.name);
    if (args && command.name === "compact") throw Object.assign(new Error("/compact 不接受参数。"), { code: "INVALID_COMMAND_ARGUMENTS" });
    const result = await this.startTurn(id, "/" + command.name + (args ? " " + args : ""), { [localCommand]: true });
    return { ...result, text: "Codex 已收到该命令。" };
  }

  async inspectEmptyThreadForRouteCommit(id, input = {}) {
    const current = this.sessions.get(id);
    if (current?.summary?.recoveryAttemptId && current.summary.recoveryAttemptId === input.recoveryAttemptId && !current.turn && !current.lastTurn && current.cwd === input.cwd) return { thread: { id } };
    if (current && this.freshThreadIds.has(id) && !current.turn && current.cwd === input.cwd) return { thread: { id } };
    let hasHistory = false;
    let checkpointText = "", checkpointPrompt = "";
    const conn = await this.connect({ ...await this.connectionOptions(input),
      onUpdate: ({ sessionId, update }) => {
        if (sessionId !== id) return;
        if (update.sessionUpdate === "user_message_chunk") checkpointPrompt += update.content?.text ?? "";
        else if (update.sessionUpdate === "agent_message_chunk") checkpointText += update.content?.text ?? "";
        else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "compaction_update") hasHistory = true;
      } });
    try {
      await conn.agent.request("session/load", { sessionId: id, cwd: input.cwd, mcpServers: [] });
      const marker = input.recoveryAttemptId && "CORPTIE_RECOVERY_STABILIZED_" + input.recoveryAttemptId;
      const checkpoint = marker && checkpointText.trim() === marker && checkpointPrompt.trim() === "Reply exactly " + marker;
      if (hasHistory || ((checkpointPrompt || checkpointText) && !checkpoint)) throw Object.assign(new Error("ACP recovery target contains conversation history"), { code: "PROVIDER_SWITCH_TARGET_NOT_EMPTY" });
      return { thread: { id } };
    } catch (error) {
      if (error.code === -32002 && error.data?.sessionId === id) throw Object.assign(new Error("ACP recovery target is missing"), {
        code: "PROVIDER_EMPTY_THREAD_UNRECOVERABLE", safeToRecreate: true });
      throw error;
    } finally { conn.close(); }
  }

  async stabilizeRecoveryThread(id, input = {}) {
    // A fresh ACP process must be able to attach this exact identity; the
    // existing in-memory connection cannot provide restart durability evidence.
    const current = this.sessions.get(id);
    if (current) {
      if (current.turn) throw Object.assign(new Error("Recovery session is busy"), { code: "SESSION_BUSY" });
      await current.connection.agent.request("session/close", { sessionId: id });
      await this.release(current);
    }
    const check = await openAcpConversation(await this.connectionOptions(input),
      { cwd: input.cwd, sessionId: id, mcpServers: [] }, this.connect);
    try {
      if (check.id !== id) throw new Error("ACP recovered a different session");
      return { durable: true, providerThreadId: id, providerObservationKind: "acp_session_resumed", toolAttempts: 0 };
    } finally { check.close(); }
  }
  async readThreadForLegacyHistoryRepair(id) {
    const env = { ...await resolveOption(this.options.env), ...await resolveOption(this.options.storageEnvironment),
      CODEX_PATH: await resolveOption(this.options.command) };
    delete env.CORPTIE_ACP_ACCOUNT_AUTH;
    delete env.APP_SERVER_LOGS;
    const { stdout } = await runFile(process.execPath, [require.resolve("@agentclientprotocol/codex-acp"),
      "corptie-read-thread", id], { env, timeout: 25_000, maxBuffer: 64 * 1024 * 1024 });
    const result = JSON.parse(stdout);
    if (result?.thread?.id !== id || !Array.isArray(result.thread.turns)) {
      throw new Error("Codex returned an invalid thread history.");
    }
    return result;
  }
  async readThreadStoragePath(id) {
    const env = await resolveOption(this.options.storageEnvironment ?? this.options.env);
    const { path } = await runCodexStateOperation({ operation: "readRolloutPath", threadId: id, runtimeHome: env.CODEX_HOME,
      statePath: join(env.CODEX_SQLITE_HOME ?? env.CODEX_HOME, "state_5.sqlite") });
    return { thread: { id, path } };
  }
  readMissingFinalItems(id, turnId, missing) {
    return recoverCodexAnswers(turnId, this.liveItemsForThread(id), missing);
  }
  readLastThreadTurn(id) {
    const turn = this.requireRecord(id).lastTurn;
    if (!turn) throw unsupported("stored turn identity");
    return turn;
  }
  async readAccountRateLimits() {
    return readRateLimitsWithEnvironment(await resolveOption(this.options.env), await resolveOption(this.options.command));
  }
  bindThreadToolContext(id, input) { return this.ensureThreadResumed(id, input); }
  confirmThreadToolPlan() { throw unsupported("dynamic tool confirmation"); }
  restoreThreadToolPlanConfirmation() { throw unsupported("dynamic tool confirmation"); }
  async execResumeThread(id, text) {
    const record = this.requireRecord(id);
    if (record.turn) return record.conversation.steer(await acpPromptContent(text));
    return this.startTurn(id, text);
  }
  setThreadName(id, title) { return this.request(id, "session/set_title", { title }); }
  clearThreadGoal(id) { return this.request(id, "_session/goal", { action: "clear" }); }
  async worktreeProcesses(id, { path, release }) {
    const record = this.sessions.get(id);
    const pids = await record?.conversation.managedProcesses?.(path) ?? [];
    if (this.sessions.get(id) !== record || record?.turn) return [];
    if (release && pids.length) await this.release(record);
    return pids;
  }
  async deleteThread(id) { await this.request(id, "session/delete"); await this.release(this.sessions.get(id)); }
  async archiveThread(id) {
    await this.request(id, "_session/archive");
    await this.release(this.sessions.get(id));
  }
  async unarchiveThread(id) { return this.request(id, "_session/unarchive"); }
  release(record) {
    if (!record || this.sessions.get(record.id) !== record) return;
    clearTimeout(record.turn?.retryTimer);
    if (record.turn?.flush) clearTimeout(record.turn.flush);
    this.sessions.delete(record.id);
    this.threadResumeFingerprints.delete(record.id);
    this.freshThreadIds.delete(record.id);
    this.expirePermissions(record.id);
    this.cache.releaseThread(record.id);
    record.conversation.close();
    return record.connection.closed;
  }
  async close() {
    for (const discard of this.pendingWarmups) discard();
    await Promise.allSettled(this.threadResumePromises.values());
    await Promise.all([...this.sessions.values()].map(record => this.release(record)));
  }
  liveItemsForThread(id) { return this.cache.itemsForThread(id); }
  liveItemForThread(id, itemId) { return this.cache.liveItemsByThread.get(id)?.get(itemId); }
  attachManagedImagesToLiveItem(...args) { return this.cache.attachManagedImagesToLiveItem(...args); }
  tokenUsageForThread(id) { return this.sessions.get(id)?.usage ?? null; }
  async probeTurnExecution(id, turnId, missing = [], nativeTurnId = null) {
    const record = this.sessions.get(id);
    const active = record?.turn;
    // Host-owned coordination turns share the thread but have no native
    // turn receipt. An idle Codex session says nothing about those turns.
    if (nativeTurnId && record && !active && record.lastTurn?.id !== turnId && await this.confirmSessionIdle(record)) {
      return { providerSessionId: id, turnId, state: "absent", evidenceScope: "session", source: "acp-session-index",
        observedAt: new Date().toISOString(), reasonCode: "ACP_SESSION_IDLE" };
    }
    const retry = active?.started && active.id === turnId ? await this.readPromptRetry(record, active).catch(() => null) : null;
    const last = record?.lastTurn;
    const state = record?.turn?.started && record.turn.id === turnId ? "running" : last?.id === turnId ? "terminal" : "unknown";
    return { providerSessionId: id, turnId, state, evidenceScope: "turn", source: "acp-prompt", observedAt: new Date().toISOString(),
      ...(state === "running" && retry && retry.retryAt !== active.reportedRetryAt ? { capacityRetry: retry } : {}),
      reasonCode: state === "unknown" ? "ACP_TURN_NOT_OBSERVED" : "ACP_PROMPT_OBSERVED",
      ...(state === "terminal" ? { recoveredItems: last.status === "completed" ? this.readMissingFinalItems(id, turnId, missing) : [], terminalStatus: last.status === "interrupted" ? "cancelled" : last.status } : {}) };
  }
  runEphemeralPrompt(input = {}) { return this.runBackground(input); }

  async runBackground(input, forkCheckpoint) {
    if (!["legacy", "no-tools"].includes(input.executionPolicy ?? "legacy")) throw unsupported(input.executionPolicy);
    const deadline = AbortSignal.timeout(input.timeoutMs ?? 120000);
    const denied = new AbortController();
    const signal = AbortSignal.any([denied.signal, deadline, ...(input.signal ? [input.signal] : [])]);
    const noTools = input.executionPolicy === "no-tools";
    const sandbox = input.permissionProfile ?? "read-only";
    if (!["read-only", "workspace-write"].includes(sandbox) || (noTools && sandbox !== "read-only")) throw unsupported(sandbox);
    const config = noTools ? codexNoToolsConfig() : input.config;
    const validate = input.outputSchema ? new Ajv({ strict: false }).compile(input.outputSchema) : null;
    let cwd = input.cwd ?? tmpdir();
    let privateRoot, connection, conversation, text = "";
    const start = Date.now();
    try {
      const options = await this.connectionOptions({ cwd, config, signal });
      if (noTools) {
        // The adapter merges both user and project MCP configuration even
        // when session/new requests no servers. Give it neither layer.
        privateRoot = await mkdtemp(join(tmpdir(), "corptie-codex-background-"));
        cwd = join(privateRoot, "workspace");
        const home = join(privateRoot, "codex");
        await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(cwd, { mode: 0o700 })]);
        if (!options.executionAuthentication) await symlink(join(options.env.CODEX_HOME, "auth.json"), join(home, "auth.json"));
        const { model, model_provider, model_providers } = JSON.parse(options.env.CODEX_CONFIG);
        Object.assign(options.env, { CODEX_HOME: home, CODEX_SQLITE_HOME: forkCheckpoint ? options.env.CODEX_SQLITE_HOME ?? options.env.CODEX_HOME : home,
          CODEX_CONFIG: JSON.stringify({ model, model_provider, model_providers, ...config, "features.hooks": false, "features.plugins": false }) });
        options.cwd = cwd;
      }
      conversation = await openAcpConversation({ ...options,
        onPermission() {
          if (noTools) denied.abort(Object.assign(new Error("Tool permission requested during isolated execution"), { code: "BACKGROUND_TOOL_ATTEMPT" }));
          return cancelled();
        }, onUpdate(update) {
          if (noTools && update.sessionUpdate === "tool_call") {
            denied.abort(Object.assign(new Error("Tool call observed during isolated execution"), { code: "BACKGROUND_TOOL_ATTEMPT" }));
            return;
          }
          if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            text += update.content.text;
            input.onText?.(text);
          }
        } }, { cwd, mcpServers: noTools ? [] : acpMcpServers(config?.mcp_servers),
        additionalDirectories: noTools ? [] : input.runtimeWorkspaceRoots?.filter(path => path !== cwd),
        systemPrompt: input.developerInstructions ? { mode: "append", content: [{ type: "text", text: input.developerInstructions }] } : undefined }, async options => (connection = await this.connect(options)));
      const audioModel = voiceClips(input.audio)[0]?.model;
      if (audioModel && input.model && audioModel !== input.model) throw unsupportedAudio();
      await this.configure({ conversation }, { ...input, sandbox, model: input.model ?? audioModel });
      const content = await acpPromptContent(input.prompt, input.images, input.audio);
      protectLiteralPrompt(content, input[localCommand]);
      if (input.outputSchema) content.unshift({ type: "text", text: "Respond in JSON matching " + JSON.stringify(input.outputSchema) });
      const reply = await conversation.prompt(content);
      if (reply.stopReason !== "end_turn") throw new Error("Codex background prompt stopped: " + reply.stopReason);
      if (validate && !validate(JSON.parse(text))) throw Object.assign(new Error("Codex output failed the requested schema"), { code: "BACKGROUND_OUTPUT_INVALID" });
      signal.throwIfAborted();
      const result = { text, threadId: conversation.id, model: input.model, durationMs: Date.now() - start };
      return forkCheckpoint ? await forkCheckpoint(result) : result;
    } catch (error) {
      if (deadline.aborted) throw Object.assign(new Error("Codex background prompt expired"), { code: "BACKGROUND_TIMEOUT" });
      signal.throwIfAborted();
      throw error;
    } finally {
      try {
        if ((!privateRoot || forkCheckpoint) && conversation) {
          if (signal.aborted) await this.request(conversation.id, "session/delete");
          else await connection.agent.request("session/delete", { sessionId: conversation.id });
        }
      } finally {
        conversation?.close();
        if (privateRoot) {
          try {
            await rm(privateRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          } catch (error) {
            logError("codex.background.cleanup", error, { stage: "remove_private_root" });
          }
        }
      }
    }
  }
}
function fingerprint(input) {
  return JSON.stringify([input.cwd, input.runtimeWorkspaceRoots, input.config, input.instructionSources, input.developerInstructions]);
}
export function createCodexProviderRuntime(options) { return new CodexProviderRuntime(options); }
