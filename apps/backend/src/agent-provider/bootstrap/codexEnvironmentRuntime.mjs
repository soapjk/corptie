import { randomUUID } from "node:crypto";
import { measureCurrentStartup as measure } from "../../utils/startupTiming.mjs";
import { CodexProviderRuntime, readRateLimitsWithEnvironment } from "./codexProviderRuntime.mjs";
import { createReadinessRuntimeEpoch } from "../readinessRuntimeEpoch.mjs";

const threadMethods = new Set([
  "executeCommand", "bindThreadToolContext", "confirmThreadToolPlan", "restoreThreadToolPlanConfirmation",
  "archiveThread", "deleteThread", "execResumeThread", "ensureThreadResumed", "clearThreadGoal", "readLastThreadTurn",
  "interruptTurn", "probeTurnExecution", "inspectEmptyThreadForRouteCommit", "liveItemsForThread", "liveItemForThread", "readMissingFinalItems",
  "attachManagedImagesToLiveItem", "readThreadForLegacyHistoryRepair", "respondToApproval",
  "respondToUserInput", "resumeThread", "setThreadName", "stabilizeRecoveryThread", "startTurn",
  "tokenUsageForThread", "updateThreadSettings", "configureNextTurn", "unarchiveThread"
]);
// Only a running turn's controls and process-local projections may continue
// using its original runtime after the default execution account changes.
const executionMethods = new Set(["archiveThread", "deleteThread", "execResumeThread", "clearThreadGoal",
  "readLastThreadTurn", "setThreadName", "updateThreadSettings", "configureNextTurn", "unarchiveThread", "readThreadForLegacyHistoryRepair"]);
const attachmentMethods = new Set(["resumeThread", "ensureThreadResumed", "inspectEmptyThreadForRouteCommit", "stabilizeRecoveryThread"]);

// The per-profile transition chain is shared by every Session on the default
// account. A head that never settles would queue all of them silently, so the
// chain has a deadline and a queue-depth warning. Both are diagnostics only;
// the settlement still throws `not_dispatched` for the caller to record.
const EXECUTION_RUNTIME_ACQUIRE_TIMEOUT_MS = 60_000;
const EXECUTION_RUNTIME_QUEUE_WARN_MS = 5_000;

function executionRuntimeTimeout(code, message) {
  return Object.assign(new Error(message), { code, dispatchState: "not_dispatched" });
}

function withDeadline(work, timeoutMs, makeError) {
  let timer;
  return Promise.race([
    work,
    new Promise((_, reject) => { timer = setTimeout(() => reject(makeError()), timeoutMs); })
  ]).finally(() => clearTimeout(timer));
}

// Multiplexing stays entirely behind the existing Codex adapter port. Persist
// the provider-thread environment before publishing a newly created Session.
export function createCodexEnvironmentRuntime({ registry, environment, prepare, instructions,
  createRuntime = (options) => new CodexProviderRuntime(options), maxEnvironments = 4,
  observeQuota = (_profile, read) => read(),
  canRelease = () => true, assertProfileReady = async () => {}, executionAuthentication, resolveSourceThread = () => null, ...options }) {
  const runtimes = new Map();
  const quotaScopes = new Map();
  const activity = new Map();
  const closing = new Map();
  const prepared = new Map();
  const accountTransitions = new Map();
  const executionAccount = () => registry.current;
  const readinessEpoch = createReadinessRuntimeEpoch(threadId => {
    const profileId = registry.forThread(threadId).profileId;
    const runtime = runtimes.get(profileId);
    const accountId = executionAccount()?.profileId ?? null;
    const current = activity.get(profileId)?.accountId === accountId;
    return { object: current ? runtime?.client?.transport?.process ?? runtime : null,
      state: `${accountId ?? "legacy"}:${current && runtime?.client?.transport?.initialized === true ? "ready" : "not_ready"}` };
  });
  let replacingExecutable = false;
  const locallyIdle = (id, runtime) => typeof runtime.client === "object" && runtime.client !== null
    && !closing.has(id) && !activity.get(id)?.inFlight
    && !activity.get(id)?.turns.size && !runtime.client.freshThreadIds?.size
    && !runtime.client.transport?.pending?.size
    && !runtime.client.serverRequestsByThread?.size
    && !runtime.client.threadResumePromises?.size
    && !runtime.client.recoveryStabilizationThreads?.size;
  const recyclable = async (id, runtime) =>
    await canRelease(activity.get(id)?.profile) && runtimes.get(id) === runtime && locallyIdle(id, runtime);
  const allRecyclable = async entries => {
    const idle = await Promise.all(entries.map(([id, runtime]) => recyclable(id, runtime)));
    return idle.every(Boolean) && entries.every(([id, runtime]) => runtimes.get(id) === runtime && locallyIdle(id, runtime));
  };
  const release = id => {
    if (closing.has(id)) return closing.get(id);
    const runtime = runtimes.get(id);
    if (!runtime) return;
    const child = runtime.client?.transport?.process;
    const exited = typeof child?.once === "function" && child.exitCode == null && child.signalCode == null
      ? new Promise(resolve => child.once("close", resolve)) : null;
    const timer = exited ? setTimeout(() => child.kill("SIGKILL"), 5000) : null;
    timer?.unref();
    const operation = Promise.resolve().then(async () => {
      await runtime.close();
      if (exited) await exited;
      activity.delete(id);
      runtimes.delete(id);
    }).finally(() => {
      clearTimeout(timer);
      closing.delete(id);
    });
    closing.set(id, operation);
    return operation;
  };
  const assertProfileCapacity = (profile) => {
    if (runtimes.has(profile.profileId) || runtimes.size < maxEnvironments) return;
    throw Object.assign(new Error("已达到打开 Codex 环境的数量上限。已有环境将保持运行，无法继续打开新环境。"), { code: "PROVIDER_ENVIRONMENT_LIMIT" });
  };
  const runtimeFor = (profile, account = executionAccount()) => {
    if (replacingExecutable || closing.has(profile.profileId)) throw Object.assign(new Error("Provider 程序正在切换，请稍后重试。"), { code: "PROVIDER_BUSY" });
    let runtime = runtimes.get(profile.profileId);
    if (!runtime) {
      assertProfileCapacity(profile);
      const state = { turns: new Set(), profile, accountId: account?.profileId ?? null, inFlight: 0 };
      runtime = createRuntime({ ...options, env: () => environment(account),
        executionAuthentication: executionAuthentication && (refresh => executionAuthentication(account, refresh)),
        storageEnvironment: () => ({ CODEX_HOME: profile.home }),
        onNotification: (message) => {
          const turns = state.turns;
          const turnId = message.params?.turn?.id;
          if (message.method === "turn/started" && turnId) turns?.add(turnId);
          if (message.method === "turn/completed" && turnId) turns?.delete(turnId);
          options.onNotification?.(message, account);
        } });
      activity.set(profile.profileId, state);
      runtimes.set(profile.profileId, runtime);
    }
    // Keep shared Provider processes warm for the backend lifetime. Idleness
    // and capacity pressure must not terminate existing Sessions' runtimes.
    return runtime;
  };
  const switchError = (code, message) => Object.assign(new Error(message), {
    code, dispatchState: "not_dispatched"
  });
  const acquireExecutionRuntime = async (profile) => {
    const id = profile.profileId;
    const account = executionAccount();
    const pending = accountTransitions.get(id) ?? Promise.resolve();
    const queuedAt = Date.now();
    const waitWarn = setTimeout(() => {
      console.warn(`[codex-runtime-queue] profile=${id} waited=${Date.now() - queuedAt}ms pending=yes`);
    }, EXECUTION_RUNTIME_QUEUE_WARN_MS);
    const work = pending.catch(() => {}).then(async () => {
      clearTimeout(waitWarn);
      const waited = Date.now() - queuedAt;
      if (waited >= EXECUTION_RUNTIME_QUEUE_WARN_MS) {
        console.warn(`[codex-runtime-queue] profile=${id} acquiredAfter=${waited}ms`);
      }
      await measure("codex.account-ready", () => assertProfileReady(account));
      if (executionAccount().profileId !== account.profileId) {
        throw switchError("CODEX_ACCOUNT_SWITCH_SUPERSEDED", "当前账号已再次变更，请重新准备会话。");
      }
      const previous = runtimes.get(id);
      if (previous && activity.get(id)?.accountId !== account.profileId) {
        if (!await recyclable(id, previous)) {
          throw switchError("CODEX_ACCOUNT_SWITCH_BUSY", "此 Codex 环境仍有任务、审批或未保存的线程，请等待后重试。");
        }
        await release(id);
      }
      await prepareProfile(account);
      if (executionAccount().profileId !== account.profileId) {
        throw switchError("CODEX_ACCOUNT_SWITCH_SUPERSEDED", "当前账号已再次变更，请重新准备会话。");
      }
      if (runtimes.has(id) && activity.get(id)?.accountId !== account.profileId) {
        throw switchError("CODEX_ACCOUNT_SWITCH_SUPERSEDED", "账号环境已发生变化，请重新准备会话。");
      }
      const runtime = runtimeFor(profile, account);
      const state = activity.get(id);
      state.inFlight++;
      return { runtime, release: () => { state.inFlight--; }, account };
    });
    const operation = withDeadline(work, EXECUTION_RUNTIME_ACQUIRE_TIMEOUT_MS, () =>
      executionRuntimeTimeout("CODEX_EXECUTION_RUNTIME_ACQUIRE_TIMEOUT",
        "等待 Codex 执行环境超时，请稍后重试。"));
    accountTransitions.set(id, operation);
    try { return await operation; }
    finally {
      clearTimeout(waitWarn);
      if (accountTransitions.get(id) === operation) accountTransitions.delete(id);
    }
  };
  const withExecutionRuntime = async (profile, operation) => {
    const lease = await acquireExecutionRuntime(profile);
    try { return await operation(lease.runtime, lease.account); }
    finally { lease.release(); }
  };
  const prepareProfile = async (profile) => {
    if (!prepared.has(profile.profileId)) {
      const pending = Promise.resolve().then(() => prepare(profile));
      prepared.set(profile.profileId, pending);
      pending.catch(() => prepared.delete(profile.profileId));
    }
    return prepared.get(profile.profileId);
  };
  const attach = async (profile, input = {}) => {
    if (profile.mode !== "native" || input.baseInstructions !== undefined) return input;
    return { ...input, developerInstructions: [await instructions(profile), input.developerInstructions].filter(Boolean).join("\n\n") };
  };
  const attachExistingThread = async (method, threadId, input, rest) => {
    const source = registry.forThread(threadId);
    return withExecutionRuntime(source, async (runtime, account) =>
      runtime[method](threadId, await attach(account, input), ...rest));
  };
  const target = {
    interruptApprovalTurns() {
      return [...runtimes.values()].flatMap(runtime => runtime.interruptApprovalTurns());
    },
    worktreeProcesses(threadId, options) {
      const profile = registry.forThread(threadId);
      return runtimes.get(profile.profileId)?.worktreeProcesses(threadId, options) ?? [];
    },
    async accountSwitchReadiness(threadId) {
      const account = executionAccount();
      if (!account || !threadId) return null;
      const profile = registry.forThread(threadId);
      const runtime = runtimes.get(profile.profileId);
      const current = activity.get(profile.profileId);
      if (current?.accountId === account.profileId && runtime?.client?.threadResumeFingerprints?.has(threadId)) return null;
      if (!await canRelease(profile) || current?.turns.size) return null;
      return { state: "not_ready", reasonCode: "CODEX_ACCOUNT_RESUME_REQUIRED",
        message: "正在为当前 Codex 账号准备原会话。", retryable: true };
    },
    hasFreshStartupGateway(threadId, ...scope) {
      const profile = registry.forThread(threadId);
      if (activity.get(profile.profileId)?.accountId !== executionAccount()?.profileId) return false;
      return runtimes.get(profile.profileId)?.hasFreshStartupGateway?.(threadId, ...scope) === true;
    },
    readinessRuntimeEpoch: readinessEpoch,
    async inspectThreadResume(threadId, input = {}) {
      const profile = registry.forThread(threadId);
      const runtime = runtimes.get(profile.profileId);
      if (!runtime || activity.get(profile.profileId)?.accountId !== (executionAccount()?.profileId ?? null)) {
        return { ready: false, canRetryVerification: true,
          runtimeEpoch: readinessEpoch(threadId), reasonCode: "PROVIDER_RESUME_OUTCOME_UNKNOWN" };
      }
      const epoch = readinessEpoch(threadId);
      const options = await attach(executionAccount(), input);
      const proof = await runtime.inspectThreadResume(threadId, options);
      if (runtime !== runtimes.get(profile.profileId) || epoch !== readinessEpoch(threadId)) {
        return { ready: false, reasonCode: "PROVIDER_RESUME_OUTCOME_UNKNOWN" };
      }
      return { ...proof, runtimeEpoch: epoch };
    },
    async withExecutableTransition(operation) {
      target.assertExecutableChangeAllowed();
      replacingExecutable = true;
      try {
        if (!await allRecyclable([...runtimes])) throw new Error("此 Provider 正在执行、审批或恢复，请结束后再更改程序。");
        return await operation();
      } finally { replacingExecutable = false; }
    },
    runningPrograms() {
      return [...runtimes.entries()].flatMap(([profileId, runtime]) => {
        const transport = runtime.client?.transport;
        return transport?.process && transport.runningCommand ? [{ profileId: activity.get(profileId).accountId,
          path: transport.runningCommand, pid: transport.process.pid,
          initialized: transport.initialized }] : [];
      });
    },
    assertExecutableChangeAllowed() {
      if (replacingExecutable || closing.size || accountTransitions.size || [...runtimes.entries()].some(([id, runtime]) => !locallyIdle(id, runtime))) {
        throw new Error("此 Provider 正在执行、审批或恢复，请结束后再更改程序。");
      }
    },
    get notifications() { return runtimeFor(registry.current).notifications; },
    runtimeFor,
    assertProfileCapacity,
    canRefreshAuthentication(profile) {
      const runtime = runtimes.get(profile.profileId);
      return !runtime || recyclable(profile.profileId, runtime);
    },
    async refreshAuthentication(profile) {
      quotaScopes.delete(profile.profileId);
      const runtime = runtimes.get(profile.profileId);
      if (runtime && await recyclable(profile.profileId, runtime)) await release(profile.profileId);
    },
    canUpdateExecutionAccount(profile) {
      return allRecyclable([...runtimes].filter(([id]) => activity.get(id)?.accountId === profile.profileId));
    },
    async recycleExecutionAccount(profile) {
      quotaScopes.delete(profile.profileId);
      const matches = [...runtimes].filter(([id]) => activity.get(id)?.accountId === profile.profileId);
      if (!await allRecyclable(matches)) {
        throw switchError("CODEX_ACCOUNT_SWITCH_BUSY", "此账号仍有请求正在执行，请等待后重试。");
      }
      await Promise.all(matches.map(([id]) => release(id)));
    },
    async initialize() {
      const profile = registry.current;
      await prepareProfile(profile);
      return withExecutionRuntime(profile, runtime => runtime.initialize());
    },
    warmSessionRuntime(input) {
      return withExecutionRuntime(registry.current, runtime => runtime.warmSessionRuntime(input));
    },
    async startThread(input = {}) {
      const sourceThreadId = input.sourceThreadId ?? await measure("codex.source-route", () => resolveSourceThread(input));
      const profile = sourceThreadId ? registry.forThread(sourceThreadId) : registry.current;
      const lease = await measure("codex.acquire-runtime", () => acquireExecutionRuntime(profile));
      try {
        const preparedInput = await measure(prepared.has(profile.profileId) ? "codex.attach-cached" : "codex.attach-first",
          () => attach(lease.account, input));
        const result = await lease.runtime.startThread(preparedInput);
        try {
          await measure("codex.publish-route", () => registry.registerCreatedThread(profile, result.thread.id, measure));
        } catch (error) {
          await lease.runtime.archiveThread(result.thread.id).catch(() => {});
          throw error;
        }
        return result;
      } finally { lease.release(); }
    },
    async forkThread(threadId, input = {}) {
      const profile = registry.forThread(threadId);
      return withExecutionRuntime(profile, async (runtime, account) => {
        const result = await runtime.forkThread(threadId, await attach(account, input));
        try { await registry.register(profile, { threadId: result.thread.id }); }
        catch (error) { await runtime.archiveThread(result.thread.id).catch(() => {}); throw error; }
        return result;
      });
    },
    async runEphemeralPrompt(input = {}) {
      const profile = registry.current;
      return withExecutionRuntime(profile, async runtime => {
        await prepareProfile(profile);
        return runtime.runEphemeralPrompt(input.executionPolicy === "no-tools" ? input : await attach(profile, input));
      });
    },
    accountUsageScope() {
      const id = registry.current.profileId;
      if (!quotaScopes.has(id)) quotaScopes.set(id, randomUUID());
      return quotaScopes.get(id);
    },
    async readAccountRateLimitsForProfile(profile) {
      if (profile.mode !== "isolated" || registry.current.profileId === profile.profileId) {
        throw new Error("Account scope changed");
      }
      await assertProfileReady(profile);
      const command = typeof options.command === "function" ? await options.command() : options.command;
      return observeQuota(profile, async () => readRateLimitsWithEnvironment(await environment(profile, command), command));
    },
    async readAccountRateLimits() {
      const profile = registry.current;
      return withExecutionRuntime(profile, runtime => observeQuota(profile, () => runtime.readAccountRateLimits()));
    },
    async close() {
      await Promise.all([...runtimes.keys()].map(release));
      prepared.clear();
    }
  };
  const delegates = new Map();
  return new Proxy(target, { get(object, property) {
    if (property in object) return object[property];
    if (!threadMethods.has(property)) return undefined;
    if (delegates.has(property)) return delegates.get(property);
    const delegate = (threadId, ...args) => {
      const profile = registry.forThread(threadId);
      if (attachmentMethods.has(property)) {
        return attachExistingThread(property, threadId, args[0], args.slice(1));
      }
      if (property === "startTurn" || property === "executeCommand") {
        return withExecutionRuntime(profile, runtime => {
          if (!runtime.client?.threadResumeFingerprints?.has(threadId)) {
            throw switchError("CODEX_ACCOUNT_SWITCH_PREPARATION_REQUIRED", "请重新准备此会话后再发送消息。");
          }
          return runtime[property](threadId, ...args);
        });
      }
      if (executionMethods.has(property)) {
        return withExecutionRuntime(profile, runtime => runtime[property](threadId, ...args));
      }
      return runtimeFor(profile)[property](threadId, ...args);
    };
    delegates.set(property, delegate);
    return delegate;
  } });
}
