import { randomUUID } from "node:crypto";

const minute = 60_000;
const grace = 30 * minute;
const changed = () => Object.assign(new Error("清理条件已变化，已保留任务会话。"), {code:"CLEANUP_SCOPE_CHANGED"});

// One timer per host. Grace and client clearances are deliberately volatile:
// a restart or missed inspection must give the user another full grace period.
export class ProjectSessionAutomation {
  constructor({ cleanup, continuations, devices, review, now = () => performance.now() }) {
    Object.assign(this,{cleanup,continuations,devices,review,now,store:cleanup.store});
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
    this.reviewController?.abort();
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
    const projects=new Map();
    let cursor="";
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
          if (candidate.needsReview) {
            if (!projects.has(projectId)) projects.set(projectId,[]);
            projects.get(projectId).push(id);
            continue;
          }
          await this.store.waitForSessionCleanupWindow?.();
          const item=await this.candidate(projectId,id);
          if (!item) continue;
          const plan=await this.inspect(item);
          if (!plan || this.stopped) continue;
          const now=this.now(), old=this.windows.get(id);
          seen.add(id);
          if (old?.proof===item.stamp && now-old.checkedAt<=12*minute) {
            old.checkedAt=now;
          } else {
            this.windows.set(id,{projectId,id,sessionId:item.sessionId,proof:item.stamp,automatic:item.automatic,stamp:randomUUID(),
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
      if (projects.size && !this.stopped && !this.reviewController) {
        const controller=this.reviewController=new AbortController();
        this.track(this.review(projects,controller.signal))
          .catch(error=>{ if (!this.stopped) console.warn("[session-cleanup-review]",error.code ?? "REVIEW_FAILED"); })
          .finally(()=>{ this.reviewController=null; });
      }
    }
  }

  async candidate(projectId,workerSessionId) {
    const [item]=await this.store.readSessionCleanupCandidates(projectId,[{workerSessionId}],"","completed");
    return item && !item.reason ? item : null;
  }

  actor(item) {
    return { type:"project_cleanup", id:"project-cleanup:"+item.projectId, projectId:item.projectId,
      workerSessionId:item.workerSessionId, proof:item.stamp, revision:item.revision };
  }

  async inspect(item) {
    const plan=await this.cleanup.deletion.inspect(item.workerSessionId,this.actor(item),null,true,{item,preview:true});
    if (this.cleanup.planReason(plan,item)) return null;
    return plan;
  }

  invalidate(item) {
    const w=this.windows.get(item.workerSessionId);
    if (w?.proof===item.stamp) this.windows.delete(item.workerSessionId);
  }

  retentionReason(item) {
    const w=this.windows.get(item.workerSessionId);
    if (!w || w.projectId!==item.projectId || w.proof!==item.stamp || w.due>this.now()) return "CLEANUP_GRACE";
    if (w.deleting) return "RESOURCE_BUSY";
    return this.cleared(w) ? null : "CLEANUP_DEVICE_PROTECTION";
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
  protect(actor,{projectId,additionalProjectIds=[],targets,cursor},authenticate) {
    const now=this.now();
    const items=[];
    const projects=new Set([projectId,...additionalProjectIds]);
    if (!targets.length && !cursor) {
      for (const w of this.windows.values()) if (projects.has(w.projectId) && !w.deleting) w.clearances.delete(actor.id);
    }
    for (const target of targets) {
      const w=this.windows.get(target.workerSessionId);
      if (!w || !projects.has(w.projectId) || w.stamp!==target.stamp) continue;
      w.clearances.set(actor.id,{at:now,authenticate});
      if (w.automatic && !w.deleting && this.removing<2 && this.cleared(w)) {
        w.deleting=true;
        this.removing++;
        this.track(this.remove(w)).catch(error=>console.warn("[project-cleanup]",w.id,error.code??error.message))
          .finally(()=>{ this.removing--; if (this.windows.get(w.id)===w) this.windows.delete(w.id); });
      }
    }
    // Resume at the first unissued token. A page acknowledgement must not
    // revoke earlier pages or generate a duplicate list.
    let next=null;
    if (!targets.length) for (const w of this.windows.values()) {
      if (cursor && cursor!==w.stamp) continue;
      cursor=null;
      if (!projects.has(w.projectId) || w.deleting || w.due>now) continue;
      if (items.length===500) { next=w.stamp; break; }
      items.push({workerSessionId:w.id,logicalSessionId:w.id,sessionId:w.sessionId,state:"eligible",stamp:w.stamp,
        automatic:w.automatic});
    }
    const notices=this.notices.filter(n=>n.projectId===projectId && now-n.at<5*minute)
      .map(({id,kind,reason})=>({id,kind,reason}));
    return {schemaVersion:1,items,notices,next};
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
    const item=await this.candidate(w.projectId,w.id);
    if (!item?.automatic || item.stamp!==w.proof) return;
    const plan=await this.inspect(item);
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
