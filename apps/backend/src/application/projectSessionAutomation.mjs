import { randomUUID } from "node:crypto";
import { worktreeProcessPreview } from "../utils/worktreeProcesses.mjs";
import { safePlanReason } from "./sessionCleanup.mjs";

const minute = 60_000;
const grace = 30 * minute;
const changed = () => Object.assign(new Error("清理条件已变化，已保留任务会话。"), {code:"CLEANUP_SCOPE_CHANGED"});

// One timer per host. Grace and client clearances are deliberately volatile:
// a restart or missed inspection must give the user another full grace period.
export class ProjectSessionAutomation {
  constructor({ cleanup, continuations, devices, now = () => performance.now() }) {
    Object.assign(this,{cleanup,continuations,devices,now,store:cleanup.store});
    this.windows=new Map();
    this.notices=[];
    this.nextCleanup=0;
    this.pending=new Set();
    this.removing=0;
  }

  start() {
    if (this.timer) return;
    this.timer=setInterval(()=>this.tick().catch(error=>console.warn("[project-automation]",error.code??error.message)),2*minute);
    this.timer.unref();
  }

  async stop() {
    this.stopped=true;
    clearInterval(this.timer);
    this.windows.clear();
    await Promise.allSettled([...this.pending]);
  }

  track(promise) {
    this.pending.add(promise);
    return promise.finally(()=>this.pending.delete(promise));
  }

  async tick() {
    if (this.scanning || this.stopped) return;
    this.scanning=true;
    try { await this.track(this.scan()); }
    finally { this.scanning=false; }
  }

  async scan() {
    const started=this.now();
    const cleanup=started>=this.nextCleanup;
    const seen=new Set();
    let cursor="",preview;
    do {
      const page=await this.store.readProjectAutomationPage({cursor,advance:true,cleanup});
      for (const candidate of page.items) {
        if (this.stopped) return;
        const {id,projectId,disposition}=candidate;
        try {
          if (disposition==="advance") {
            this.windows.delete(id);
            const result=await this.continuations.advanceProjectTaskSession(id);
            if (result.state==="queued") this.notice(projectId,"advance");
            continue;
          }
          await this.store.waitForSessionCleanupWindow?.();
          const item=await this.store.readAutomaticCleanupCandidate(projectId,id);
          if (!item) continue;
          const plan=await this.inspect(item,preview??=worktreeProcessPreview());
          if (!plan || this.stopped) continue;
          const now=this.now(), old=this.windows.get(id);
          seen.add(id);
          if (old?.proof===item.proof && now-old.checkedAt<=12*minute) {
            old.checkedAt=now;
          } else {
            this.windows.set(id,{projectId,id,sessionId:item.sessionId,proof:item.proof,stamp:randomUUID(),
              checkedAt:now,due:now+grace,clearances:new Map()});
          }
        } catch (error) {
          console.warn("[project-automation]",disposition,id,error.code??error.message);
        }
      }
      cursor=page.next;
    } while (cursor && !this.stopped);
    if (cleanup) {
      for (const id of this.windows.keys()) if (!seen.has(id)) this.windows.delete(id);
      this.nextCleanup=started+10*minute;
    }
  }

  actor(item) {
    return { type:"project_cleanup", id:"project-cleanup:"+item.projectId, projectId:item.projectId,
      workerSessionId:item.workerSessionId, proof:item.proof, revision:item.revision };
  }

  async inspect(item, preview) {
    const plan=await this.cleanup.deletion.inspect(item.workerSessionId,this.actor(item),null,true,{item,preview});
    const tree=plan.inspection?.worktree;
    if (safePlanReason(plan,item) || !tree || tree.headOid!==item.head || tree.branchName!==item.branch
        || tree.worktreeId!==item.workspace || tree.mergedIntoMain!==true || plan.parentWorkerSessionId
        || plan.inspection.repositoryId!==item.repositoryId || plan.inspection.processKeys?.length) return null;
    return plan;
  }

  notice(projectId,kind,reason) {
    this.notices.push({id:randomUUID(),projectId,kind,reason,at:this.now()});
    if (this.notices.length>100) this.notices.shift();
  }

  onWorkEvent(type,work) {
    const scope=work?.source?.projectAdvance?.scope;
    if (scope && type==="AgentWorkFailed") this.notice(scope.projectId,"advanceFailed",work.source?.dispatchBlock?.code ?? "自动推进发送失败，请查看任务会话。");
  }

  // Clients return only host-issued tokens for sessions with no local draft.
  // Missing, expired or revoked devices cannot approve a deletion.
  protect(actor,{projectId,targets},authenticate) {
    const now=this.now();
    const items=[];
    if (!targets.length) {
      for (const w of this.windows.values()) if (w.projectId===projectId && !w.deleting) w.clearances.delete(actor.id);
    }
    for (const target of targets) {
      const w=this.windows.get(target.workerSessionId);
      if (!w || w.projectId!==projectId || w.stamp!==target.stamp) continue;
      w.clearances.set(actor.id,{at:now,authenticate});
      if (!w.deleting && this.removing<2 && this.cleared(w)) {
        w.deleting=true;
        this.removing++;
        this.track(this.remove(w)).catch(error=>console.warn("[project-cleanup]",w.id,error.code??error.message))
          .finally(()=>{ this.removing--; if (this.windows.get(w.id)===w) this.windows.delete(w.id); });
      }
    }
    for (const w of this.windows.values()) {
      if (w.projectId!==projectId || w.deleting || w.due>now || items.length>=500) continue;
      items.push({workerSessionId:w.id,logicalSessionId:w.id,sessionId:w.sessionId,state:"eligible",stamp:w.stamp});
    }
    const notices=this.notices.filter(n=>n.projectId===projectId && now-n.at<5*minute)
      .map(({id,kind,reason})=>({id,kind,reason}));
    return {schemaVersion:1,items,notices};
  }

  cleared(w) {
    const now=this.now();
    if (this.stopped || this.windows.get(w.id)!==w || w.due>now || now-w.checkedAt>12*minute) return false;
    const clients=this.devices();
    return clients?.length>0 && clients.every(id=>{
      const clearance=w.clearances.get(id);
      if (!clearance || clearance.at<w.due || now-clearance.at>minute) return false;
      try { clearance.authenticate(); return true; } catch { return false; }
    });
  }

  async remove(w) {
    const item=await this.store.readAutomaticCleanupCandidate(w.projectId,w.id);
    if (!item || item.proof!==w.proof) return;
    const plan=await this.inspect(item,worktreeProcessPreview());
    if (!plan) return;
    const authenticate=async ()=>{
      const settings=(await this.store.getProject(w.projectId))?.sessionAutomation;
      if (!settings?.autoCleanupSessions || settings.revision!==item.revision || !this.cleared(w)) throw changed();
    };
    const result=await this.cleanup.start(this.actor(item),w.stamp,item,plan,authenticate);
    if (result.state==="succeeded") this.notice(w.projectId,"cleanup");
    else if (result.state==="failed") this.notice(w.projectId,"cleanupFailed",result.errorCode);
  }
}
