import { snapshotBaseForWorktree } from "../runtime/workspaceSnapshotIntegration.mjs";
import { ChildTaskDeliveryRepository } from "../store/repositories/childTaskDeliveryRepository.mjs";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { assertChildAutomationAllowed, manualChildHold, MANUAL_CHILD_STOP } from "./manualChildStop.mjs";
import { unresolvedMergeTarget } from "./worktreeExecutionBarrier.mjs";
import { hasSurvivingConsumer } from "./artifactRetention.mjs";
import { childArtifactDisposition, childResultArtifactPins, fixedDeliveryVersions } from "./childArtifactSelection.mjs";

const COMMIT_WAIT = "REPOSITORY_COMMIT_IN_PROGRESS";
const deliveryWaits = new Set([COMMIT_WAIT, "REPOSITORY_BUSY", "TASK_HIERARCHY_BUSY", MANUAL_CHILD_STOP]);

function matchesDeliveryJob(job, git) {
  if (!job || !git || job.repositoryId !== git.repositoryId || job.plan?.targetWorktreeId !== git.parentWorktreeId
    || job.plan.sourceWorktreeIds?.length !== 1 || job.plan.sourceWorktreeIds[0] !== git.worktreeId) return false;
  const source = job.plan.items?.find(item => item.worktreeId === git.worktreeId);
  return Boolean(git.headOid) && (source?.commitHead ?? source?.sourceHeadBefore) === git.headOid;
}

function waitingForDeliveryResource(job, git) {
  if (job?.status !== "paused" || !matchesDeliveryJob(job, git)) return false;
  return job.phase === "awaiting_repository_commit"
    || (job.phase === "awaiting_session_idle" && job.waitingForSession?.code === "TASK_HIERARCHY_BUSY");
}

export class ChildTaskDeliveryService {
  constructor({ store, gitWorkspaces, jobs, artifactService, deletionService, prepareProtection, onEvent = () => {}, schedule = setTimeout, cancelTimer = clearTimeout }) {
    Object.assign(this,{store,gitWorkspaces,jobs,artifactService,deletionService,onEvent,schedule,cancelTimer});
    this.repository = new ChildTaskDeliveryRepository(store);
    this.hierarchy = new TaskWorktreeHierarchyService({store});
    this.inFlight = new Map(); this.pending = new Set(); this.preparing = new Map(); this.cleanupRetries = new Map();
    this.prepareProtection=prepareProtection;
    this.deletionService.stageChildArtifacts = operation => this.artifactService.childCleanup.stage(operation);
    this.deletionService.prepareChildDelivery = id => this.prepareCleanup(id);
  }
  async prepareVersion(taskId,{revalidate=()=>{},operationId=null,policyVersion=2}={}) {
    revalidate();
    const binding=this.store.getTaskDeliveryBinding(taskId);
    if(binding) {
      const tree=this.store.getGitWorktree(binding.worktree_id),path=tree?.canonicalPath || tree?.path;
      if(path && (await this.gitWorkspaces.gitOutput(path,["status","--porcelain=v1"])).trim()) {
        this.assertChildIdle(taskId);
        if(!this.prepareProtection) throw failure("CHILD_DELIVERY_NEEDS_COMMIT","请先在 Worktree 卡片提交修改，再验收交付。");
        const task=this.store.getTask(taskId);
        if(!task?.parent_task_id) throw failure("CHILD_DELIVERY_SCOPE_INVALID","只有子任务可以准备交付版本。");
        await this.gitWorkspaces.prepareChildDeliveryCommit({taskId,parentTaskId:task.parent_task_id,
          repositoryId:binding.repository_id,worktreeId:binding.worktree_id,bindingRevision:binding.binding_revision,
          path,prepareProtection:this.prepareProtection,operationId,
          verifyPromotion:fixed=>this.artifactService.verifyRepositoryPromotion(fixed),
          revalidate:()=>{revalidate();this.hierarchy.assertIdle([binding.worktree_id],true);}});
      }
    }
    return this.captureVersion(taskId, policyVersion);
  }
  async captureVersion(taskId, policyVersion = 2) {
    const task = this.store.getTask(taskId), parent = task?.parent_task_id && this.store.getTask(task.parent_task_id);
    if (!task || !parent || parent.work_id !== task.work_id || parent.deletion_status || parent.archived
      || task.deletion_status || task.archived) throw failure("CHILD_DELIVERY_SCOPE_INVALID","子任务或父任务已不可用。");
    const sessions = this.store.listSessionsByTask(taskId);
    const sessionIds = sessions.flatMap(session => [session.id,this.store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId]).filter(Boolean);
    const binding = this.store.getTaskDeliveryBinding(taskId);
    const workspace = this.store.getTaskWorkspaceContext(task);
    let git = null;
    if (binding) {
      const parentBinding = this.store.getTaskDeliveryBinding(parent.id), tree = this.store.getGitWorktree(binding.worktree_id);
      if (!parentBinding || parentBinding.repository_id !== binding.repository_id || !tree || tree.isMain) throw failure("TASK_DELIVERY_BINDING_CHANGED","无法确认父子工作区绑定。");
      const path = tree.canonicalPath || tree.path;
      if ((await this.gitWorkspaces.gitOutput(path,["status","--porcelain=v1"])).trim()) throw failure("CHILD_DELIVERY_NEEDS_COMMIT","子任务仍有未提交内容，请先完成交付版本准备。");
      if (await this.gitWorkspaces.integrationOperationState(path)) throw failure("GIT_OPERATION_IN_PROGRESS","子工作区仍有未完成 Git 操作。");
      git = { repositoryId: binding.repository_id, worktreeId: binding.worktree_id, bindingRevision: binding.binding_revision,
        parentWorktreeId: parentBinding.worktree_id, parentBindingRevision: parentBinding.binding_revision,
        path, branchName: (await this.gitWorkspaces.gitOutput(path,["symbolic-ref","--short","HEAD"])).trim(),
        headOid: (await this.gitWorkspaces.gitOutput(path,["rev-parse","--verify","HEAD"])).trim() };
    } else if (workspace?.repository) throw failure("TASK_DELIVERY_BINDING_CHANGED","仓库任务缺少可证明的交付绑定。");
    const selection = policyVersion === 1 ? null : this.selectArtifacts(task, sessionIds);
    if (selection) this.checkRequiredOutputs(task.id, selection);
    const owned = selection ? selection.filter(item => ["deliver","legacy"].includes(item.disposition))
      : this.ownedArtifacts(taskId,sessionIds).filter(artifact => artifact.status === "active");
    const artifacts = [];
    for (let offset = 0; offset < owned.length; offset += 400) {
      const batch = owned.slice(offset, offset + 400);
      const versions = new Map(batch.filter(item => !item.deliveryVersions).map(item => [item.artifactId, []]));
      for (const row of versions.size ? this.store.listArtifactVersionsByArtifactIds([...versions.keys()]) : []) {
        versions.get(row.artifactId).push({ version: row.version, contentHash: row.contentHash });
      }
      for (const item of batch) artifacts.push({ artifactId: item.artifactId, title: item.title,
        resourceVersion: item.resourceVersion, currentVersion: item.currentVersion, status: item.status,
        boundTaskId: item.boundTaskId, boundSessionId: item.boundSessionId, versions: item.deliveryVersions ?? versions.get(item.artifactId),
        ...(selection ? { disposition: item.disposition, ...(item.deliveryVersions ? { deliveryVersions: item.deliveryVersions } : {}),
          ...(item.referenceOnly ? { referenceOnly: true } : {}) } : {}) });
    }
    return { version:policyVersion,taskId,parentTaskId:parent.id,workId:task.work_id,title:task.title,taskRevision:task.revision,
      git,artifacts,sessionIds };
  }
  ownedArtifacts(taskId,sessionIds, outputIds = null) {
    return this.store.selectAll(`SELECT a.artifact_id AS artifactId,a.title,a.status,a.resource_version AS resourceVersion,
      a.current_version AS currentVersion,a.approved_version AS approvedVersion,a.bound_task_id AS boundTaskId,
      a.bound_session_id AS boundSessionId,l.source_class AS sourceClass FROM artifacts a
      LEFT JOIN child_artifact_lifecycle l ON l.artifact_id=a.artifact_id
      WHERE (a.bound_task_id=? OR a.bound_session_id IN (SELECT value FROM json_each(?)))
        ${outputIds ? "AND (l.artifact_id IS NULL OR a.artifact_id IN (SELECT value FROM json_each(?)))" : ""}
      ORDER BY a.artifact_id`, [taskId, JSON.stringify(sessionIds), ...(outputIds ? [JSON.stringify(outputIds)] : [])]);
  }

  selectArtifacts(task, sessionIds, { preview = false } = {}) {
    const outputs = childResultArtifactPins(this.store, task);
    const candidates = this.ownedArtifacts(task.id, sessionIds, preview ? null : [...outputs.keys()]).filter(item => item.status === "active");
    const owned = new Set(candidates.map(item => item.artifactId));
    for (const id of outputs.keys()) {
      if (owned.has(id)) continue;
      const existing = this.store.getArtifact(id);
      if (!existing || existing.workId !== task.work_id || existing.status !== "active") {
        throw failure("CHILD_ARTIFACT_VERSION_UNAVAILABLE", `成果链接 ${id} 无法在本 Work 读取，请在最终回复中补齐有效的固定链接。`);
      }
      candidates.push({ ...existing, referenceOnly: true });
    }
    return candidates.map(item => {
      const deliveryVersions = fixedDeliveryVersions(this.store, item, outputs.get(item.artifactId)?.values() ?? []);
      const original = item.sourceClass === "original";
      const disposition = childArtifactDisposition({ outputs: deliveryVersions, userKept: original,
        externallyReferenced: preview && hasSurvivingConsumer(this.store, item.artifactId, task.id),
        managedWorkingFile: item.sourceClass === "worker" });
      return { ...item, disposition, referenceOnly: item.referenceOnly || original,
        ...(deliveryVersions.length ? { deliveryVersions } : {}) };
    }).sort((left, right) => left.artifactId < right.artifactId ? -1 : left.artifactId > right.artifactId ? 1 : 0);
  }

  checkRequiredOutputs(taskId, selected) {
    const requirement = this.store.selectOne(`SELECT json_extract(request_json,'$.requiredFileTypes') AS types
      FROM task_coordination_dispatches WHERE target_task_id=? AND status NOT IN ('failed','cancelled')
        AND json_type(request_json,'$.requiredFileTypes')='array' ORDER BY created_at DESC,rowid DESC LIMIT 1`, [taskId]);
    if (!requirement) return;
    const types = JSON.parse(requirement.types);
    const files = selected.filter(item => item.deliveryVersions?.length).map(item =>
      new Set(item.deliveryVersions.map(pin => this.store.getArtifactVersion(item.artifactId, pin.version).mimeType.toLowerCase().split(";")[0])));
    for (const type of [...types.filter(value => value !== "*/*"), ...types.filter(value => value === "*/*")]) {
      const index = files.findIndex(formats => type === "*/*" || formats.has(type));
      if (index < 0) throw failure("CHILD_ARTIFACT_DELIVERABLE_MISSING", `仍缺少要求交付的文件（${type}）。请在最终成果中提供对应的固定版本链接后继续交付；子任务及文件已保留。`);
      files.splice(index, 1);
    }
  }

  previewArtifacts(task) {
    const sessionIds = this.store.listSessionsByTask(task.id).flatMap(session =>
      [session.id, this.store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId].filter(Boolean));
    const counts = { deliver: 0, retain: 0, purge: 0, legacy: 0 };
    const deliverables = [];
    for (const item of this.selectArtifacts(task, sessionIds, { preview: true })) {
      counts[item.disposition]++;
      for (const version of item.deliveryVersions ?? []) deliverables.push({ artifactId: item.artifactId, title: item.title, ...version });
    }
    return { counts, deliverables };
  }
  recordApproval(approval,snapshot,actor) { return this.repository.createFromApproval(approval,snapshot,actor); }
  requestShadowDelivery(taskId) {
    if (manualChildHold(this.store, taskId)) return Promise.resolve(null);
    if (this.preparing.has(taskId)) return this.preparing.get(taskId);
    const flight = this.prepareShadowDelivery(taskId).catch(error => {
      if (this.store.db) {
        const reason = ["GIT_ARTIFACT_POLICY_REJECTED","CHILD_ARTIFACT_DELIVERABLE_MISSING","CHILD_ARTIFACT_VERSION_UNAVAILABLE"].includes(error.code)
          ? `${error.code} · ${error.message}` : error.waitingForDirectCommit ? COMMIT_WAIT : error.code ?? error.message;
        this.store.db.run("UPDATE coordination_shadow_reclamation SET last_error=?,updated_at=? WHERE task_id=? AND phase='delivery'",
          [String(reason).slice(0,1000),new Date().toISOString(),taskId]);
        this.store.scheduleSave();
        this.onEvent("TaskChanged",{action:"child-delivery-preparation",entity:this.store.getTask(taskId)});
      }
      throw error;
    }).finally(() => this.preparing.delete(taskId));
    this.preparing.set(taskId,flight);
    return flight;
  }
  async prepareShadowDelivery(taskId) {
    assertChildAutomationAllowed(this.store, taskId);
    const review = this.store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE task_id=?", [taskId]);
    if (!review || review.phase !== "delivery") throw failure("SHADOW_REVIEW_REQUIRED", "缺少影子会话的技术验收记录。");
    const existing = this.store.selectOne("SELECT operation_id FROM child_task_delivery_operations WHERE approval_operation_id=?", [review.report_id + ":" + taskId]);
    if (existing) {
      const operation = this.repository.getOperation(existing.operation_id);
      if (operation.state === "blocked" && operation.errorCode === "SHADOW_REVIEW_CHANGED" && this.reviewMatchesLatestDispatch(review)) {
        this.retry(operation.operationId);
      } else {
        this.wake(operation.operationId);
      }
      return this.repository.getOperation(operation.operationId);
    }
    this.assertChildIdle(taskId);
    const revalidate = () => assertChildAutomationAllowed(this.store, taskId);
    const snapshot = await this.prepareVersion(taskId, { revalidate });
    revalidate();
    this.store.db.run("UPDATE coordination_shadow_reclamation SET last_error=NULL WHERE task_id=?",[taskId]);
    const operation = this.repository.createFromApproval({ operationId: review.report_id + ":" + taskId }, snapshot,
      { type: "shadow_session", id: review.shadow_session_id });
    this.wake(operation.operationId);
    return operation;
  }
  assertChildIdle(taskId, includeQueued = true) {
    for(const session of this.store.listSessionsByTask(taskId)) {
      if(sessionHasActiveRun(session) || this.store.getSessionRuntimeBlocker?.(session.id,{includeQueued})) {
        throw failure("TASK_HIERARCHY_BUSY","子会话尚未结束；结束后会自动继续交付。");
      }
    }
  }
  assertDeliveryIdle(operation) {
    const job = operation.phase === "code" && operation.progress.gitJobId
      ? this.jobs.get(operation.progress.gitJobId) : null;
    // A queued message can be waiting on this very Git job. It still blocks
    // Artifact transfer and cleanup once the original merge has finished.
    this.assertChildIdle(operation.taskId, !waitingForDeliveryResource(job, operation.snapshot.git));
  }
  wake(operationId) {
    if(this.inFlight.has(operationId)) { this.pending.add(operationId); return this.inFlight.get(operationId); }
    const promise=Promise.resolve().then(()=>this.drive(operationId)).finally(()=>{
      this.inFlight.delete(operationId);
      if(this.pending.delete(operationId)) setImmediate(()=>this.wake(operationId));
    });
    this.inFlight.set(operationId,promise); return promise;
  }
  advance(operation,patch) {
    const current = this.repository.getOperation(operation.operationId);
    if (current?.state === "superseded") return current;
    const next=this.repository.advanceOperation(operation,patch);
    this.onEvent("TaskChanged",{action:"child-delivery-state",entity:this.store.getTask(operation.taskId)
      ?? {id:operation.taskId,parentTaskId:operation.parentTaskId,workId:operation.workId},delivery:this.present(next)});
    return next;
  }
  async assertVersion(operation) {
    this.assertAuthority(operation.operationId);
    return this.refreshDeliveryInputs(operation);
  }
  async refreshDeliveryInputs(operation) {
    const task=this.store.getTask(operation.taskId),parent=this.store.getTask(operation.parentTaskId);
    if(!task || !parent || task.parent_task_id!==parent.id || task.work_id!==operation.workId
      || parent.work_id!==operation.workId || parent.archived || parent.deletion_status)
      throw failure("CHILD_DELIVERY_SCOPE_INVALID","父子任务已不存在或不在当前交付范围。");
    if(task.deletion_status && operation.progress.previousDeletionOperationId || task.deletion_status==="deleting" || task.deletion_worktree_removed_at || operation.progress.deletionOperationId
      || operation.progress.previousDeletionOperationId && this.deletionService.getOperation(operation.progress.previousDeletionOperationId)?.result?.cleanup?.worktreeRemoved) return operation;
    this.assertDeliveryIdle(operation);
    const revalidate = () => this.assertAuthority(operation.operationId);
    const current=await this.prepareVersion(task.id,{operationId:operation.operationId,revalidate,policyVersion:operation.snapshot.version ?? 1});
    revalidate();
    const progress={...operation.progress};
    const moved=new Map((progress.artifacts ?? []).map(item=>[item.artifactId,item]));
    // A transfer receipt already owns all versions at the destination. Keep its
    // original input for idempotent replay; never claim a resource moved elsewhere.
    for(const pin of operation.snapshot.artifacts) {
      const artifact=this.store.getArtifact(pin.artifactId);
      const saved=this.store.selectOne("SELECT receipt_json FROM artifact_ownership_operations WHERE session_id=? AND idempotency_key=?",
        [operation.actor.type === "shadow_session" ? operation.actor.id : `local-actor:${operation.actor.id}`,`child-delivery:${operation.operationId}:${pin.artifactId}`]);
      if(artifact?.boundTaskId===parent.id && (moved.has(pin.artifactId) || saved)) {
        if(!moved.has(pin.artifactId)) {
          const receipt=JSON.parse(saved.receipt_json);moved.set(pin.artifactId,{artifactId:pin.artifactId,resourceVersion:receipt.resourceVersion});
        }
        const index = current.artifacts.findIndex(item => item.artifactId === pin.artifactId);
        if (index >= 0) current.artifacts[index] = pin;
        else current.artifacts.push(pin);
      }
    }
    if (current.version >= 2) current.artifacts.sort((a,b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
    progress.artifacts=[...moved.values()].filter(item=>current.artifacts.some(pin=>pin.artifactId===item.artifactId));
    const gitChanged=JSON.stringify(current.git)!==JSON.stringify(operation.snapshot.git);
    const artifactsChanged=JSON.stringify(current.artifacts)!==JSON.stringify(operation.snapshot.artifacts);
    if(gitChanged) progress.codeDelivered=false;
    if(artifactsChanged) progress.artifactsDelivered=false;
    if(JSON.stringify(current)===JSON.stringify(operation.snapshot) && JSON.stringify(progress)===JSON.stringify(operation.progress)) return operation;
    // snapshot_json is the existing mutable delivery input; approval_operation_id
    // still points to the immutable original human completion evidence.
    return this.advance(operation,{snapshot:current,progress,
      phase:gitChanged ? "code" : artifactsChanged ? "artifacts" : operation.phase});
  }
  async ensureCodeDelivered(operation) {
    if(!operation.snapshot.git) return true;
    const git=operation.snapshot.git;
    const parent=this.store.getGitWorktree(git.parentWorktreeId), path=parent?.canonicalPath || parent?.path;
    if(!path) throw failure("TASK_DELIVERY_BINDING_CHANGED","父工作区不可用。");
    const snapshotBase=snapshotBaseForWorktree(this.store,git.worktreeId);
    if(snapshotBase && (await this.gitWorkspaces.gitOutput(path,["rev-parse",`${git.headOid}^{tree}`])).trim()===snapshotBase.baseTreeOid) return true;
    const verifyReceipt=async job=>{
      const receipt=job?.plan?.items?.find(item=>item.worktreeId===git.worktreeId)?.snapshotReceipt;
      if(!receipt || receipt.childHead!==git.headOid || receipt.baseCommitOid!==snapshotBase.baseCommitOid) return false;
      if(!await this.gitWorkspaces.gitSucceeds(path,["merge-base","--is-ancestor",receipt.parentAfter,"HEAD"])) return false;
      const tree=(await this.gitWorkspaces.gitOutput(path,["rev-parse",`${receipt.parentAfter}^{tree}`])).trim();
      return receipt.resultTree ? tree===receipt.resultTree : receipt.resolvedHead
        && tree===(await this.gitWorkspaces.gitOutput(path,["rev-parse",`${receipt.resolvedHead}^{tree}`])).trim();
    };
    if(!snapshotBase && await this.gitWorkspaces.gitSucceeds(path,["merge-base","--is-ancestor",git.headOid,"HEAD"])) return true;

    let job=operation.progress.gitJobId && this.jobs.get(operation.progress.gitJobId);
    if(job && ["queued","running","cancellation_requested","replanning"].includes(job.status)) return false;
    if(job?.status==="completed") {
      const source=job.plan?.items?.find(item=>item.worktreeId===git.worktreeId);
      if((source?.commitHead ?? source?.sourceHeadBefore)!==git.headOid) job=null;
    }
    if (!job || waitingForDeliveryResource(job, git)) {
      const owner = this.store.listWorktreeIntegrationJobsForWorktree(git.repositoryId, git.parentWorktreeId)
        .find(other => other.id !== job?.id && unresolvedMergeTarget(other) === git.parentWorktreeId);
      if (owner) throw failure("REPOSITORY_BUSY", `父工作树正在处理合并冲突（作业 ${owner.id}）。该作业释放工作树后自动继续交付。`);
    }
    if(!job) {
      this.assertAuthority(operation.operationId);
      this.hierarchy.assertIdle([git.worktreeId,git.parentWorktreeId],true);
      job=await this.jobs.createAcceptedChildDelivery(operation);
      operation=this.advance(operation,{progress:{...operation.progress,gitJobId:job.id}});
      job=this.jobs.get(job.id);
    }
    if (waitingForDeliveryResource(job, git)) {
      if (this.gitWorkspaces.directCommitRepositories?.has(git.repositoryId)) {
        throw Object.assign(failure("REPOSITORY_BUSY", "仓库正在提交，提交结束后会继续原有合并作业。"), {waitingForDirectCommit:true});
      }
      this.hierarchy.assertIdle([git.worktreeId, git.parentWorktreeId], false);
      this.assertAuthority(operation.operationId);
      this.jobs.retry(job.id);
      return false;
    }
    if (["failed","canceled","paused"].includes(job.status)) {
      const detail = job.failureDiagnostic?.message || job.error || job.phase || job.status;
      throw failure("CHILD_DELIVERY_GIT_PAUSED", `Git 作业 ${job.id} 暂停交付：${detail}`);
    }
    if(job.status==="completed") {
      if(snapshotBase ? !await verifyReceipt(job) : !await this.gitWorkspaces.gitSucceeds(path,["merge-base","--is-ancestor",git.headOid,"HEAD"])) throw failure("CHILD_DELIVERY_GIT_UNPROVEN","Git 作业未证明子版本已进入父分支。");
      return true;
    }
    return false;
  }
  async ensureArtifactsDelivered(operation) {
    for(const pin of operation.snapshot.artifacts) {
      // Ownership and the parent reference are separate durable writes. Replay
      // both, even when ownership was checkpointed before a process crash.
      const receipt=await this.artifactService.transferChildDeliveryArtifact(operation,pin,()=>this.assertAuthority(operation.operationId));
      operation=this.advance(operation,{progress:{...operation.progress,artifacts:[...(operation.progress.artifacts ?? []).filter(item=>item.artifactId!==pin.artifactId),receipt]}});
    }
    return operation;
  }
  reviewMatchesLatestDispatch(review) {
    const latest = this.store.selectOne("SELECT dispatch_id FROM task_coordination_dispatches WHERE target_task_id=? ORDER BY created_at DESC,dispatch_id DESC LIMIT 1", [review.task_id]);
    return (JSON.parse(review.recovery_json).latestDispatchId ?? null) === (latest?.dispatch_id ?? null);
  }
  assertAuthority(id) {
    const operation=this.repository.getOperation(id), approval=operation && this.store.getTaskCompletionOperation(operation.approvalOperationId);
    if (operation?.actor?.type === "shadow_session" && ["running", "waiting"].includes(operation.state)) {
      assertChildAutomationAllowed(this.store, operation.taskId);
      const amendment = this.store.selectOne(`SELECT pending.request_id FROM coordination_requests pending
        JOIN coordination_requests original ON original.request_id=pending.related_request_id
        JOIN json_each(COALESCE(original.dispatch_json,'[]')) dispatched
        WHERE pending.parent_task_id=? AND pending.status IN ('accepted','preparing','running','waiting')
          AND pending.relation IN ('supplement','depends_on','cancel')
          AND json_extract(dispatched.value,'$.taskId')=? LIMIT 1`, [operation.parentTaskId, operation.taskId]);
      if (amendment) throw failure("CHILD_REQUEST_PENDING", `该子任务仍有用户请求 ${amendment.request_id} 待处理，处理后再交付回收。`);
      const review = this.store.selectOne(`SELECT r.* FROM coordination_shadow_reclamation r
        JOIN coordination_shadow_reports report ON report.report_id=r.report_id
          AND report.shadow_session_id=r.shadow_session_id AND report.main_session_id=r.main_session_id
        JOIN logical_sessions owner ON owner.logical_session_id=report.main_session_id
        JOIN sessions main ON main.id=owner.legacy_session_id
        JOIN tasks parent ON parent.id=main.task_id AND parent.current_session_id=main.id
        WHERE r.task_id=? AND r.shadow_session_id=? AND parent.id=?
          AND main.deleted_at IS NULL AND main.archived=0 AND parent.archived=0 AND parent.deletion_status IS NULL`, [operation.taskId, operation.actor.id, operation.parentTaskId]);
      if (review && `${review.report_id}:${operation.taskId}` === operation.approvalOperationId
        && this.reviewMatchesLatestDispatch(review)) return operation;
      throw failure("SHADOW_REVIEW_CHANGED", "影子验收依据已变化，等待重新核对。");
    }
    if(!operation || !["running","waiting"].includes(operation.state) || approval?.result!=="succeeded"
      || approval.details?.childDelivery?.taskId!==operation.taskId) throw failure("CHILD_DELIVERY_APPROVAL_INVALID","自动收尾凭据已失效。");
    return operation;
  }
  authorizesCleanup(taskId,id) {
    try { const op=this.assertAuthority(id); return op.taskId===taskId && op.phase==="cleanup"; } catch { return false; }
  }
  async prepareCleanup(id, { insideDrive = false } = {}) {
    let operation = this.repository.getOperation(id);
    if (!operation || operation.state === "superseded") throw failure("CHILD_DELIVERY_APPROVAL_INVALID", "自动交付记录不存在或已被替代。");
    if (!insideDrive && this.inFlight.has(id)) return operation;
    if (!["running", "waiting"].includes(operation.state)) operation = this.repository.claimOperation(operation);
    operation=await this.assertVersion(operation);
    this.assertChildIdle(operation.taskId);
    if (!operation.progress.codeDelivered) {
      operation = this.advance(operation, { phase: "code" });
      if (!await this.ensureCodeDelivered(operation)) {
        operation = this.repository.getOperation(id);
        return this.advance(operation, { state: "waiting" });
      }
      operation = this.repository.getOperation(id);
      operation = this.advance(operation, { progress: { ...operation.progress, codeDelivered: true } });
    }
    if (!operation.progress.artifactsDelivered) {
      operation = this.advance(operation, { phase: "artifacts" });
      operation = await this.ensureArtifactsDelivered(operation);
      operation=await this.assertVersion(operation);
      if(operation.phase==="code" || operation.snapshot.artifacts.some(pin=>!operation.progress.artifacts?.some(receipt=>receipt.artifactId===pin.artifactId))) {
        this.pending.add(operation.operationId);return this.advance(operation,{state:"waiting"});
      }
      operation = this.advance(operation, { progress: { ...operation.progress, artifactsDelivered: true } });
    }
    return this.advance(operation, { phase: "cleanup" });
  }

  async ensureCleanup(operation) {
    if (operation.actor.type === "shadow_session") assertChildAutomationAllowed(this.store, operation.taskId);
    const existing=operation.progress.deletionOperationId && this.deletionService.getOperation(operation.progress.deletionOperationId);
    if(existing?.state==="succeeded") return operation;
    if(existing?.state==="failed") throw failure("CHILD_DELIVERY_CLEANUP_FAILED",existing.errorMessage || "资源清理失败。");
    const accepted=existing ? {operation:existing} : await this.deletionService.requestAfterChildDelivery(operation);
    if (accepted.pendingDelivery) return null;
    if(!existing) {
      operation=this.repository.getOperation(operation.operationId);
      operation=this.advance(operation,{progress:{...operation.progress,deletionOperationId:accepted.operation.operationId}});
    }
    await this.deletionService.resumeChildDeliveryDeletion(accepted.operation.operationId, operation.operationId);
    const result=this.deletionService.getOperation(accepted.operation.operationId);
    if(result.state!=="succeeded") throw failure("CHILD_DELIVERY_CLEANUP_FAILED",result.errorMessage || "资源清理尚未完成。");
    return operation;
  }
  async drive(id) {
    let operation=this.repository.getOperation(id);
    if(!operation || ["completed","blocked","superseded"].includes(operation.state)) return operation;
    if (operation.actor.type === "shadow_session" && manualChildHold(this.store, operation.taskId)) return operation;
    operation=this.repository.claimOperation(operation);
    try {
      if(operation.phase!=="cleanup" || !operation.progress.deletionOperationId) await this.assertVersion(operation);
      operation=this.repository.getOperation(id);
      this.assertAuthority(id);
      this.assertDeliveryIdle(operation);
      if(operation.phase==="code") {
        if(!await this.ensureCodeDelivered(operation)) {
          operation=this.repository.getOperation(id);
          return this.advance(operation,{state:"waiting"});
        }
        operation=this.repository.getOperation(id);
        operation=this.advance(operation,{phase:"artifacts",progress:{...operation.progress,codeDelivered:true}});
      }
      if(operation.phase==="artifacts") {
        this.assertChildIdle(operation.taskId);
        operation=await this.ensureArtifactsDelivered(operation);
        operation=await this.assertVersion(operation);
        if(operation.phase==="code" || operation.snapshot.artifacts.some(pin=>!operation.progress.artifacts?.some(receipt=>receipt.artifactId===pin.artifactId))) {
        this.pending.add(operation.operationId);return this.advance(operation,{state:"waiting"});
      }
        operation=this.advance(operation,{phase:"cleanup",progress:{...operation.progress,artifactsDelivered:true}});
      }
      if (operation.phase === "cleanup" && (!operation.progress.codeDelivered || !operation.progress.artifactsDelivered)) {
        operation = await this.prepareCleanup(id, { insideDrive: true });
        if (operation.phase !== "cleanup") return operation;
      }
      if(operation.phase==="cleanup") {
        operation=await this.ensureCleanup(operation);
        if (!operation) return this.repository.getOperation(id);
      }
      const completed = this.advance(operation,{state:"completed",phase:"completed",progress:{...operation.progress,completedAt:new Date().toISOString()}});
      // Purge has its own durable recovery record. A purge error cannot turn
      // delivered code/Artifacts back into a blocked execution or replay Git.
      if (operation.snapshot.version === 2) {
        try { await this.artifactService.childCleanup.drain(operation.taskId); }
        catch { this.artifactService.childCleanup.schedule(30_000); }
      }
      if (operation.actor.type === "shadow_session") {
        try { await this.reclaimChild?.(operation.taskId); }
        catch (error) { console.warn(`[shadow-purge] ${error.code ?? error.message}`); }
      }
      return completed;
    } catch(error) {
      operation=this.repository.getOperation(id);
      if (operation?.state === "superseded") return operation;
      const errorCode = error.waitingForDirectCommit ? COMMIT_WAIT : error.code ?? "CHILD_DELIVERY_FAILED";
      const failed = this.advance(operation,{state:deliveryWaits.has(errorCode) ? "waiting" : "blocked",
        errorCode,errorMessage:String(error.message).slice(0,1000)});
      if (failed.state === "blocked" && failed.actor.type === "shadow_session") {
        this.scheduleCleanupRetry(failed);
        this.onShadowBlocked?.(failed);
      }
      return failed;
    }
  }
  scheduleCleanupRetry(operation) {
    if (operation.actor.type !== "shadow_session" || operation.phase !== "cleanup"
      || operation.errorCode !== "CHILD_DELIVERY_CLEANUP_FAILED" || this.cleanupRetries.has(operation.operationId)) return;
    const timer = this.schedule(() => {
      this.cleanupRetries.delete(operation.operationId);
      if (!this.store.db) return;
      const current = this.repository.getOperation(operation.operationId);
      if (current?.state === "blocked" && current.phase === "cleanup") {
        try { this.retry(current.operationId); }
        catch (error) { console.warn(`[shadow-cleanup-retry] ${error.code ?? error.message}`); }
      }
    }, 30_000);
    timer.unref?.(); this.cleanupRetries.set(operation.operationId, timer);
  }
  retry(id) {
    if (this.cleanupRetries.has(id)) { this.cancelTimer(this.cleanupRetries.get(id)); this.cleanupRetries.delete(id); }
    let operation=this.repository.getOperation(id);
    if(!operation) throw failure("CHILD_DELIVERY_NOT_FOUND","收尾记录不存在。");
    if(operation.state==="completed") return this.present(operation);
    if(operation.state==="superseded") throw failure("CHILD_DELIVERY_APPROVAL_INVALID","此版本已被新的验收取代。");
    if(this.inFlight.has(id)) return this.present(operation);
    const progress={...operation.progress};
    if(progress.deletionOperationId && this.deletionService.getOperation(progress.deletionOperationId)?.state==="failed") {
      progress.previousDeletionOperationId=progress.deletionOperationId;
      delete progress.deletionOperationId; progress.cleanupAttempt=(progress.cleanupAttempt ?? 0)+1;
    }
    operation=this.advance(operation,{state:"queued",progress,errorCode:null,errorMessage:null});
    void this.wake(id); return this.present(operation);
  }
  onRepositoryCommitReleased(repositoryId, reviewedWorktreeId = null) {
    if (!this.store.db) return;
    if (reviewedWorktreeId) this.onRuntimeEvent("GitWorktreeChanged", {worktreeId:reviewedWorktreeId});
    if (this.gitWorkspaces.directCommitRepositories?.has(repositoryId)) return;
    for (const row of this.store.selectAll(`SELECT d.operation_id FROM child_task_delivery_operations d
      JOIN task_delivery_worktrees b ON b.task_id=d.child_task_id
      WHERE b.repository_id=? AND d.state='waiting' AND d.error_code=?`, [repositoryId, COMMIT_WAIT])) {
      void this.wake(row.operation_id);
    }
    for (const row of this.store.selectAll(`SELECT r.task_id FROM coordination_shadow_reclamation r
      JOIN task_delivery_worktrees b ON b.task_id=r.task_id
      WHERE b.repository_id=? AND r.phase='delivery' AND r.last_error=?`, [repositoryId, COMMIT_WAIT])) {
      void this.requestShadowDelivery(row.task_id).catch(error => console.warn(`[shadow-delivery-resume] ${error.code ?? error.message}`));
    }
  }
  async recover() {
    for(const operation of this.repository.listRecoverableOperations()) void this.wake(operation.operationId);
    // Reconcile recoverable waits from older hosts. Actual failures keep their
    // original mailbox item and must not replay Git or Artifact transfers.
    for (const row of this.store.selectAll(`SELECT operation_id FROM child_task_delivery_operations
      WHERE state='blocked' AND (json_extract(actor_json,'$.type')='shadow_session'
        OR (phase='code' AND error_code IN ('REPOSITORY_BUSY','CHILD_DELIVERY_GIT_PAUSED')))`)) {
      const blocked = this.repository.getOperation(row.operation_id);
      if (blocked.phase === "code") {
        // Older hosts parked a temporary checkout or commit wait as a terminal failure.
        // Resume only the original delivery and its own recorded job.
        const job = blocked.errorCode === "CHILD_DELIVERY_GIT_PAUSED" && blocked.progress.gitJobId
          ? this.store.getWorktreeIntegrationJob(blocked.progress.gitJobId) : null;
        const linked = job && { ...job, ...job.details };
        if (blocked.errorCode === "REPOSITORY_BUSY" || waitingForDeliveryResource(linked, blocked.snapshot.git)
          || (linked?.status === "completed" && matchesDeliveryJob(linked, blocked.snapshot.git))) {
          this.retry(blocked.operationId);
          continue;
        }
      }
      if (blocked.actor.type !== "shadow_session") continue;
      if (blocked.errorCode === "SHADOW_REVIEW_CHANGED") {
        const review = this.store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE task_id=?", [blocked.taskId]);
        if (review && review.report_id + ":" + blocked.taskId === blocked.approvalOperationId && this.reviewMatchesLatestDispatch(review)) {
          this.retry(blocked.operationId);
          continue;
        }
      }
      this.scheduleCleanupRetry(blocked);
      this.onShadowBlocked?.(blocked);
    }
    for (const row of this.store.selectAll(`SELECT r.task_id FROM coordination_shadow_reclamation r
      JOIN tasks t ON t.id=r.task_id WHERE t.deletion_status='deleted'`)) {
      await this.reclaimChild?.(row.task_id);
    }
    for (const row of this.store.selectAll(`SELECT r.task_id FROM coordination_shadow_reclamation r
      JOIN tasks t ON t.id=r.task_id WHERE COALESCE(t.deletion_status,'')<>'deleted' AND r.phase='delivery'
      AND NOT EXISTS(SELECT 1 FROM child_task_delivery_operations d WHERE d.approval_operation_id=r.report_id||':'||r.task_id)`)) {
      try { await this.requestShadowDelivery(row.task_id); }
      catch (error) { console.warn(`[shadow-delivery-recovery] ${error.code ?? error.message}`); }
    }
  }
  onRuntimeEvent(type,payload) {
    if(type==="TaskChanged" && payload?.action==="child-delivery-state") return;
    // Never scan durable deliveries for token deltas or timeline updates.
    if(!["WorktreeIntegrationJobChanged","SessionRunCompleted","SessionRunFailed","SessionRunInterrupted","SessionCoordinationCompleted",
      "SessionTurnCompleted","TurnCompleted","AgentTurnCompleted","CodexThreadCompleted","AgentTurnFailed",
      "AgentWorkCompleted","AgentWorkFailed","MessageDeliveryChanged","ArtifactChanged","GitWorktreeChanged","WorkspaceChanged"].includes(type)) return;
    const id=payload?.job?.id ?? payload?.entity?.id ?? payload?.jobId ?? payload?.id;
    const sessionId=payload?.sessionId ?? payload?.session?.id ?? id;
    const session=typeof sessionId === "string" ? this.store.getSession(sessionId) ??
      (sessionId.startsWith("logical:") ? this.store.getSession(this.store.getLogicalSession(sessionId)?.legacySessionId ?? sessionId) : null) : null;
    const resource=payload?.artifact ?? payload?.entity;
    const artifactTaskId=resource?.boundTaskId ?? (resource?.boundSessionId ? this.store.getSession(resource.boundSessionId)?.taskId : null);
    const affected = new Set([session?.taskId, artifactTaskId].filter(Boolean));
    const job = type === "WorktreeIntegrationJobChanged" ? payload?.job ?? payload?.entity : null;
    const worktreeId = payload?.worktreeId ?? payload?.worktree?.worktreeId ?? payload?.entity?.worktreeId ?? id;
    // Resume reviews admitted before Git preparation, including the crash window
    // before a delivery operation existed. Only lifecycle/resource events reach here.
    for (const row of this.store.selectAll(`SELECT r.task_id,t.parent_task_id,r.last_error,b.repository_id,b.worktree_id FROM coordination_shadow_reclamation r
      JOIN tasks t ON t.id=r.task_id LEFT JOIN task_delivery_worktrees b ON b.task_id=t.id WHERE r.phase='delivery' AND COALESCE(t.deletion_status,'')=''
      AND NOT EXISTS(SELECT 1 FROM child_task_delivery_operations d WHERE d.approval_operation_id=r.report_id||':'||r.task_id)`)) {
      if (row.last_error === COMMIT_WAIT && (!affected.has(row.task_id) || this.gitWorkspaces.directCommitRepositories?.has(row.repository_id))) continue;
      const ownTreeChanged = ["GitWorktreeChanged","WorkspaceChanged"].includes(type) && worktreeId && worktreeId === row.worktree_id;
      const affectedResource = ownTreeChanged || (type === "ArtifactChanged" && artifactTaskId === row.task_id);
      if (row.last_error?.startsWith("GIT_ARTIFACT_POLICY_REJECTED") && !affectedResource) continue;
      if (affectedResource || affected.has(row.task_id) || affected.has(row.parent_task_id) || (job?.repositoryId && job.repositoryId === row.repository_id)) {
        void this.requestShadowDelivery(row.task_id).catch(error => console.warn(`[shadow-delivery-resume] ${error.code ?? error.message}`));
      }
    }
    if (job?.status === "completed") {
      for (const row of this.store.selectAll(`SELECT operation_id FROM child_task_delivery_operations
        WHERE state='blocked' AND phase='code' AND error_code='CHILD_DELIVERY_GIT_PAUSED'
          AND json_extract(progress_json,'$.gitJobId')=?`, [job.id])) {
        const operation = this.repository.getOperation(row.operation_id);
        if (matchesDeliveryJob(job, operation.snapshot.git)) this.retry(operation.operationId);
      }
    }
    for(const op of this.repository.listRecoverableOperations()) {
      if (op.errorCode === COMMIT_WAIT && (!affected.has(op.taskId)
        || this.gitWorkspaces.directCommitRepositories?.has(op.snapshot.git?.repositoryId ?? this.store.getTaskDeliveryBinding(op.taskId)?.repository_id))) continue;
      if((id && op.progress.gitJobId===id) || affected.has(op.taskId) || affected.has(op.parentTaskId)
        || (op.errorCode === "REPOSITORY_BUSY" && job?.repositoryId && job.repositoryId === op.snapshot.git?.repositoryId)) void this.wake(op.operationId);
    }
  }
  read(id) { const op=this.repository.getOperation(id); return op && this.present(op); }
  listParentDeliveries(id,cursor,limit) {
    const page=this.repository.listParentDeliveries(id,cursor,limit);
    return {...page,items:page.items.map(op=>this.present(op))};
  }
  present(op) {
    const cleanupPending = op.state === "completed" && (this.artifactService.childCleanup?.pending(op.taskId) || (op.actor?.type === "shadow_session" &&
      Boolean(this.store.selectOne("SELECT 1 FROM coordination_shadow_reclamation WHERE task_id=?", [op.taskId]))));
    return {operationId:op.operationId,taskId:op.taskId,parentTaskId:op.parentTaskId,title:op.snapshot.title,
      state:op.state,phase:op.phase,errorCode:op.errorCode,errorMessage:op.errorMessage,createdAt:op.createdAt,updatedAt:op.updatedAt,
      cleanupPending,
      gitJobId:op.progress.gitJobId ?? null,acceptedHeadOid:this.store.getTaskCompletionOperation(op.approvalOperationId)?.details?.childDelivery?.git?.headOid ?? null,
      artifacts:op.snapshot.artifacts.filter(pin => pin.disposition !== "legacy").flatMap(pin=>(pin.deliveryVersions ?? [
        {version:pin.currentVersion,contentHash:pin.versions?.find(item=>item.version===pin.currentVersion)?.contentHash}
      ]).map(version=>({artifactId:pin.artifactId,title:pin.title,...version}))),
      canRetry:op.state==="blocked" || op.state==="waiting"};
  }
}
function failure(code,message) { return Object.assign(new Error(message),{code,statusCode:409}); }
