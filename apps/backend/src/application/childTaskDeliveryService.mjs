import { matchesDeliveryJob, waitingForDeliveryResource } from "../domain/childDeliveryJob.mjs";
import { isSelfDelivery } from "../domain/childDeliveryActor.mjs";
import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { DELIVERY_RECEIPT_MISSING, missingDeliveryReceipt } from "../domain/childDeliveryReceipt.mjs";
import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import {AsyncCoordinationPort,installCoordinationMethods} from "./asyncCoordinationServices.mjs";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";
import {MANUAL_CHILD_STOP} from "./manualChildStop.mjs";
import { unresolvedMergeTarget } from "./worktreeExecutionBarrier.mjs";

const COMMIT_WAIT = "REPOSITORY_COMMIT_IN_PROGRESS";
const deliveryWaits = new Set(["CHILD_DELIVERY_CONFLICT_BLOCKED","CHILD_DELIVERY_CONFLICT_DECISION","CHILD_DELIVERY_RESOLVING_CONFLICT", COMMIT_WAIT, "REPOSITORY_BUSY", "TASK_HIERARCHY_BUSY", MANUAL_CHILD_STOP]);

export class ChildTaskDeliveryService extends AsyncCoordinationPort {
  constructor({store,gitWorkspaces,jobs,artifactService,deletionService,prepareProtection,onEvent=()=>{},readChildArtifacts}) {
    super({store});Object.assign(this,{gitWorkspaces,jobs,artifactService,deletionService,prepareProtection,onEvent,readChildArtifacts});
    if(typeof readChildArtifacts!=='function')throw new TypeError('Child delivery requires an independent readChildArtifacts Worker port.');
    this.repository={getOperation:id=>this.getOperation(id),claimOperation:(operation,claim)=>this.claimOperation(operation,claim)};
    this.hierarchy=new TaskWorktreeHierarchyService({store});this.inFlight=new Map();this.preparing=new Map();this.pending=new Set();
    this.deletionService.stageChildArtifacts=operation=>this.artifactService.childCleanup.stage(operation);
    this.deletionService.preservesUnboundStartup=async (workerSessionId,id)=>{const op=await this.assertAuthority(id);return op.workerSessionId===workerSessionId && op.phase==="cleanup" && Boolean(op.progress.preserveStartup);};
    this.deletionService.prepareChildDelivery=async id=>{
      try { return await this.prepareCleanup(id); }
      catch (error) {
        if (!error.wait) throw error;
        return this.park(await this.getOperation(id),{errorCode:error.code,errorMessage:error.message},error.wait);
      }
    };
  }
  async recover(){
    let cursor={},processed=0;
    let failures = 0;
    while (cursor) {
      try {
        const page = await this.store.command("childDeliveryRecover",[cursor]);
        processed += page.processed;
        cursor = page.nextCursor;
        failures = 0;
      } catch (error) {
        const transient = error?.storageBusy === true || ["STORE_QUEUE_TIMEOUT","STORE_WRITE_NOT_COMMITTED"].includes(error.code);
        if (!transient || error.committed || error.outcome === "unknown" || failures >= 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * 2 ** failures++));
      }
    }
    return processed;
  }
  async prepareVersion(workerSessionId,{revalidate=()=>{},operationId=null,delivery=null,preserveStartup=null,policyVersion=2,onExternalEffect=()=>{},deferChildInstructions=false}={}) {
    await revalidate();
    if (preserveStartup) return this.captureVersion(workerSessionId,policyVersion,preserveStartup,delivery);
    const binding=(await this.store.getWorkerSessionDeliveryBinding(workerSessionId));
    if(binding) {
      const tree=(await this.store.getGitWorktree(binding.worktree_id, binding.repository_id)),path=tree?.canonicalPath || tree?.path;
      if(path && (await this.gitWorkspaces.gitOutput(path,["status","--porcelain=v1"])).trim()) {
        if (policyVersion !== 3) await this.assertChildIdle(workerSessionId,{deferChildInstructions});
        if(!this.prepareProtection) throw failure("CHILD_DELIVERY_NEEDS_COMMIT","请先在 Worktree 卡片提交修改，再验收交付。");
        const task=(await this.store.getWorkerSession(workerSessionId));
        if(!task?.parent_logical_session_id) throw failure("CHILD_DELIVERY_SCOPE_INVALID","只有子任务可以准备交付版本。");
        onExternalEffect();
        await this.gitWorkspaces.prepareChildDeliveryCommit({workerSessionId,parentWorkerSessionId:task.parent_logical_session_id,
          reclaiming:policyVersion === 3,repositoryId:binding.repository_id,worktreeId:binding.worktree_id,bindingRevision:binding.binding_revision,
          path,prepareProtection:this.prepareProtection,operationId,
          verifyPromotion:fixed=>this.artifactService.verifyRepositoryPromotion(fixed),
          revalidate:async()=>{await revalidate();if (policyVersion !== 3) await this.hierarchy.assertIdle([binding.worktree_id],true);}});
      }
    }
    return this.captureVersion(workerSessionId, policyVersion, null, delivery);
  }
  async captureVersion(workerSessionId, policyVersion = 2, preserveStartup = null, delivery = null) {
    const capture=await this.prepareCapture(workerSessionId);
    const {task,parent,sessionIds,binding,workspace}=capture;
    let git = null;
    if (preserveStartup) {
      if (binding || capture.failedStartup?.unboundStartupId !== preserveStartup.startupId)
        throw failure('STARTUP_CLEANUP_SCOPE_CHANGED','启动记录或任务绑定已改变，请重新核对。');
    } else if (binding) {
      const {parentBinding,tree}=capture;
      if (tree.isMain) throw failure("TASK_DELIVERY_BINDING_CHANGED","无法确认父子工作区绑定。");
      const path = tree.canonicalPath || tree.path;
      if ((await this.gitWorkspaces.gitOutput(path,["status","--porcelain=v1"])).trim()) throw failure("CHILD_DELIVERY_NEEDS_COMMIT","子任务仍有未提交内容，请先完成交付版本准备。");
      if (await this.gitWorkspaces.integrationOperationState(path)) throw failure("GIT_OPERATION_IN_PROGRESS","子工作区仍有未完成 Git 操作。");
      git = { repositoryId: binding.repository_id, worktreeId: binding.worktree_id, bindingRevision: binding.binding_revision,
        parentWorktreeId: parentBinding.worktree_id, parentBindingRevision: parentBinding.binding_revision,
        path, branchName: (await this.gitWorkspaces.gitOutput(path,["symbolic-ref","--short","HEAD"])).trim(),
        headOid: (await this.gitWorkspaces.gitOutput(path,["rev-parse","--verify","HEAD"])).trim() };
    } else if (capture.failedStartup && workspace?.repository) {
      await this.checkFailedStartupResources(capture.failedStartup);
    } else if (workspace?.repository) throw failure("TASK_DELIVERY_BINDING_CHANGED","仓库任务缺少可证明的交付绑定。");
    const transfer = policyVersion === 2 && delivery?.workerSessionId === task.id
      && delivery.parentWorkerSessionId === parent.id && parent.legacy_session_id && delivery.progress.purpose !== "deliver_only"
      ? { operationId: delivery.operationId, actor: delivery.actor, parentSessionId: parent.legacy_session_id,
          pins: delivery.snapshot.artifacts.filter(pin => !pin.referenceOnly && pin.deliveryVersions && pin.boundSessionId === task.legacy_session_id)
            .map(pin => [pin.artifactId, pin.deliveryVersions]) }
      : null;
    const selection = policyVersion === 3 ? [] : policyVersion === 1 ? null : await this.selectArtifacts(task, sessionIds, { transfer });

    const owned = selection ? selection.filter(item => ["deliver","legacy"].includes(item.disposition))
      : (await this.ownedArtifacts(task)).filter(artifact => artifact.status === "active");
    const artifacts = [];
    for (let offset = 0; offset < owned.length; offset += 400) {
      const batch = owned.slice(offset, offset + 400);
      const versions = new Map(batch.filter(item => !item.deliveryVersions).map(item => [item.artifactId, []]));
      for (const row of versions.size ? (await this.artifactVersions([...versions.keys()])) : []) {
        versions.get(row.artifactId).push({ version: row.version, contentHash: row.contentHash });
      }
      for (const item of batch) artifacts.push({ artifactId: item.artifactId, title: item.title,
        resourceVersion: item.resourceVersion, currentVersion: item.currentVersion, status: item.status,
        boundSessionId: item.boundSessionId, versions: item.deliveryVersions ?? versions.get(item.artifactId),
        ...(selection ? { disposition: item.disposition, ...(item.deliveryVersions ? { deliveryVersions: item.deliveryVersions } : {}),
          ...(item.referenceOnly ? { referenceOnly: true } : {}) } : {}) });
    }
    return { version:policyVersion,workerSessionId,parentWorkerSessionId:parent.id,projectId:task.project_id,title:task.title,taskRevision:task.revision,
      git,artifacts,sessionIds };
  }
  async checkFailedStartupResources({startups,claims,intents}) {
    if (!startups.length || startups.some(s=>s.worktree_id || !['failed_manual_cleanup','failed_compensated'].includes(s.state)))
      throw failure('STARTUP_ALLOCATION_REQUIRES_INSPECTION','启动记录未能证明工作区已释放。请打开启动恢复，核对原工作树。');
    const legacy = claims.find(claim=>claim.format!==1);
    if(legacy) throw failure('STARTUP_ALLOCATION_PATH_MISSING',`启动作业 ${legacy.startup_operation_id} 未记录预定分支和目录。请在仓库工作树列表核对遗留资源后处理。`);
    for (const intent of intents) {
      const present=await lstat(intent.target_path).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
      const [refs,trees]=await Promise.all([
        this.gitWorkspaces.gitOutput(intent.parent_path,['for-each-ref','--format=%(refname)','refs/heads/'+intent.branch_name]),
        this.gitWorkspaces.gitOutput(intent.parent_path,['worktree','list','--porcelain','-z'])
      ]);
      if(present || refs.trim().split('\n').includes('refs/heads/'+intent.branch_name) || trees.split('\0').includes('worktree '+intent.target_path))
        throw failure('STARTUP_WORKTREE_RETAINED',`启动后仍有工作树或分支，请核对 ${intent.target_path} 和 ${intent.branch_name}。`);
    }
  }
  async ownedArtifacts(task) {
    return this.readArtifacts(task, { legacy: true });
  }
  async selectArtifacts(task, sessionIds, { preview = false, transfer = null } = {}) {
    return this.readArtifacts(task, { preview, transfer });
  }
  async readArtifacts(task,options) {
    const expected = { projectId: task.project_id, parentWorkerSessionId: task.parent_logical_session_id };
    return this.readChildArtifacts({ workerSessionId: task.id, ...options, expected });
  }
  async previewArtifacts(task) {
    const {task:current,sessionIds}=await this.prepareCapture(task.id);task=current;
    const counts = { deliver: 0, retain: 0, purge: 0, legacy: 0 };
    const deliverables = [];
    for (const item of await this.selectArtifacts(task, sessionIds, { preview: true })) {
      counts[item.disposition]++;
      for (const version of item.deliveryVersions ?? []) deliverables.push({ artifactId: item.artifactId, title: item.title, ...version });
    }
    return { counts, deliverables };
  }
  executeShadowDeliveryEffect({workerSessionId}) {
    if(this.preparing.has(workerSessionId))return this.preparing.get(workerSessionId);
    const flight=this.prepareShadowDelivery(workerSessionId).catch(async error=>{
      if(error.outcome!=='unknown')await this.preparationFailed(workerSessionId,{code:error.code??'CHILD_DELIVERY_PREPARATION_FAILED',message:error.message,waitingForDirectCommit:error.waitingForDirectCommit===true});
      throw error;
    }).finally(()=>this.preparing.delete(workerSessionId));
    this.preparing.set(workerSessionId,flight);return flight;
  }
  async prepareShadowDelivery(workerSessionId) {
    let externalStarted=false;
    try{
      const prepared=await this.prepareShadow(workerSessionId);if(prepared.existing)return prepared.existing;
      const snapshot=await this.prepareVersion(workerSessionId,{policyVersion:3,revalidate:async()=>(await this.prepareShadow(workerSessionId)),onExternalEffect:()=>{externalStarted=true;}});
      return await this.commitShadow(workerSessionId,prepared.review,snapshot);
    }catch(error){
      if(!externalStarted&&error.outcome!=='unknown'&&!/OUTCOME_UNKNOWN/.test(error.code??''))error.effectNotStarted=true;
      throw error;
    }
  }
  async executeDeliveryEffect({operationId},claim = null) {
    while (this.inFlight.has(operationId)) await this.inFlight.get(operationId);
    const flight=this.drive(operationId,claim).finally(async()=>{this.inFlight.delete(operationId);if(this.pending.delete(operationId))await this.wake(operationId);});
    this.inFlight.set(operationId,flight);return flight;
  }
  async assertVersion(operation){await this.assertAuthority(operation.operationId);return this.refreshDeliveryInputs(operation);}
  async refreshDeliveryInputs(operation){
    const scope=await this.refreshScope(operation.operationId);if(scope.skip)return scope.operation;
    operation=scope.operation;
    if (scope.singleCleanup) {
      // Manual deletion may only finish the already delivered snapshot. Normal
      // reclamation's prepareVersion can commit and deliver later edits.
      const current = await this.captureVersion(operation.workerSessionId, 3);
      if (!isDeepStrictEqual(current.git,operation.snapshot.git)
          || !isDeepStrictEqual(current.sessionIds,operation.snapshot.sessionIds))
        throw failure("CLEANUP_SCOPE_CHANGED","交付后的工作区或会话已变化，已保留会话。");
      return operation;
    }
    if (scope.reclaim) {
      if (!operation.snapshot.git && !operation.progress.gitJobId) operation = await this.prepareStartupCleanup(operation.operationId);
      if (!operation.progress.preserveStartup && !operation.snapshot.git && await this.store.readWorkerSessionActiveStartup(operation.workerSessionId))
        throw waiting({condition:"startup_change"},"START_IN_PROGRESS","等待启动操作结束后继续回收。");
      // Finish a claimed Git job against its recorded input. At the next cleanup
      // boundary capture any child changes that arrived while the job ran.
      if (operation.snapshot.version === 3 && operation.phase === "code" && operation.progress.gitJobId) return operation;
      const snapshot = await this.prepareVersion(operation.workerSessionId, { operationId: operation.operationId,
        preserveStartup: operation.progress.preserveStartup, policyVersion: 3 });
      if (operation.snapshot.version !== 3) return this.advance(operation, {snapshot});
      return this.refreshInputs(operation, snapshot);
    }
    await this.assertDeliveryIdle(operation);
    const current=await this.prepareVersion(operation.workerSessionId,{operationId:operation.operationId,delivery:operation,
      preserveStartup:operation.progress.preserveStartup, deferChildInstructions:isSelfDelivery(operation) && operation.actor.id,
      revalidate:async()=>(await this.assertAuthority(operation.operationId)),policyVersion:operation.snapshot.version});
    if (operation.progress.purpose === "deliver_only") {
      // Pin the delivered versions for the parent; the active child owns future revisions.
      current.artifacts = current.artifacts.filter(pin => pin.disposition === "deliver")
        .map(pin => ({ ...pin, referenceOnly: true }));
    }
    return this.refreshInputs(operation,current);
  }
  async sourceDelivered(git, path) {
    try {
      await this.gitWorkspaces.runGit(path, ["merge-base", "--is-ancestor", git.headOid, "HEAD"]);
      return true;
    } catch (error) {
      if (error.code === 1) return false;
      throw failure("CHILD_DELIVERY_GIT_INSPECTION_FAILED",
        `无法核对父工作树 ${git.parentWorktreeId} 与子提交 ${git.headOid}：${redactInlineSecrets(String(error.stderr || error.message)).slice(0,500)}`);
    }
  }

  async readDeliveryJob(id) {
    try { return await this.jobs.get(id); }
    catch (error) {
      if (error.code === "INTEGRATION_JOB_NOT_FOUND") return null;
      throw error;
    }
  }

  async ensureCodeDelivered(operation) {
    if(!operation.snapshot.git) return true;
    const git=operation.snapshot.git;
    const parent=(await this.store.getGitWorktree(git.parentWorktreeId, git.repositoryId)), path=parent?.canonicalPath || parent?.path;
    if(!path) throw failure("TASK_DELIVERY_BINDING_CHANGED","父工作区不可用。");
    const receipt = { headOid: git.headOid, targetBranch: parent.branchName ?? null };
    if (await this.sourceDelivered(git, path)) return receipt;

    let job=operation.progress.gitJobId && await this.readDeliveryJob(operation.progress.gitJobId);
    if(job && ["running","cancellation_requested","replanning"].includes(job.status)) throw waitForJob(job);
    if(job?.status==="completed") {
      const source=job.plan?.items?.find(item=>item.worktreeId===git.worktreeId);
      if((source?.commitHead ?? source?.sourceHeadBefore)!==git.headOid) job=null;
    }
    if (!job || job.status === "queued" || waitingForDeliveryResource(job, git)) {
      const owner = (await this.integrationOwners(git.repositoryId, git.parentWorktreeId))
        .find(other => other.id !== job?.id && unresolvedMergeTarget(other) === git.parentWorktreeId);
      if (owner) throw waiting({condition:"merge_target",resource:git.parentWorktreeId},"REPOSITORY_BUSY", `父工作树正在处理合并冲突（作业 ${owner.id}）。该作业释放工作树后自动继续交付。`);
    }
    if(job?.status === "queued") throw waitForJob(job);
    if(!job) {
      (await this.assertAuthority(operation.operationId));
      if (operation.snapshot.version !== 3) await this.hierarchy.assertIdle([git.worktreeId],true);
      if (operation.progress.gitJobId) {
        throw failure("CHILD_DELIVERY_GIT_STOPPED", "原 Git 作业已停止。确认后可手动重试交付。");
      }
      try {
        job = await this.jobs.createAcceptedChildDelivery(operation);
      } catch (error) {
        if (error.code === "INTEGRATION_JOB_ACTIVE") {
          const current = await this.store.getLatestWorktreeIntegrationJob(git.repositoryId);
          if (current) throw waitForJob(current, "REPOSITORY_BUSY", "等待仓库当前作业结束后继续交付。");
        }
        throw error;
      }
      operation=(await this.advance(operation,{progress:{...operation.progress,gitJobId:job.id}}));
      if (job.status !== "completed") job = await this.readDeliveryJob(job.id) ?? job;
    }
    if (job?.status==="paused" && matchesDeliveryJob(job,git) && operation.progress.collisionRetryGeneration !== (operation.progress.retryGeneration ?? 0)
        && job.failureDiagnostic?.code==="CONFLICT_FALLBACK_RETRY_EXHAUSTED"
        && /untracked working tree files would be overwritten by merge/i.test(job.error ?? "")) {
      await this.assertAuthority(operation.operationId);
      await this.advance(operation,{progress:{...operation.progress,collisionRetryGeneration:operation.progress.retryGeneration ?? 0}});
      await this.jobs.retry(job.id);
      return false;
    }
    if (job?.status === "paused" && matchesDeliveryJob(job, git)) {
      if (job.phase === "conflict_resolution_blocked" && job.conflictResolution?.decisionNotice)
        throw waitForJob(job,"CHILD_DELIVERY_CONFLICT_BLOCKED",job.conflictResolution.decisionNotice.body);
      if (job.phase === "conflict_waiting_for_user" && job.conflictResolution?.decisionNotice)
        throw waitForJob(job,"CHILD_DELIVERY_CONFLICT_DECISION",job.conflictResolution.decisionNotice.body);
      const item = job.plan.items.find(entry => entry.worktreeId === git.worktreeId);
      if (["conflict","conflict_resolution_preparing","conflict_resolution_running"].includes(job.phase) && item.mergeStatus === "conflict"
          && job.failureDiagnostic?.code !== "UNTRACKED_MERGE_DECISION_REQUIRED") {
        await this.assertAuthority(operation.operationId);
        const automation = job.conflictAutomation;
        const resolution = job.conflictResolution;
        const generation = operation.progress.retryGeneration ?? 0;
        const failed = automation?.status === "blocked" || resolution?.status === "failed";
        if (failed && operation.progress.conflictAttemptGeneration === generation) {
          throw failure("CHILD_DELIVERY_CONFLICT_FAILED", `Git 作业 ${job.id} 冲突处理停止：${automation?.failureReason || resolution?.failureReason || job.error}。可在原作业重试或手动解决。`);
        }
        if (!resolution?.sessionId || failed) {
          if (operation.progress.conflictAttemptGeneration !== generation) {
            await this.advance(operation, {progress:{...operation.progress, conflictAttemptGeneration:generation}});
          }
          try {
            job = await this.jobs.resolveConflictWithAgent(job.id);
          } catch (error) {
            if (error.outcome === "unknown" || /OUTCOME_UNKNOWN/.test(error.code ?? "")) throw error;
            throw failure("CHILD_DELIVERY_CONFLICT_FAILED", `Git 作业 ${job.id} 启动冲突处理失败（${error.code ?? "CONFLICT_AGENT_FAILED"}）：${error.message}。可在原作业重试。`);
          }
        }
        if (job.status !== "paused") return false;
        const session = job.conflictResolution?.sessionId ?? job.conflictAutomation?.sessionId;
        const progress = session ? `处理会话 ${session}` : "正在准备冲突工作区";
        throw waitForJob(job,"CHILD_DELIVERY_RESOLVING_CONFLICT", `Git 作业 ${job.id} 有 ${item.conflictFiles?.length ?? 0} 个冲突文件，${progress}。`);
      }
      const review = job.failureDiagnostic?.collisionReview;
      if (job.failureDiagnostic?.code === "UNTRACKED_MERGE_DECISION_REQUIRED" && review) {
        const head = (await this.gitWorkspaces.gitOutput(path, ["rev-parse","HEAD"])).trim();
        const changed = head !== (review.targetHead ?? job.failureDiagnostic.expectedHead);
        const fullReview = review.total > review.differentFiles.length
          ? (await this.store.getWorktreeIntegrationJob(job.id))?.details.failureDiagnostic?.collisionReview : review;
        const fingerprint = changed ? head : fullReview && await this.gitWorkspaces.collisionFingerprint?.(path, fullReview, head);
        if (fingerprint && fingerprint !== review.fingerprint && fingerprint !== operation.progress.collisionRecheckedFingerprint) {
          const owner = (await this.integrationOwners(git.repositoryId, git.parentWorktreeId))
            .find(other => other.id !== job.id && unresolvedMergeTarget(other) === git.parentWorktreeId);
          if (owner) throw waiting({condition:"merge_target",resource:git.parentWorktreeId},"REPOSITORY_BUSY", `等待冲突作业 ${owner.id} 释放父工作树后重新比较文件。`);
          await this.assertAuthority(operation.operationId);
          await this.advance(operation,{progress:{...operation.progress,collisionRecheckedFingerprint:fingerprint}});
          await this.jobs.retry(job.id);
          return false;
        }
      }
    }
    if (waitingForDeliveryResource(job, git)) {
      this.gitWorkspaces.assertDirectCommitAvailable?.(git.repositoryId, [git.worktreeId, git.parentWorktreeId]);
      if (operation.snapshot.version !== 3) await this.hierarchy.assertIdle([git.worktreeId], false);
      (await this.assertAuthority(operation.operationId));
      (await this.jobs.retry(job.id));
      return false;
    }
    if (["failed","canceled","paused"].includes(job.status)) {
      const detail = job.failureDiagnostic?.message || job.error || job.phase || job.status;
      const code = job.failureDiagnostic?.code === "UNTRACKED_MERGE_DECISION_REQUIRED"
        ? "UNTRACKED_MERGE_DECISION_REQUIRED" : "CHILD_DELIVERY_GIT_PAUSED";
      throw failure(code, `Git 作业 ${job.id} 暂停交付：${detail}`);
    }
    if(job.status==="completed") {
      if(!await this.sourceDelivered(git,path)) throw failure("CHILD_DELIVERY_GIT_UNPROVEN","Git 作业未证明子版本已进入父分支。");
      return receipt;
    }
    throw waitForJob(job);
  }
  async ensureArtifactsDelivered(operation) {
    for(const pin of operation.snapshot.artifacts) {
      // Ownership and the parent reference are separate durable writes. Replay
      // both, even when ownership was checkpointed before a process crash.
      const receipt=await this.artifactService.transferChildDeliveryArtifact(operation,pin,async()=>(await this.assertAuthority(operation.operationId)));
      operation=(await this.advance(operation,{progress:{...operation.progress,artifacts:[...(operation.progress.artifacts ?? []).filter(item=>item.artifactId!==pin.artifactId),receipt]}}));
    }
    return operation;
  }
  async prepareCleanup(id, { insideDrive = false } = {}) {
    let operation = (await this.repository.getOperation(id));
    if (!operation || operation.state === "superseded") throw failure("CHILD_DELIVERY_APPROVAL_INVALID", "自动交付记录不存在或已被替代。");
    if (!insideDrive && this.inFlight.has(id)) return operation;
    if (!["running", "waiting"].includes(operation.state)) operation = (await this.repository.claimOperation(operation));
    if (operation.errorCode === "CHILD_DELIVERY_WAITING_DESCENDANTS") return operation;
    operation=await this.assertVersion(operation);
    if (operation.snapshot.version !== 3) await this.assertChildIdle(operation.workerSessionId);
    if (!operation.progress.codeDelivered) {
      operation = (await this.advance(operation, { phase: "code" }));
      const deliveredGit = await this.ensureCodeDelivered(operation);
      if (!deliveredGit) {
        operation = (await this.repository.getOperation(id));
        return (await this.advance(operation, { state: "waiting" }));
      }
      operation = (await this.repository.getOperation(id));
      operation = (await this.advance(operation, { progress: { ...operation.progress, codeDelivered: true, deliveredGit: operation.snapshot.git ? deliveredGit : null } }));
    }
    if (!operation.progress.artifactsDelivered) {
      operation = (await this.advance(operation, { phase: "artifacts" }));
      operation = await this.ensureArtifactsDelivered(operation);
      operation=await this.assertVersion(operation);
      if(operation.phase==="code" || operation.snapshot.artifacts.some(pin=>!operation.progress.artifacts?.some(receipt=>receipt.artifactId===pin.artifactId))) {
        this.pending.add(operation.operationId);return (await this.advance(operation,{state:"waiting"}));
      }
      operation = (await this.advance(operation, { progress: { ...operation.progress, artifactsDelivered: true } }));
    }
    return (await this.advance(operation, { phase: "cleanup" }));
  }

  async ensureCleanup(operation) {
    await this.assertAuthority(operation.operationId);
    if (operation.snapshot.version === 3 && !operation.progress.executionStopped && !operation.progress.deletionOperationId) {
      await this.deletionService.stopChildExecution(operation.workerSessionId);
      operation = await this.advance(operation, {progress: {...operation.progress, executionStopped: true}});
    }
    const existing=operation.progress.deletionOperationId && (await this.deletionService.getOperation(operation.progress.deletionOperationId));
    if (operation.snapshot.version === 3 && existing?.errorCode === "CHILD_DELIVERY_NEW_CHANGES") {
      await this.resumeChangedSource(operation, existing.operationId);
      return null;
    }
    if(existing?.state==="succeeded") return operation;
    if(existing?.state==="failed" && !existing.retryable) throw failure("CHILD_DELIVERY_CLEANUP_FAILED",existing.errorMessage || "资源清理失败。");
    const git = operation.snapshot.git;
    if (git && !existing?.result?.cleanup?.removalStarted && !existing?.result?.cleanup?.worktreeRemoved) {
      if (operation.snapshot.version === 3 && !existing) {
        operation = await this.assertVersion(operation);
        if (operation.phase === "code") {
          this.pending.add(operation.operationId);
          await this.advance(operation, {state: "waiting"});
          return null;
        }
      }
      const parent = await this.store.getGitWorktree(git.parentWorktreeId, git.repositoryId);
      const path = parent?.canonicalPath || parent?.path;
      if (!path) throw failure("TASK_DELIVERY_BINDING_CHANGED","清理前无法定位交付目标工作树。");
      if (!await this.sourceDelivered(git, path)) {
        throw failure("CHILD_DELIVERY_GIT_UNPROVEN", `父工作树 ${git.parentWorktreeId} 缺少子版本 ${git.headOid} 的合入证据，已保留工作树。`);
      }
      await this.jobs.retireDeliveredJobs(operation, head =>
        this.gitWorkspaces.gitSucceeds(path, ["merge-base","--is-ancestor",head,git.headOid]));
    }
    if (git && !await this.claimCleanupResource(operation)) {
      throw waiting({condition:"worktree_free",resource:git.worktreeId},"ACTIVE_WORKTREE_INTEGRATION_JOB",
        `清理等待工作树 ${git.worktreeId} 释放，释放后自动继续。`);
    }
    const accepted=existing ? {operation:existing} : await this.deletionService.requestAfterChildDelivery(operation);
    if (accepted.pendingDelivery) return null;
    if(!existing) {
      operation=(await this.repository.getOperation(operation.operationId));
      operation=(await this.advance(operation,{progress:{...operation.progress,deletionOperationId:accepted.operation.operationId}}));
    }
    // Admission already schedules the first pass. A fast refusal must not
    // become an implicit retry while we are saving its operation ID.
    await this.deletionService.resumeChildDeliveryDeletion(accepted.operation.operationId, operation.operationId,
      { retryFailed: existing?.state === "failed" });
    const result=(await this.deletionService.getOperation(accepted.operation.operationId));
    if(result.stage==='receipt_missing'||/OUTCOME_UNKNOWN/.test(result.errorCode??''))throw Object.assign(
      failure(DELIVERY_RECEIPT_MISSING,`清理作业 ${result.operationId}：${result.errorMessage || '缺少资源清理完成回执'}`),{outcome:'unknown'});
    if (result.errorCode === "ACTIVE_WORKTREE_INTEGRATION_JOB" && git && result.retryable)
      throw waiting({condition:"worktree_free",resource:git.worktreeId},result.errorCode,result.errorMessage);
    if (operation.snapshot.version === 3 && result.errorCode === "CHILD_DELIVERY_NEW_CHANGES") {
      operation = await this.repository.getOperation(operation.operationId);
      await this.resumeChangedSource(operation, result.operationId);
      return null;
    }
    if (result.state === "failed" && result.retryable && result.errorCode === "SESSION_BUSY")
      throw waiting({condition:"session_idle"},result.errorCode,result.errorMessage);
    if (result.state === "failed" && result.retryable && result.stage === "session_cleanup" && ["STORE_QUEUE_TIMEOUT","STORE_WRITE_NOT_COMMITTED"].includes(result.errorCode)) {
      const retries = operation.progress.storeRetries ?? 0;
      const readyAt = new Date(Date.now() + Math.min(300000, 1000 * 2 ** Math.min(retries,9))).toISOString();
      const error = waiting({condition:"retry_after",readyAt},result.errorCode,result.errorMessage);
      error.retryProgress = {...operation.progress,storeRetries:retries+1,nextRetryAt:readyAt};
      throw error;
    }
    if(result.state!=="succeeded") throw failure("CHILD_DELIVERY_CLEANUP_FAILED",result.errorMessage || "资源清理尚未完成。");
    return operation;
  }
  async drive(id,claim = null) {
    let operation=(await this.repository.getOperation(id));
    if(!operation || ["completed","blocked","superseded"].includes(operation.state)) return operation;
    operation=await this.repository.claimOperation(operation,claim);
    if (!operation || operation.state !== "running") return operation;
    try {
      if(operation.phase!=="cleanup" || !operation.progress.deletionOperationId) await this.assertVersion(operation);
      operation=(await this.repository.getOperation(id));
      (await this.assertAuthority(id));
      if (operation.snapshot.version !== 3) await this.assertDeliveryIdle(operation);
      if(operation.phase==="code") {
        const deliveredGit = await this.ensureCodeDelivered(operation);
        if(!deliveredGit) {
          operation=(await this.repository.getOperation(id));
          return (await this.advance(operation,{state:"waiting"}));
        }
        operation=(await this.repository.getOperation(id));
        const progress = { ...operation.progress, codeDelivered: true, deliveredGit: operation.snapshot.git ? deliveredGit : null };
        operation=operation.snapshot.version === 3
          ? await this.advance(operation,{phase:"cleanup",progress:{...progress,artifactsDelivered:true}})
          : await this.advance(operation,{phase:"artifacts",progress});
      }
      if(operation.phase==="artifacts") {
        if (operation.snapshot.version !== 3) await this.assertChildIdle(operation.workerSessionId,{deferChildInstructions:isSelfDelivery(operation) && operation.actor.id});
        operation=await this.ensureArtifactsDelivered(operation);
        operation=await this.assertVersion(operation);
        if(operation.phase==="code" || operation.snapshot.artifacts.some(pin=>!operation.progress.artifacts?.some(receipt=>receipt.artifactId===pin.artifactId))) {
        this.pending.add(operation.operationId);return (await this.advance(operation,{state:"waiting"}));
      }
        if (operation.progress.purpose === "deliver_only") {
          return await this.advance(operation,{state:"completed",phase:"completed",
            progress:{...operation.progress,artifactsDelivered:true,completedAt:new Date().toISOString()}});
        }
        operation=(await this.advance(operation,{phase:"cleanup",progress:{...operation.progress,artifactsDelivered:true}}));
      }
      if (operation.phase === "cleanup" && (!operation.progress.codeDelivered || !operation.progress.artifactsDelivered)) {
        operation = await this.prepareCleanup(id, { insideDrive: true });
        if (operation.phase !== "cleanup") return operation;
      }
      if(operation.phase==="cleanup") {
        operation=await this.ensureCleanup(operation);
        if (!operation) return (await this.repository.getOperation(id));
      }
      const completed = (await this.advance(operation,{state:"completed",phase:"completed",progress:{...operation.progress,completedAt:new Date().toISOString()}}));
      // Purge has its own durable recovery record. A purge error cannot turn
      // delivered code/Artifacts back into a blocked execution or replay Git.
      if (operation.snapshot.version >= 2) {
        try { await this.artifactService.childCleanup.drain(operation.workerSessionId); }
        catch { this.artifactService.childCleanup.schedule(30_000); }
      }

      return completed;
    } catch(error) {
      if(error.outcome==='unknown'||/OUTCOME_UNKNOWN/.test(error.code??'')){
        const current = await this.repository.getOperation(id);
        if (current && !["superseded","completed"].includes(current.state)) {
          const detail = redactInlineSecrets(String(error.message || error.code)).slice(0,800);
          await this.advance(current,{state:"blocked",errorCode:DELIVERY_RECEIPT_MISSING,errorMessage:missingDeliveryReceipt(current,detail)});
        }
        throw error;
      }
      operation=(await this.repository.getOperation(id));
      if (!operation || ["superseded","completed"].includes(operation.state)) return operation;
      if (error.code === "CHILD_DELIVERY_CHANGED" && ["queued","running","waiting"].includes(operation.state)) {
        await this.wake(id);
        return operation;
      }
      const errorCode = error.waitingForDirectCommit ? COMMIT_WAIT : error.code ?? "CHILD_DELIVERY_FAILED";
      if (errorCode === "SESSION_BUSY" && operation.phase === "cleanup") error.wait ??= {condition:"session_idle"};
      if (errorCode === "TASK_HIERARCHY_BUSY" && isSelfDelivery(operation)) error.wait ??= {condition:"session_idle"};
      if (error.wait) return this.park(operation,{errorCode,errorMessage:String(error.message).slice(0,1000),
        ...(error.retryProgress && {progress:error.retryProgress})},error.wait,claim);
      const failed = (await this.advance(operation,{state:deliveryWaits.has(errorCode) ? "waiting" : "blocked",
        ...(error.commitOwner && {progress:{...operation.progress,lastCommitWait:error.commitOwner}}),
        errorCode,errorMessage:String(error.message).slice(0,1000)}));
      const owner = error.commitOwner;
      if (owner && !this.gitWorkspaces.directCommitOwner(owner.repositoryId, [owner.worktreeId], owner.ref)) this.pending.add(id);
      if (failed.state === "blocked" && failed.actor.type === "shadow_session") {
        await this.notifyShadowBlocked(failed);
      }
      return failed;
    }
  }
  async notifyShadowBlocked(operation){return (await this.store.command('childDeliveryNotifyShadowBlocked',[operation.operationId,operation.updatedAt]));}
}
installCoordinationMethods(ChildTaskDeliveryService,'childDelivery');
function failure(code,message){return Object.assign(new Error(message),{code,statusCode:409});}

function waiting(wait, code, message) {
  return Object.assign(failure(code,message), {wait});
}
function waitForJob(job, code = "CHILD_DELIVERY_GIT_RUNNING", message = `等待 Git 合入作业 ${job.id}（${job.phase}）。`) {
  return waiting({condition:"job_change",jobId:job.id,status:job.status,phase:job.phase,updatedAt:job.updatedAt},code,message);
}
