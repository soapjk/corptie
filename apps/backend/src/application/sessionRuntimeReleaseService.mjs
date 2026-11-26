import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
const DEFAULT_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

// Archives are persistence boundaries, not Provider deletion boundaries. This
// service waits for committed work to settle and then releases only the live
// Provider runtime/subscription. The logical route and Provider Thread remain
// available for a later resume.
export class SessionRuntimeReleaseService {
  constructor({ store, sessionService, schedule = setTimeout, cancel = clearTimeout, logger = console } = {}) {
    if (!store || !sessionService) {
      throw new TypeError("SessionRuntimeReleaseService requires a Store and Session application service.");
    }
    this.store = store;
    this.sessionService = sessionService;
    this.schedule = schedule;
    this.cancel = cancel;
    this.logger = logger;
    this.pending = new Map();
    this.reconciliationConcurrency = 4;
  }

  request(sessionId, reason = "archived") {
    if (!sessionId) return Promise.resolve({ status: "skipped", reason: "session_missing" });
    const current = this.pending.get(sessionId);
    if (current) return current.promise;
    const state = { attempts: 0, timer: null, resolve: null };
    state.promise = new Promise((resolve) => { state.resolve = resolve; });
    this.pending.set(sessionId, state);
    this.#launchAttempt(sessionId, reason, state);
    return state.promise;
  }

  cancelPending(sessionId) {
    const state = this.pending.get(sessionId);
    if (!state) return false;
    if (state.timer) this.cancel(state.timer);
    this.pending.delete(sessionId);
    state.resolve({ status: "cancelled", reason: "session_unarchived" });
    return true;
  }

  async restore(sessionId) {
    this.cancelPending(sessionId);
    const claim=await this.store.prepareSessionRuntimeRestore(sessionId);
    let resumed=false;
    try {
      const result=await this.sessionService.resumeSession(sessionId,{source:'session-unarchive-runtime-restore',purpose:'session-unarchive'});resumed=true;
      await this.store.settleSessionRuntimeRestore(claim,'completed');return result;
    } catch(error){
      if(resumed||isWorkspaceOutcomeUnknown(error))throw workspaceOutcomeUnknown('Session resume outcome requires reconciliation.',error);
      await this.store.settleSessionRuntimeRestore(claim,'rejected');throw error;
    }
  }

  async reconcileArchivedSessions() {
    const sessions = this.store.listArchivedSessionsPendingRuntimeRelease
      ? (await this.store.listArchivedSessionsPendingRuntimeRelease({ limit: 100 }))
      : (await this.store.listSessions({ archived: true }));
    void this.#requestReconciliationBatch(sessions);
    return sessions.length;
  }

  async #requestReconciliationBatch(sessions) {
    let cursor = 0;
    const worker = async () => {
      while (cursor < sessions.length) {
        const session = sessions[cursor];
        cursor += 1;
        await this.request(session.id, session.archiveReason ?? "startup-reconcile");
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(this.reconciliationConcurrency, sessions.length) },
      async () => (await worker())
    ));
  }

  async releaseCompletedTaskSessions(taskId) {
    const sessions = this.store.listArchivedSessionsPendingRuntimeRelease
      ? (await this.store.listArchivedSessionsPendingRuntimeRelease({ taskId, limit: 100 }))
      : (await this.store.listSessions({ archived: true })).filter((session) => session.taskId === taskId);
    for (const session of sessions) void this.request(session.id, "task-completed");
    return sessions.length;
  }

  #launchAttempt(sessionId,reason,state){
    void this.#attempt(sessionId,reason,state).catch(error=>this.#finish(sessionId,state,{status:isWorkspaceOutcomeUnknown(error)?'unknown':'error',reason:isWorkspaceOutcomeUnknown(error)?'outcome_unknown':error.code??'runtime_release_unavailable'}));
  }
  async #attempt(sessionId, reason, state) {
    if (this.pending.get(sessionId) !== state) return;
    const session = (await this.store.getSession(sessionId));
    if (!session || session.archived !== true) {
      this.#finish(sessionId, state, { status: "skipped", reason: session ? "session_not_archived" : "session_missing" });
      return;
    }
    if ((await this.store.hasUnsettledSessionRuntimeWork(sessionId))) {
      this.#retry(sessionId, reason, state);
      return;
    }
    const claim=await this.store.claimArchivedSessionRuntimeRelease(sessionId,reason);
    if(!claim.allowed){
      if(claim.reason==='session_busy'){this.#retry(sessionId,reason,state);return;}
      this.#finish(sessionId,state,{status:claim.reason==='outcome_unknown'?'unknown':'skipped',reason:claim.reason});return;
    }
    let disconnected=false;
    try {
      const result=await this.sessionService.disconnectSession(sessionId,{source:'session-archive-runtime-release',reason});disconnected=true;
      await this.store.settleArchivedSessionRuntimeRelease(claim,{outcome:'completed',reason});
      this.#finish(sessionId,state,{status:'released',result});
    } catch(error) {
      if(disconnected||isWorkspaceOutcomeUnknown(error)){
        this.#finish(sessionId,state,{status:'unknown',reason:'outcome_unknown'});return;
      }
      await this.store.settleArchivedSessionRuntimeRelease(claim,{outcome:'rejected',reason});
      this.logger.warn?.(`[session-runtime-release] retry session=${sessionId} reason=${reason} code=${error?.code??'unknown'}`);
      this.#retry(sessionId,reason,state);
    }
  }

  #retry(sessionId, reason, state) {
    state.attempts += 1;
    const delay = Math.min(MAX_RETRY_MS, DEFAULT_RETRY_MS * (2 ** Math.min(5, state.attempts - 1)));
    state.timer = this.schedule(() => {
      state.timer = null;
      this.#launchAttempt(sessionId, reason, state);
    }, delay);
    state.timer?.unref?.();
  }

  #finish(sessionId, state, result) {
    if (this.pending.get(sessionId) !== state) return;
    this.pending.delete(sessionId);
    state.resolve(result);
  }
}
