import { completedCleanupStamp, isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { sameGitBinding } from "../runtime/projectGitTarget.mjs";

const fail = (code,status = 400) => { throw Object.assign(new Error(code), {code,status,statusCode:status}); };
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 512;
const validRequest = id => typeof id === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(id);
const fields = (value, names) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => names.includes(key));

function requireCleanupUpdate() {
  throw Object.assign(new Error("请更新客户端后再清理已完成会话。"), {
    code:"UPDATE_REQUIRED",statusCode:409,target:"client",feature:"sessions.cleanup"
  });
}

export function safePlanReason(plan, item) {
  if (plan.blockers.length || plan.risks.length) return plan.blockers[0]?.code ?? plan.risks[0]?.code ?? "INSPECTION_FAILED";
  if (plan.childWorkerSessionIds?.length) return "RELATED_SESSIONS";
  if (item?.intent === "single") {
    const expected = new Set([item.sessionId,...item.shadows.map(s=>s.sessionId)]);
    if (plan.sessionIds.length !== expected.size || plan.sessionIds.some(id=>!expected.has(id))
        || !!plan.sharedWorktree !== item.shared || (item.shared && plan.worktree)) return "CLEANUP_SCOPE_CHANGED";
    if (plan.artifacts.some(a=>a.writing)) return "RESOURCE_BUSY";
  } else {
    if (plan.sharedWorktree || plan.associatedSessionCount !== 1) return "RELATED_SESSIONS";
    if (plan.artifacts.length) return "ARTIFACT_ATTACHED";
  }
  if (plan.recoveryAvailable || plan.status !== "safe") return "RESOURCE_BUSY";
  const tree = plan.inspection?.worktree;
  const completed = item?.intent === "completed";
  if (!tree) return !completed && ["none","retired","removed"].includes(plan.inspection?.status) ? null : "WORKTREE_UNAVAILABLE";
  if (!completed && plan.parentWorkerSessionId && tree.deliveryComparison?.delivered !== true) return "NOT_DELIVERED_TO_PARENT";
  if (plan.inspection.status !== "available" || tree.isMain || tree.isDetached || tree.isLocked || tree.isPrunable
      || !tree.headOid || !tree.branchName || !tree.worktreeId || !tree.path) return "WORKSPACE_CHANGED";
  if (completed) {
    if (!item.projectGitBinding || !sameGitBinding(item.projectGitBinding,tree.projectGitBinding)
        || tree.worktreeId !== item.workspace || plan.parentWorkerSessionId
        || plan.inspection.repositoryId !== item.repositoryId) return "WORKSPACE_CHANGED";
    // Git computes pendingIntegration from uncommitted changes and commits
    // missing from this project's maintenance branch. Being behind is fine.
    return tree.pendingIntegration === false ? null : "WORKSPACE_CHANGED";
  }
  if (tree.dirty || !(tree.deliveryComparison?.delivered ?? tree.mergedIntoMain)) return "WORKSPACE_CHANGED";
  return null;
}

function receipt(requestId, rows) {
  if (!rows.length) fail("CLEANUP_NOT_FOUND",404);
  const items = rows.map(({logicalSessionId,workerSessionId,reason,operationState,operationId,errorCode,stage,retainedForProcess}) => {
    const state = reason || stage === "retained" ? "retained" : operationState === "succeeded" ? "deleted"
      : operationState === "failed" || errorCode || (operationId && !operationState) ? "attention" : "pending";
    return {logicalSessionId,workerSessionId,state,reason:reason || errorCode || (retainedForProcess ? "WORKTREE_RETAINED_FOR_PROCESS" : null)};
  });
  return { schemaVersion:1, requestId, items, finished: items.every(item => item.state !== "pending") };
}

// A batch is an immutable set of selected logical Sessions. One queue is shared
// across callers. The writer arbitrates overlapping submissions and restarts.
export class SessionCleanup {
  constructor(deletion) {
    this.deletion = deletion;
    this.store = deletion.store;
    this.pending = new Map();
    this.running = 0;
    this.repositories = new Map();
    this.authorizations = new Map();
  }

  retentionReason(item,selection) {
    if (item.reason || item.intent !== "completed") return item.reason;
    return this.automation ? this.automation.retentionReason(item,selection) : "CAPABILITY_UNAVAILABLE";
  }

  planReason(plan,item) {
    const reason = safePlanReason(plan,item);
    if (reason && item.intent === "completed") this.automation?.invalidate(item);
    return reason;
  }

  async handle(action, input, actor, authenticate = () => {}) {
    if (!isTaskDeletionUser(actor)) fail("TASK_DELETE_FORBIDDEN",403);
    authenticate();
    if (action === "protection") requireCleanupUpdate();
    if (action === "notices") {
      if (!this.automation) fail("CAPABILITY_UNAVAILABLE",503);
      if (!fields(input,["projectId"]) || !validId(input.projectId)) fail("CLEANUP_INVALID_SCOPE");
      return {schemaVersion:1,items:[],notices:this.automation.projectNotices(input.projectId)};
    }
    if (action === "status") {
      if (!validRequest(input)) fail("INVALID_REQUEST_ID");
      return receipt(input, await this.store.readSessionCleanupBatch(actor.id,input));
    }
    const preview = action === "preview";
    if ((!preview && action !== "submit") || !fields(input,preview ? ["intent","projectId","targets","verify","cursor","includeManual","check"] : ["intent","projectId","targets","requestId"])
      || !validId(input.projectId) || !["single","batch","completed"].includes(input.intent)) fail("CLEANUP_INVALID_SCOPE");
    const {projectId,targets,requestId,verify,cursor,intent,includeManual,check} = input;
    const progress=check==="progress";
    if (check!==undefined && (!includeManual || verify!==undefined || (check!=="start" && !progress)
        || (targets!==undefined)!==progress)) fail("CLEANUP_INVALID_SCOPE");
    // Clients without explicit selection support preselect every eligible row.
    // Never offer them an unreviewed or non-recommended session.
    if (includeManual !== undefined && (includeManual !== true || intent!=="completed" || (!!targets !== (verify===true || progress))))
      fail("CLEANUP_INVALID_SCOPE");
    // Older clients used a verified batch preview to select completed rows.
    // Ordinary explicit selection uses the unverified list and verifies on submit.
    if (preview && intent==="batch" && verify===true) requireCleanupUpdate();
    if (intent === "single" && (targets?.length !== 1 || (preview && verify === undefined))) fail("CLEANUP_INVALID_SCOPE");
    if ((verify !== undefined && typeof verify !== "boolean") || (cursor !== undefined && (!validId(cursor) || targets)))
      fail("CLEANUP_INVALID_SCOPE");
    if (!(preview && targets === undefined)) {
      if (!Array.isArray(targets) || !targets.length || targets.length > 500
        || targets.some(t => !fields(t, progress ? ["workerSessionId","logicalSessionId","checking"] :
            preview ? ["workerSessionId","logicalSessionId"] : ["workerSessionId","logicalSessionId","stamp"])
          || (progress && !["inspecting","reviewing"].includes(t.checking))
          || t.workerSessionId !== t.logicalSessionId || !validId(t.logicalSessionId) || !/^(logical|session):\S+$/.test(t.logicalSessionId)
          || (!preview && (typeof t.stamp !== "string" || !/^[a-f0-9]{64}$/.test(t.stamp))))
        || new Set(targets.map(t=>t.workerSessionId)).size !== targets.length
        || new Set(targets.map(t=>t.logicalSessionId)).size !== targets.length) fail("CLEANUP_INVALID_SCOPE");
    }
    if (preview) {
      // Unchanged work needs no database, history or Git reads. Polling can
      // only observe the original selection, never schedule another check.
      const changed=progress ? targets.filter(t=>!this.automation?.checking(projectId,t.workerSessionId,t.checking)) : targets;
      if (progress && !changed.length) return {schemaVersion:1,items:[],next:null};
      const rows = await this.store.readSessionCleanupCandidates(projectId,changed ?? null,cursor ?? "",intent,
        progress ? "progress" : includeManual ? "manual" : "recommended");
      const next = !targets && rows.length > 100 ? rows[99].workerSessionId : null;
      if (next) rows.length = 100;
      const byId = new Map(rows.map(row => [row.workerSessionId,row]));
      const items = [];
      const selectedRows = changed ?? rows;
      let position = 0;
      const inspectNext = async () => {
        while (position < selectedRows.length) {
          const index = position++;
          const target = selectedRows[index];
          const {workerSessionId,logicalSessionId} = target;
          const row = byId.get(workerSessionId);
          if (!row || row.logicalSessionId !== logicalSessionId) {
            items[index] = {workerSessionId,logicalSessionId,state:"retained",reason:"CLEANUP_SCOPE_CHANGED"};
            continue;
          }
          let reason = row.reason;
          let stamp = intent==="completed" ? null : row.stamp;
          if (intent==="completed" && !reason) {
            const window=this.automation?.preparedWindow(row);
            stamp=window?.selection;
            reason=window ? this.automation.retentionReason(row,stamp,window) : "CLEANUP_PENDING_INSPECTION";
          } else if (verify && !reason) {
            authenticate();
            try {
              const plan = await this.deletion.inspect(workerSessionId,selected(actor,row,projectId),null,true,{item:row});
              reason = this.planReason(plan,row);
              if (!reason && !await this.deletion.canEraseSelection(row)) reason = "PROVIDER_UNAVAILABLE";
            } catch (error) {
              reason = error.code === "STORE_READ_TIMEOUT" ? error.code : "INSPECTION_FAILED";
            }
          }
          items[index] = {workerSessionId,logicalSessionId,sessionId:row.sessionId,title:row.title,pinned:!!row.pinned,
            ...(intent==="single" && { archived:row.archived===true }),
            ...(includeManual && {recommendCleanup:row.recommendCleanup===true}),
            ...(row.reviewReason && {reviewReason:row.reviewReason}),
            reason,stamp:reason ? null : stamp,state:reason ? "retained" : "eligible"};
        }
      };
      await Promise.all([inspectNext(),inspectNext()]);
      authenticate();
      if (check==="start") this.automation?.checkMissing(projectId,items,byId);
      if (check) for (const item of items) {
        const id=item.workerSessionId;
        if (item.reason==="CLEANUP_PENDING_INSPECTION") {
          if (this.automation?.checking(projectId,id,"inspecting")) item.checking="inspecting";
          else item.reason="INSPECTION_FAILED";
        } else if (!item.reason && byId.get(id)?.needsReview) {
          item.checking=this.automation?.checking(projectId,id,"reviewing") ? "reviewing" : "unavailable";
        }
      }
      return {schemaVersion:1,items,next};
    }
    if (!validRequest(requestId)) fail("INVALID_REQUEST_ID");
    const rows = await this.store.enqueueSessionCleanup(actor,requestId,projectId,targets,intent);
    this.enqueue(actor,requestId,rows,authenticate);
    return receipt(requestId,rows);
  }

  async resume() {
    for (const {actorId,requestId} of await this.store.listPendingSessionCleanups()) {
      const actor = {type:"user",id:actorId};
      const authenticate = () => {
        if (actorId !== "user:local-macos") fail("DEVICE_AUTH_CHANGED",403);
      };
      this.enqueue(actor,requestId,await this.store.readSessionCleanupBatch(actorId,requestId),authenticate);
    }
  }

  enqueue(actor, requestId, rows, authenticate) {
    for (const row of rows) {
      if (row.operationId || row.reason) continue;
      const key = JSON.stringify([actor.id, requestId, row.workerSessionId]);
      if (!this.pending.has(key)) this.pending.set(key,{actor,requestId,row,authenticate,started:false});
    }
    this.pump();
  }

  pump() {
    for (const [key, job] of this.pending) {
      if (this.running >= 2) break;
      if (job.started) continue;
      this.running++;
      job.started = true;
      this.run(job).catch(error => console.warn("[session-cleanup]", error.code ?? "CLEANUP_WRITE_FAILED"))
        .finally(() => { this.running--; this.pending.delete(key); this.pump(); });
    }
  }

  // Serialize the brief claim and Git phase per repository. Do not make
  // unrelated operations wait for history cleanup, Provider I/O or backoff.
  async start(actor, requestId, item, plan, authenticate) {
    const repository = plan.inspection?.repositoryId;
    if (!repository) return this.deletion.startCleanSession(actor,requestId,item,plan,authenticate);
    const previous = this.repositories.get(repository);
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    this.repositories.set(repository,barrier);
    const unlock = () => {
      if (this.repositories.get(repository) === barrier) this.repositories.delete(repository);
      release();
    };
    try {
      await previous;
      return await this.deletion.startCleanSession(actor,requestId,item,plan,authenticate,unlock);
    } finally { unlock(); }
  }

  async run({actor,requestId,row,authenticate}) {
    try {
      await this.store.waitForSessionCleanupWindow?.();
      authenticate();
      const [item] = await this.store.readSessionCleanupCandidates(row.projectId,[row],"",row.intent,"manual");
      if (!item || item.logicalSessionId !== row.logicalSessionId || item.intent !== row.intent
          || item.intent!=="completed" && item.stamp !== row.stamp)
        fail(item?.reason ?? "CLEANUP_SCOPE_CHANGED",409);
      const authorize = () => {
        authenticate();
        const reason = this.retentionReason(item,row.stamp);
        if (reason) fail(reason,409);
      };
      const hold = this.retentionReason(item,row.stamp);
      if (hold) fail(hold,409);
      const plan = await this.deletion.inspect(item.workerSessionId,selected(actor,item,row.projectId),null,true,{item});
      const reason = this.planReason(plan,item);
      if (reason) fail(reason,409);
      if (item.intent==="completed" && completedCleanupStamp(item,plan.inspection.worktree)!==row.stamp) {
        this.automation.invalidate(item);
        fail("WORKSPACE_CHANGED",409);
      }
      await this.start(actor,requestId,item,plan,authorize);
    } catch (error) {
      // Once claimed, only the persisted deletion operation can report its
      // outcome. This conditional write cannot turn a lost ACK into a retry.
      await this.store.retainSessionCleanupItem(actor.id,requestId,row.workerSessionId,error.code ?? "INSPECTION_FAILED");
    }
  }
}

function selected(actor,row,projectId) {
  return {...actor,selectedSessionId:row.sessionId,selectedLogicalSessionId:row.logicalSessionId,selectedProjectId:projectId};
}
