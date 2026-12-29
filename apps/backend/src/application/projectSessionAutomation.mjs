import { randomUUID } from "node:crypto";
import { completedCleanupStamp } from "../domain/taskDeletionUser.mjs";

const minute = 60_000;
const grace = 30 * minute;
const inspectionLifetime = 12 * minute;
const changed = () => Object.assign(new Error("清理条件已变化，已保留任务会话。"), {code:"CLEANUP_SCOPE_CHANGED"});

// Only device clearances are volatile. Grace follows the last completed turn
// or checklist edit, independently of when this process first inspected Git.
export class ProjectSessionAutomation {
  constructor({ cleanup, continuations, devices, review, now = Date.now }) {
    Object.assign(this,{cleanup,continuations,devices,review,now,store:cleanup.store});
    this.windows=new Map();
    this.reviewing=new Set();
    this.reviewQueue=new Map();
    this.notices=[];
    this.nextCleanup=0;
    this.pending=new Set();
    this.removing=0;
  }

  start() {
    if (this.timer || this.stopped) return;
    const run=advance=>this.tick(advance).catch(error=>console.warn("[project-automation]",error.code??error.message));
    this.timer=setInterval(()=>run(true),2*minute);
    this.timer.unref();
    // Populate the shared cleanup results after startup without advancing
    // unrelated sessions before their normal two-minute interval.
    run(false);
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

  async tick(advance=true) {
    if (this.scanning || this.stopped) return;
    this.scanning=true;
    try { await this.track(this.scan(advance)); }
    finally { this.scanning=false; }
  }

  async scan(advance) {
    const started=this.now();
    const cleanup=started>=this.nextCleanup;
    const unreviewed=new Map(), recommended=new Map();
    let cursor="";
    do {
      const page=await this.store.readProjectAutomationPage({cursor,advance,cleanup});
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
          if (this.reviewing.has(id)) continue;
          const group=candidate.needsReview ? unreviewed : recommended;
          if (!group.has(projectId)) group.set(projectId,[]);
          group.get(projectId).push(id);
        } catch (error) {
          console.warn("[project-automation]",disposition,id,error.code??error.message);
        }
      }
      cursor=page.next;
    } while (cursor && !this.stopped);
    if (cleanup && !this.stopped) {
      this.nextCleanup=started+10*minute;
      this.requestReviews(unreviewed);
      await this.prepareRecommendations(recommended);
      for (const [id,w] of this.windows) {
        if (w.deleting || w.checkedAt>=started) continue;
        if (w.automatic || started-w.checkedAt>inspectionLifetime) this.windows.delete(id);
      }
    }
  }

  // Only scheduled scans enqueue model work. A slow previous scan may still
  // own some IDs. The store checks the exact summary again when dequeued.
  requestReviews(projects) {
    if (this.stopped || !this.review) return;
    for (const [projectId,ids] of projects) {
      for (const id of ids) {
        if (this.reviewing.has(id)) continue;
        this.reviewing.add(id);
        if (!this.reviewQueue.has(projectId)) this.reviewQueue.set(projectId,[]);
        this.reviewQueue.get(projectId).push(id);
      }
    }
    if (!this.reviewQueue.size || this.reviewController) return;
    const controller=this.reviewController=new AbortController();
    this.track(this.drainReviews(controller.signal))
      .finally(()=>{ this.reviewController=null; if (!this.stopped && this.reviewQueue.size) this.requestReviews([]); })
      .catch(error=>{ if (!this.stopped) console.warn("[session-cleanup-review]",error.code ?? "REVIEW_FAILED"); });
  }

  async drainReviews(signal) {
    while (!signal.aborted && this.reviewQueue.size) {
      const projects=this.reviewQueue;
      this.reviewQueue=new Map();
      try {
        await this.review(projects,signal);
        // A newly tagged session need not wait for the next ten-minute scan.
        await this.prepareRecommendations(projects);
      } catch (error) {
        if (!signal.aborted) console.warn("[session-cleanup-review]",error.code ?? "REVIEW_FAILED");
      } finally {
        for (const ids of projects.values()) for (const id of ids) this.reviewing.delete(id);
      }
    }
  }

  async prepareRecommendations(projects) {
    for (const [projectId,ids] of projects) {
      for (let start=0;start<ids.length && !this.stopped;start+=64) {
        const targets=ids.slice(start,start+64).map(workerSessionId=>({workerSessionId}));
        let rows;
        try {
          await this.store.waitForSessionCleanupWindow?.();
          rows=await this.store.readSessionCleanupCandidates(projectId,targets,"","completed");
        } catch (error) {
          console.warn("[project-automation]",projectId,error.code ?? "CLEANUP_READ_FAILED");
          continue;
        }
        for (const item of rows) {
          if (this.stopped) return;
          if (item.reason || this.windows.get(item.workerSessionId)?.deleting) continue;
          try {
            const plan=await this.inspect(item);
            if (!plan) continue;
            if (await this.cleanup.deletion.canEraseSelection(item)) this.observe(item,plan);
            else this.invalidate(item);
          } catch (error) {
            this.invalidate(item);
            console.warn("[project-automation]",item.workerSessionId,error.code ?? "INSPECTION_FAILED");
          }
        }
      }
    }
  }

  async candidate(projectId,workerSessionId) {
    const [item]=await this.store.readSessionCleanupCandidates(projectId,[{workerSessionId}],"","completed");
    return item && !item.reason ? item : null;
  }

  actor(item,proof=item.stamp) {
    return { type:"project_cleanup", id:"project-cleanup:"+item.projectId, projectId:item.projectId,
      workerSessionId:item.workerSessionId, proof, revision:item.revision };
  }

  async inspect(item) {
    const plan=await this.cleanup.deletion.inspect(item.workerSessionId,this.actor(item),null,true,{item,preview:true});
    if (this.cleanup.planReason(plan,item)) return null;
    return plan;
  }

  observe(item,plan) {
    const id=item.workerSessionId, now=this.now();
    const selection=completedCleanupStamp(item,plan.inspection.worktree);
    const old=this.windows.get(id);
    if (this.stopped || old?.deleting || !selection || !Number.isFinite(item.lastActivityAt)) return null;
    if (old?.selection===selection && now-old.checkedAt<=inspectionLifetime) {
      old.checkedAt=now;
      // A manual preview may have checked this checkout before the model
      // finished. Only the current positive recommendation can enable auto.
      old.automatic=item.automatic;
      return old;
    }
    const w={projectId:item.projectId,id,sessionId:item.sessionId,proof:item.stamp,automatic:item.automatic,
      stamp:randomUUID(),selection,checkedAt:now,due:item.lastActivityAt+grace,clearances:new Map()};
    this.windows.set(id,w);
    return w;
  }

  invalidate(item) {
    const w=this.windows.get(item.workerSessionId);
    if (w?.proof===item.stamp) this.windows.delete(item.workerSessionId);
  }

  preparedWindow(item) {
    const w=this.windows.get(item.workerSessionId);
    return w && w.projectId===item.projectId && w.sessionId===item.sessionId && w.proof===item.stamp
      && this.now()-w.checkedAt<=inspectionLifetime ? w : null;
  }

  retentionReason(item,selection) {
    const w=this.windows.get(item.workerSessionId);
    if (!w || w.projectId!==item.projectId || w.proof!==item.stamp || selection!==w.selection) return "CLEANUP_SCOPE_CHANGED";
    if (w.due>this.now()) return "CLEANUP_GRACE";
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
  protect(actor,{projectId,additionalProjectIds=[],targets,cursor,intent},authenticate) {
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
      // A sheet can report its own draft check without triggering deletion.
      if (intent==="completed") {
        if (!w.deleting && this.cleared(w)) items.push({workerSessionId:w.id,logicalSessionId:w.id,
          sessionId:w.sessionId,state:"eligible",stamp:w.selection});
        continue;
      }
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
      if (!projects.has(w.projectId) || w.deleting || w.due>now || now-w.checkedAt>inspectionLifetime) continue;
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
    if (this.stopped || this.windows.get(w.id)!==w || w.due>now || now-w.checkedAt>inspectionLifetime) return false;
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
    if (!plan || completedCleanupStamp(item,plan.inspection.worktree)!==w.selection) return;
    const authenticate=async ()=>{
      const settings=(await this.store.getProject(w.projectId))?.sessionAutomation;
      if (!settings?.autoCleanupSessions || settings.revision!==item.revision || !this.cleared(w)) throw changed();
    };
    const result=await this.cleanup.start(this.actor(item,w.selection),w.stamp,item,plan,authenticate);
    if (result.state==="succeeded") this.notice(w.projectId,"cleanup");
    else if (result.state==="failed") this.notice(w.projectId,"cleanupFailed",result.errorCode);
  }
}
