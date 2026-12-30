import { createHash } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";

// Load legacy project deletions once per startup. Retry only the candidates
// that could not be retired. New project deletions already enqueue their jobs.
export function createSessionErasureRecovery({store, deleteSession, logError}) {
  let pendingDiscussions;
  let draining = false;
  async function recoverDiscussions() {
    pendingDiscussions ??= await store.listOrphanProjectDiscussions();
    const retry = [];
    for (const target of pendingDiscussions) {
      try {
        await store.retireDeletedProjectDiscussion(target.projectId, target.sessionId);
      } catch (error) {
        retry.push(target);
        logError("project.discussion.erasure", error);
      }
    }
    pendingDiscussions = retry;
  }
  return async function drainSessionErasures() {
    if (draining) return;
    draining = true;
    try {
      // Existing erasure jobs must keep progressing even if discovery failed.
      await recoverDiscussions().catch(error => logError("project.discussion.discovery", error));
      for (const row of await store.listSessionErasures(null, {independentOnly:true})) {
        await deleteSession(row.session_id, {source:"erasure-retry"})
          .catch(error => logError("session.erasure", error));
      }
    } finally { draining = false; }
  };
}

// Retry only a database checkpoint whose outcome is known. Never replay
// Provider deletion, filesystem reclamation or an unacknowledged commit.
async function checkpoint(write) {
  for (let attempt = 0; ; attempt++) {
    try { return await write(); }
    catch (error) {
      const notQueued = error.outcome === "not_submitted" && ["STORE_QUEUE_TIMEOUT","STORE_QUEUE_FULL"].includes(error.code);
      if (attempt >= 3 || !(notQueued || error.code === "STORE_WRITE_NOT_COMMITTED")) throw error;
      await delay(100 * 2 ** attempt);
    }
  }
}

export function createSessionErasure({store, registry, resources, observations, directory}) {
  const flights = new Map();
  // A fork dependency cannot change on a timer. Try again after another
  // native deletion, a manual retry or a restart. Keep the durable job intact.
  const blockedForks = new Map();
  // One outstanding maintenance write across all erasures. Rejoin the tail
  // after each commit so already waiting jobs and interactive writes can run.
  let pageQueue = Promise.resolve();
  const cleanup = { ready: Promise.resolve(), timeouts: 0, resumeAt: 0, pageSize: 32, fastPages: 0 };
  const regular = { ready: Promise.resolve(), timeouts: 0, resumeAt: 0, pageSize: 128 };
  function schedulePage(sessionId, policy) {
    const page = pageQueue.then(async () => {
      try {
        const background = policy === cleanup;
        const started = performance.now();
        const result = await checkpoint(() => store.drainSessionErasurePage(sessionId, policy.pageSize, background));
        const elapsed = performance.now() - started;
        // Include writer contention and commit cost. Adapt only between commits.
        if (background && elapsed > 20) {
          cleanup.fastPages = 0;
          cleanup.pageSize = Math.max(1, cleanup.pageSize >> 1);
          cleanup.resumeAt = Date.now() + Math.min(2000, Math.ceil(elapsed * 2));
        } else if (background && elapsed < 10 && ++cleanup.fastPages >= 4) {
          cleanup.fastPages = 0;
          cleanup.pageSize = Math.min(128, cleanup.pageSize * 2);
        }
        policy.timeouts = 0;
        return result;
      } catch (error) {
        if (["STORE_WRITE_TIMEOUT", "STORE_QUEUE_TIMEOUT", "STORE_QUEUE_FULL"].includes(error.code)) {
          policy.timeouts = Math.min(7, policy.timeouts + 1);
          policy.resumeAt = Date.now() + 250 * 2 ** policy.timeouts;
        }
        throw error;
      }
    });
    pageQueue = page.then(() => {}, () => {});
    return page;
  }
  async function nextPage(job) {
    const policy = job.cleanupOperationId ? cleanup : regular;
    for (;;) {
      // Keep FIFO within each priority. Only actual writes share a queue:
      // regular deletions must not wait behind a cleanup's idle timer.
      const pending = policy.ready.then(async () => {
        await new Promise(resolve => setTimeout(resolve, Math.max(1, policy.resumeAt - Date.now())));
        if (policy === cleanup) await store.waitForSessionCleanupWindow?.();
        return schedulePage(job.sessionId, policy);
      });
      policy.ready = pending.then(() => {}, () => {});
      try {
        const result = await pending;
        if (job.cleanupOperationId && job.cleanupOperationId !== result?.cleanupOperationId
          || result && (result.sessionId!==job.sessionId || result.logicalSessionId!==job.logicalSessionId
            || result.workerSessionId!==job.workerSessionId))
          throw Object.assign(new Error("清理作业已变化。"), {code:"CLEANUP_SCOPE_CHANGED"});
        return result;
      } catch (error) {
        // A full or occupied queue has not performed a write. Rejoin at the
        // back after the shared backoff. A lost ACK must use durable recovery.
        if (policy !== cleanup || error.outcome !== "not_submitted"
            || !["STORE_QUEUE_TIMEOUT","STORE_QUEUE_FULL"].includes(error.code)) throw error;
      }
    }
  }
  async function finish(job,context) {
    for (const thread of job.threads ?? []) {
      const reference = { ...thread,sessionId:job.sessionId,logicalSessionId:job.logicalSessionId,
        metadata:{session:{external:{cwd:thread.cwd,agentSessionId:thread.agentSessionId}}} };
      try {
        const result = await registry.invoke(thread.providerId,AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,reference,context);
        if (result === false) throw Object.assign(new Error("Provider refused Session deletion"),{code:"PROVIDER_SESSION_DELETE_REJECTED"});
      } catch (error) {
        if (error.code === "SESSION_FORK_DEPENDENCY") blockedForks.set(job.sessionId, thread.providerId);
        if (!["SESSION_NOT_FOUND","THREAD_NOT_FOUND"].includes(error.code)) throw error;
      }
      for (const [id, provider] of blockedForks) {
        if (provider === thread.providerId) blockedForks.delete(id);
      }
      await checkpoint(() => store.advanceSessionErasure(job.sessionId,thread));
    }
    if (job.hasRawObservations) await observations.eraseSessionFiles(job.sessionId);
    await resources?.reclaimSession(job);
    if (directory) {
      const name = createHash("sha256").update(job.sessionId).digest("hex") + ".json";
      await unlink(join(directory(), name)).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
    while (job?.historyPage != null) job = await nextPage(job);
    if (!job) return {ok:true,deleted:true};
    while ((await checkpoint(() => store.advanceSessionErasure(job.sessionId,"complete")))?.pendingReceipts) {
      await delay(1);
    }
    return {ok:true,deleted:true,sessionId:job.sessionId,logicalSessionId:job.logicalSessionId,providerDeleted:true};
  }
  async function drain(job, context) {
    if (job.completed) return {ok:true,deleted:true,sessionId:job.sessionId,providerDeleted:true};
    if (!flights.has(job.sessionId)) flights.set(job.sessionId, finish(job,context).finally(()=>flights.delete(job.sessionId)));
    return flights.get(job.sessionId);
  }
  async function erase(id,context,service) {
    const cleanupOperationId = context?.cleanupOperationId;
    let job = await store.readSessionErasure(id);
    if (job && !job.completed && (job.sessionId!==id && job.logicalSessionId!==id
      || context?.workerSessionId && (job.workerSessionId!==context.workerSessionId || job.sessionId!==id)))
      throw Object.assign(new Error("会话销毁作业归属已变化。"), {code:"CLEANUP_SCOPE_CHANGED"});
    if (cleanupOperationId && (job || context.resumeHistory) && job?.cleanupOperationId !== cleanupOperationId) {
      throw Object.assign(new Error("清理作业与会话不匹配。"), {code:"CLEANUP_SCOPE_CHANGED"});
    }
    if (context?.source === "erasure-retry" && blockedForks.has(job?.sessionId)) {
      return {ok:true, deleted:false, pending:true, sessionId:job.sessionId};
    }
    if (job?.completed) return {ok:true,deleted:true,sessionId:id,providerDeleted:true};
    if (!job) {
      let ref;
      try { ref = await service.referenceFor(id); }
      catch (error) {
        if (!cleanupOperationId && error.code === "SESSION_NOT_FOUND" && id?.trim()) return {ok:true,deleted:true,sessionId:id};
        throw error;
      }
      if (context?.workerSessionId) {
        const session=await store.getSession(ref.sessionId);
        if (ref.sessionId!==id || session?.workerSessionId!==context.workerSessionId
          || session.logicalSessionId!==ref.logicalSessionId)
          throw Object.assign(new Error("会话销毁目标已变化。"),{code:"CLEANUP_SCOPE_CHANGED"});
      }
      await service.coordinationRequests?.cancelForMain(ref.logicalSessionId);
      job = await store.removeSessionApplicationBinding(Object.fromEntries(
        ["sessionId","logicalSessionId","bindingId","routingVersion","providerId","providerSessionId"].map(k=>[k,ref[k]??null])),
        cleanupOperationId ? {cleanupOperationId} : {});
      if (!job?.completed && (job?.sessionId!==ref.sessionId || (job.logicalSessionId??null)!==(ref.logicalSessionId??null)
        || context?.workerSessionId && job.workerSessionId!==context.workerSessionId
        || cleanupOperationId && job.cleanupOperationId!==cleanupOperationId))
        throw Object.assign(new Error("会话销毁目标已变化。"),{code:"CLEANUP_SCOPE_CHANGED"});
    }
    return drain(job, context);
  }
  async function replay() {
    if (!directory) return;
    const path = directory();
    const files = await readdir(path).catch(error=>{if(error.code==="ENOENT")return []; throw error;});
    for (const name of files.filter(n=>/^[0-9a-f]{64}\.json$/.test(n))) {
      const ref = JSON.parse(await readFile(join(path,name),"utf8"));
      if (createHash("sha256").update(ref.sessionId).digest("hex")+".json" !== name) throw new Error("Invalid erasure receipt");
      if (!await store.readSessionErasure(ref.sessionId)) await store.replaySessionErasure(ref);
      // The normal erasure runner disposes Provider and file resources before paging history.
    }
  }
  return {erase,drain,replay};
}
