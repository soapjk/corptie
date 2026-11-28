import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";

export function createSessionErasure({store, registry, resources, observations, directory}) {
  const flights = new Map();
  async function remember(job) {
    if (!directory) return;
    const root = directory();
    await mkdir(root,{recursive:true,mode:0o700});
    const filename = createHash("sha256").update(job.sessionId).digest("hex") + ".json";
    const temporary = join(root,randomUUID()+".tmp");
    const handle = await open(temporary,"wx",0o600);
    try {
      await handle.writeFile(JSON.stringify({sessionId:job.sessionId,logicalSessionId:job.logicalSessionId}));
      await handle.sync();
    } finally {await handle.close();}
    await rename(temporary,join(root,filename));
    const dir = await open(root,"r");
    try {await dir.sync();} finally {await dir.close();}
  }
  // One outstanding maintenance write across all erasures. Rejoin the tail
  // after each commit so already waiting jobs and interactive writes can run.
  let pageQueue = Promise.resolve();
  let consecutiveTimeouts = 0;
  let resumeAt = 0;
  function nextPage(sessionId) {
    const page = pageQueue.then(async () => {
      await new Promise(resolve => setTimeout(resolve, Math.max(1, resumeAt - Date.now())));
      try {
        const result = await store.drainSessionErasurePage(sessionId);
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
  async function finish(job,context) {
    while (job?.historyPage != null) job = await nextPage(job.sessionId);
    if (!job) return {ok:true,deleted:true};
    await remember(job);
    for (const thread of job.threads) {
      const reference = { sessionId:job.sessionId,logicalSessionId:job.logicalSessionId,...thread,
        metadata:{session:{external:{cwd:thread.cwd,agentSessionId:thread.agentSessionId}}} };
      try {
        const result = await registry.invoke(thread.providerId,AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,reference,context);
        if (result === false) throw Object.assign(new Error("Provider refused Session deletion"),{code:"PROVIDER_SESSION_DELETE_REJECTED"});
      } catch (error) {
        if (!["SESSION_NOT_FOUND","THREAD_NOT_FOUND"].includes(error.code)) throw error;
      }
      await store.advanceSessionErasure(job.sessionId,thread);
    }
    if (job.hasRawObservations) await observations.eraseSessionFiles(job.sessionId);
    await resources?.reclaimSession(job);
    await store.advanceSessionErasure(job.sessionId,"complete");
    return {ok:true,deleted:true,sessionId:job.sessionId,logicalSessionId:job.logicalSessionId,providerDeleted:true};
  }
  async function erase(id,context,service) {
    let job = await store.readSessionErasure(id);
    if (job?.completed) return {ok:true,deleted:true,sessionId:id,providerDeleted:true};
    if (!job) {
      const ref = await service.referenceFor(id);
      await service.coordinationRequests?.cancelForMain(ref.logicalSessionId);
      job = await store.removeSessionApplicationBinding(Object.fromEntries(
        ["sessionId","logicalSessionId","bindingId","routingVersion","providerId","providerSessionId"].map(k=>[k,ref[k]??null])),true,context?.source === "task-deletion");
    }
    if (job.completed) return {ok:true,deleted:true,sessionId:id,providerDeleted:true};
    if (!flights.has(job.sessionId)) flights.set(job.sessionId, finish(job,context).finally(()=>flights.delete(job.sessionId)));
    return flights.get(job.sessionId);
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
  return {erase,replay};
}
