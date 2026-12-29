import { randomUUID } from "node:crypto";
import { completedCleanupStamp } from "../domain/taskDeletionUser.mjs";

const minute = 60_000;
const grace = 30 * minute;
const inspectionLifetime = 12 * minute;
const changed = () => Object.assign(new Error("清理条件已变化，已保留任务会话。"), {code:"CLEANUP_SCOPE_CHANGED"});

// The project host prepares both manual and automatic cleanup. Grace follows
// the last completed turn or checklist edit, even across a host restart.
export class ProjectSessionAutomation {
  constructor({ cleanup, continuations, review, now = Date.now }) {
    Object.assign(this,{cleanup,continuations,review,now,store:cleanup.store});
    this.windows=new Map();
    this.reviewing=new Set();
    this.reviewQueue=new Map();
    this.notices=[];
    this.nextCleanup=0;
    this.pending=new Set();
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
    const unreviewed=new Map(), candidates=new Map();
    let cursor="";
    do {
      const page=await this.store.readProjectAutomationPage({cursor,advance,cleanup});
      for (const candidate of page.items) {
        if (this.stopped) return;
        const {id,projectId,action}=candidate;
        try {
          if (action==="advance") {
            this.windows.delete(id);
            const result=await this.continuations.advanceProjectTaskSession(id);
            if (result.state==="queued") this.notice(projectId,"advance");
            continue;
          }
          if (action!=="cleanup") continue;
          if (!candidates.has(projectId)) candidates.set(projectId,[]);
          candidates.get(projectId).push(id);
          if (candidate.needsReview && !this.reviewing.has(id)) {
            if (!unreviewed.has(projectId)) unreviewed.set(projectId,[]);
            unreviewed.get(projectId).push(id);
          }
        } catch (error) {
          console.warn("[project-automation]",action,id,error.code??error.message);
        }
      }
      cursor=page.next;
    } while (cursor && !this.stopped);
    if (cleanup && !this.stopped) {
      this.nextCleanup=started+10*minute;
      // Publish manual choices even when the model is slow or unavailable.
      await this.prepareCleanup(candidates);
      this.requestReviews(unreviewed);
      for (const [id,w] of this.windows) {
        if (!w.deleting && w.checkedAt<started) this.windows.delete(id);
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
        // Manual lists read the updated recommendation from the summary.
        // Only an actual automatic deletion needs a fresh checkout after inference.
        if (!signal.aborted) await this.prepareCleanup(projects,true);
      } catch (error) {
        if (!signal.aborted) console.warn("[session-cleanup-review]",error.code ?? "REVIEW_FAILED");
      } finally {
        for (const ids of projects.values()) for (const id of ids) this.reviewing.delete(id);
      }
    }
  }

  async prepareCleanup(projects,automaticOnly=false) {
    for (const [projectId,ids] of projects) {
      if (this.stopped) return;
      if (automaticOnly && !(await this.store.getProject(projectId))?.sessionAutomation?.autoCleanupSessions) continue;
      for (let start=0;start<ids.length && !this.stopped;start+=64) {
        const targets=ids.slice(start,start+64).map(workerSessionId=>({workerSessionId}));
        let rows;
        try {
          await this.store.waitForSessionCleanupWindow?.();
          rows=await this.store.readSessionCleanupCandidates(projectId,targets,"","completed","manual");
        } catch (error) {
          console.warn("[project-automation]",projectId,error.code ?? "CLEANUP_READ_FAILED");
          continue;
        }
        for (const item of rows) {
          if (this.stopped) return;
          const id=item.workerSessionId;
          if (this.windows.get(id)?.deleting || automaticOnly && !item.automatic) continue;
          if (item.reason) {
            // A lightweight list cannot rediscover failures in task history.
            if (item.scope) this.windows.set(id,{projectId,sessionId:item.sessionId,scope:item.scope,
              selection:null,checkedAt:this.now(),reason:item.reason});
            else this.windows.delete(id);
            continue;
          }
          const actor={type:"project_cleanup",id:"project-cleanup:"+projectId,projectId,
            workerSessionId:id,proof:item.stamp,revision:item.revision};
          let plan, reason;
          try {
            plan=await this.cleanup.deletion.inspect(id,actor,null,true,{item,preview:true});
            reason=this.cleanup.planReason(plan,item);
            if (!reason && !await this.cleanup.deletion.canEraseSelection(item)) reason="PROVIDER_UNAVAILABLE";
          } catch (error) {
            reason=error.code==="STORE_READ_TIMEOUT" ? error.code : "INSPECTION_FAILED";
            console.warn("[project-automation]",id,error.code ?? reason);
          }
          if (this.stopped) return;
          const w={projectId,sessionId:item.sessionId,proof:item.stamp,scope:item.scope,
            selection:reason ? null : completedCleanupStamp(item,plan.inspection.worktree),
            checkedAt:this.now(),due:item.lastActivityAt+grace,reason};
          this.windows.set(id,w);
          if (item.automatic && !this.retentionReason(item,w.selection,w)) {
            await this.remove(item,plan,actor,w);
          }
        }
      }
    }
  }

  invalidate(item) {
    const w=this.windows.get(item.workerSessionId);
    if (w?.proof===item.stamp) this.windows.delete(item.workerSessionId);
  }

  preparedWindow(item) {
    const w=this.windows.get(item.workerSessionId);
    if (!w || w.projectId!==item.projectId || w.sessionId!==item.sessionId
        || this.now()-w.checkedAt>inspectionLifetime) return null;
    // Lists use the lightweight projection. Submissions and automatic starts
    // always bind the full evidence read by the host.
    return (item.stamp ? w.proof===item.stamp : item.scope && item.scope===w.scope) ? w : null;
  }

  retentionReason(item,selection,w=this.preparedWindow(item)) {
    if (!w || selection!==w.selection) return "CLEANUP_SCOPE_CHANGED";
    if (w.reason) return w.reason;
    if (!selection || !Number.isFinite(w.due)) return "INSPECTION_FAILED";
    if (w.due>this.now()) return "CLEANUP_GRACE";
    return w.deleting ? "RESOURCE_BUSY" : null;
  }

  notice(projectId,kind,reason) {
    this.notices.push({id:randomUUID(),projectId,kind,reason,at:this.now()});
    if (this.notices.length>100) this.notices.shift();
  }

  onWorkEvent(type,work) {
    const scope=work?.source?.projectAdvance?.scope;
    if (scope && type==="AgentWorkFailed") this.notice(scope.projectId,"advanceFailed",work.source?.dispatchBlock?.code ?? "自动推进发送失败，请查看任务会话。");
  }

  projectNotices(projectId) {
    const now=this.now();
    return this.notices.filter(n=>n.projectId===projectId && now-n.at<5*minute)
      .map(({id,kind,reason})=>({id,kind,reason}));
  }

  async remove(item,plan,actor,w) {
    const id=item.workerSessionId;
    w.deleting=true;
    const authenticate=async ()=>{
      const settings=(await this.store.getProject(w.projectId))?.sessionAutomation;
      if (!settings?.autoCleanupSessions || settings.revision!==item.revision
          || this.stopped || this.preparedWindow(item)!==w) throw changed();
    };
    try {
      // Reuse this scan's inspection. The writer checks the recommendation and
      // exact target again, and Git checks the live checkout before removal.
      const result=await this.cleanup.start({...actor,proof:w.selection},randomUUID(),item,plan,authenticate);
      if (result.state==="succeeded") this.notice(w.projectId,"cleanup");
      else if (result.state==="failed") this.notice(w.projectId,"cleanupFailed",result.errorCode);
    } catch (error) {
      if (!this.stopped && error.code!=="CLEANUP_SCOPE_CHANGED")
        this.notice(w.projectId,"cleanupFailed",error.code ?? "INSPECTION_FAILED");
    } finally {
      if (this.windows.get(id)===w) this.windows.delete(id);
    }
  }
}
