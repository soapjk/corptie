import { createHash } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";

export function createSessionErasure({store, registry, resources, observations, directory}) {
  const flights = new Map();
  // A fork dependency cannot change on a timer. Try again after another
  // native deletion, a manual retry or a restart. Keep the durable job intact.
  const blockedForks = new Map();
  // One outstanding maintenance write across all erasures. Rejoin the tail
  // after each commit so already waiting jobs and interactive writes can run.
  let pageQueue = Promise.resolve();
  let consecutiveTimeouts = 0;
  let resumeAt = 0;
  let pageSize = 32;
  let fastPages = 0;
  function schedulePage(sessionId) {
    const page = pageQueue.then(async () => {
      await new Promise(resolve => setTimeout(resolve, Math.max(1, resumeAt - Date.now())));
      await store.waitForSessionCleanupWindow?.();
      try {
        const started = performance.now();
        const result = await store.drainSessionErasurePage(sessionId, pageSize);
        const elapsed = performance.now() - started;
        // Include writer contention and commit cost. Adapt only between commits.
        if (elapsed > 20) {
          fastPages = 0;
          pageSize = Math.max(1, pageSize >> 1);
          resumeAt = Date.now() + Math.min(2000, Math.ceil(elapsed * 2));
        } else if (elapsed < 10 && ++fastPages >= 4) {
          fastPages = 0;
          pageSize = Math.min(128, pageSize * 2);
        }
        consecutiveTimeouts = 0;
        return result;
      } catch (error) {
        if (["STORE_WRITE_TIMEOUT", "STORE_QUEUE_TIMEOUT", "STORE_QUEUE_FULL"].includes(error.code)) {
          consecutiveTimeouts = Math.min(7, consecutiveTimeouts + 1);
          resumeAt = Date.now() + 250 * 2 ** consecutiveTimeouts;
        }
        throw error;
      }
    });
    pageQueue = page.catch(() => {});
    return page;
  }
  async function nextPage(sessionId) {
    for (;;) {
      try { return await schedulePage(sessionId); }
      catch (error) {
        // A full or occupied queue has not performed a write. Rejoin at the
        // back after the shared backoff. A lost ACK must use durable recovery.
        if (error.outcome !== "not_submitted" || !["STORE_QUEUE_TIMEOUT","STORE_QUEUE_FULL"].includes(error.code)) throw error;
      }
    }
  }
  async function finish(job,context) {
    while (job?.historyPage != null) job = await nextPage(job.sessionId);
    if (!job) return {ok:true,deleted:true};
    for (const thread of job.threads) {
      const reference = { sessionId:job.sessionId,logicalSessionId:job.logicalSessionId,...thread,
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
      await store.advanceSessionErasure(job.sessionId,thread);
    }
    if (job.hasRawObservations) await observations.eraseSessionFiles(job.sessionId);
    await resources?.reclaimSession(job);
    if (directory) {
      const name = createHash("sha256").update(job.sessionId).digest("hex") + ".json";
      await unlink(join(directory(), name)).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
    await store.advanceSessionErasure(job.sessionId,"complete");
    return {ok:true,deleted:true,sessionId:job.sessionId,logicalSessionId:job.logicalSessionId,providerDeleted:true};
  }
  async function drain(job, context) {
    if (job.completed) return {ok:true,deleted:true,sessionId:job.sessionId,providerDeleted:true};
    if (!flights.has(job.sessionId)) flights.set(job.sessionId, finish(job,context).finally(()=>flights.delete(job.sessionId)));
    return flights.get(job.sessionId);
  }
  async function erase(id,context,service) {
    let job = await store.readSessionErasure(id);
    if (context?.source === "erasure-retry" && blockedForks.has(job?.sessionId)) {
      return {ok:true, deleted:false, pending:true, sessionId:job.sessionId};
    }
    if (job?.completed) return {ok:true,deleted:true,sessionId:id,providerDeleted:true};
    if (!job) {
      let ref;
      try { ref = await service.referenceFor(id); }
      catch (error) {
        if (error.code === "SESSION_NOT_FOUND" && id?.trim()) return {ok:true,deleted:true,sessionId:id};
        throw error;
      }
      await service.coordinationRequests?.cancelForMain(ref.logicalSessionId);
      job = await store.removeSessionApplicationBinding(Object.fromEntries(
        ["sessionId","logicalSessionId","bindingId","routingVersion","providerId","providerSessionId"].map(k=>[k,ref[k]??null])));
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
      let job = await store.readSessionErasure(ref.sessionId);
      while (job?.historyPage != null) job = await nextPage(job.sessionId);
    }
  }
  return {erase,drain,replay};
}
