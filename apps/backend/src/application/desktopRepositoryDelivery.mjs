import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { validateDecisions } from "./markdownCommitPolicyService.mjs";
import { DesktopGitHubDelivery } from "../runtime/desktopGitHubDelivery.mjs";

const actorId = "user:local-windows";
const valid = value => typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/.test(value);
function requireCurrent(value, code = "WORKTREE_HEAD_CHANGED") {
  if (!value) throw deviceError(code, 409);
}
function fields(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)))
    throw deviceError("INVALID_PROJECT_COMMAND", 400);
}
function filesForReview(files) {
  requireCurrent(Array.isArray(files) && files.length <= 500, "COMMIT_POLICY_REVIEW_LIMIT");
  return files.map(({path,contentHash,supportedActions,appliedAction}) => {
    requireCurrent(typeof path === "string" && /^[a-f0-9]{64}$/.test(contentHash), "COMMIT_REVIEW_CHANGED");
    return {path,contentHash,supportedActions,appliedAction};
  });
}

// Local desktop only. Send a one-time ticket, never accept a repository path,
// authority, promotion target, remote URL or command from the renderer.
export class DesktopRepositoryDelivery {
  constructor({worktrees,repositoryApplicationService,emit=()=>{},github=new DesktopGitHubDelivery(),now=Date.now}) {
    Object.assign(this,{worktrees,repositoryApplicationService,emit,github,now});
    this.pending = new Map();
    this.active = new Set();
  }

  async tree(repositoryId, target) {
    const fresh = await this.worktrees.repository(repositoryId,{forceFresh:true,readOnly:true});
    const tree = fresh.inventory.worktrees.find(t=>t.worktreeId === target.tree);
    requireCurrent(fresh.repository.id === repositoryId && tree?.availability === "available" && tree.path &&
      tree.branchName === target.branch && tree.headOid === target.head && !tree.hierarchy && !tree.workerSessionId &&
      !tree.ownerWorkerSessionId && !tree.sessions?.length);
    return tree;
  }

  async perform(input, identity, revalidate) {
    revalidate();
    const repositoryId = input?.repositoryId;
    requireCurrent(identity.desktopOwner === true && valid(repositoryId), "LOCAL_USER_REQUIRED");
    for (const [key,r] of this.pending) if (r.expires <= this.now()) this.pending.delete(key);
    const principal = [identity.serverId,identity.deviceId,repositoryId];
    if (input.op === "applyDelivery") {
      fields(input,["repositoryId","op","token","choice","confirmed"]);
      const ticket = this.pending.get(input.token);
      requireCurrent(input.confirmed === true && ticket && isDeepStrictEqual(ticket.principal,principal) &&
        input.choice?.kind === ticket.preview.mode, "COMMIT_REVIEW_EXPIRED");
      requireCurrent(!this.active.has(repositoryId),"WORKTREE_BUSY");
      this.pending.delete(input.token);
      this.active.add(repositoryId);
      try {
        return await this.apply(repositoryId,ticket,input.choice,revalidate);
      } finally { this.active.delete(repositoryId); }
    }
    let snapshot;
    if (input.op === "reviewJobFiles") {
      fields(input,["repositoryId","op","jobId","fingerprint","updatedAt","blockerId"]);
      requireCurrent([input.jobId,input.fingerprint,input.updatedAt,input.blockerId].every(valid));
      snapshot = await this.jobSnapshot(repositoryId,input);
    } else {
      fields(input,["repositoryId","op","tree","head","branch"]);
      requireCurrent(["reviewCommit","reviewPush"].includes(input.op) && [input.tree,input.head,input.branch].every(valid));
      const target = {tree:input.tree,head:input.head,branch:input.branch};
      const tree = await this.tree(repositoryId,target);
      revalidate();
      if (input.op === "reviewPush") {
        const summary = await this.github.review(tree,revalidate);
        snapshot = {target,path:tree.path,preview:{mode:"push",summary}};
      } else {
        requireCurrent(tree.dirty === true);
        const {result} = await this.repositoryApplicationService.runWorkspaceAction(repositoryId,target.tree,
          "commit-prepare",{}, {kind:"local_user",actorId,desktopTarget:target,revalidate});
        const blocker = result.commitPolicyBlocker;
        requireCurrent(valid(result.reviewId) && (!blocker || (blocker.id === result.reviewId &&
          blocker.worktreeId === target.tree && blocker.branchName === target.branch)));
        const diff = await this.worktrees.worktreeDiff(repositoryId,target.tree,null);
        requireCurrent(diff.files.length > 0);
        const {requiresDecision,protectedPaths,localSymlinkPaths=[]} = result;
        snapshot = {target,path:tree.path,reviewId:result.reviewId,preview:{mode:"commit",branch:target.branch,
          files:filesForReview(blocker?.files ?? []),owners:blocker?.artifactOwners ?? [],
          commit:{requiresDecision,protectedPaths,localSymlinkPaths,changes:diff.files.map(({path,status})=>({path,status}))}}};
      }
    }
    revalidate();
    const token = randomUUID();
    if (this.pending.size >= 64) this.pending.delete(this.pending.keys().next().value);
    this.pending.set(token,{...snapshot,principal,expires:this.now()+5*60_000});
    return {token,...snapshot.preview};
  }

  async jobSnapshot(repositoryId,input) {
    const job = await this.worktrees.get(input.jobId);
    requireCurrent(job?.id === input.jobId && job.repositoryId === repositoryId && job.status === "paused" &&
      job.planFingerprint === input.fingerprint && job.updatedAt === input.updatedAt,"COMMIT_POLICY_BLOCKER_CHANGED");
    const residue = job.availableActions?.includes("resolve_commit_policy_residue");
    const blocker = residue ? job.commitPolicyResidue : job.commitPolicyBlocker;
    requireCurrent(blocker?.id === input.blockerId && (residue || job.availableActions?.includes("resolve_commit_policy")),
      "COMMIT_POLICY_BLOCKER_CHANGED");
    const owner = await this.worktrees.store.readCommitPolicyArtifactBinding(job.id,blocker.worktreeId);
    const item = job.plan.items.find(row=>row.worktreeId === blocker.worktreeId);
    requireCurrent(item && owner?.projectId,"COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS");
    let files = blocker.files;
    if (residue) {
      const inspected = await this.worktrees.inspectCommitPolicyFiles({repositoryId,
        path:job.plan.executionPath ?? job.plan.mainPath,relativePaths:blocker.paths});
      const byPath = new Map(inspected.map(file=>[file.path,file]));
      files = blocker.paths.map(path=>({path,contentHash:byPath.get(path)?.contentHash,supportedActions:blocker.supportedActions}));
    }
    return {input,owner,version:blocker.version,worktreeId:blocker.worktreeId,preview:{
      mode:residue?"residue":"integration",jobId:job.id,branch:item.branchName ?? item.worktreeId,
      destination:job.plan.targetBranchName ?? job.plan.mainBranch ?? job.plan.mainWorktreeId,files:filesForReview(files),
      owners:[{projectId:owner.projectId,title:owner.projectId,sessionId:owner.sessionId}]}};
  }

  async apply(repositoryId,ticket,choice,revalidate) {
    const {target,preview} = ticket;
    if (preview.mode === "push") {
      fields(choice,["kind"]);
      const tree = await this.tree(repositoryId,target);
      requireCurrent(tree.path === ticket.path);
      await this.github.publish(tree,preview.summary,async()=>{
        revalidate();
        requireCurrent((await this.tree(repositoryId,target)).path === ticket.path);
        revalidate();
      },revalidate);
      this.emit("WorktreeGitOperationChanged",{repositoryId,worktreeId:target.tree,action:"push"});
      return {published:target.head};
    }
    fields(choice,["kind","decisions","projectId",...(target?["message","privateFilesDecision"]:[])]);
    requireCurrent(Array.isArray(choice.decisions));
    for (const entry of choice.decisions) fields(entry,["path","action"]);
    const actions = validateDecisions(preview.files,choice.decisions);
    const ownerNeeded = preview.files.some(f=>!f.appliedAction && ["track","artifact"].includes(actions.get(f.path)));
    requireCurrent(ownerNeeded ? preview.owners.some(o=>o.projectId === choice.projectId) : choice.projectId === undefined,
      "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS");
    if (target) {
      const tree = await this.tree(repositoryId,target);
      requireCurrent(tree.dirty === true && tree.path === ticket.path && typeof choice.message === "string" &&
        choice.message.trim() && choice.message.length <= 16000);
      requireCurrent(preview.commit.requiresDecision ? choice.privateFilesDecision === "ignore" ||
        (choice.privateFilesDecision === "include" && !preview.commit.localSymlinkPaths.length) :
        choice.privateFilesDecision === undefined);
      revalidate();
      const {result} = await this.repositoryApplicationService.runWorkspaceAction(repositoryId,target.tree,"commit",{
        reviewId:ticket.reviewId,expectedBranchName:target.branch,commitMessage:choice.message,
        decisions:choice.decisions,artifactProjectId:choice.projectId,privateFilesDecision:choice.privateFilesDecision
      },{kind:"local_user",actorId,desktopTarget:target,revalidate});
      this.emit("RepositoryWorkspaceChanged",{repositoryId,workspaceId:target.tree,action:"commit"});
      return {committed:!result.noChanges};
    }
    const {input,owner,version,worktreeId} = ticket;
    const fresh = await this.jobSnapshot(repositoryId,input);
    requireCurrent(isDeepStrictEqual(fresh.preview,preview) && isDeepStrictEqual(owner,fresh.owner) &&
      worktreeId === fresh.worktreeId && version === fresh.version,"COMMIT_POLICY_BLOCKER_CHANGED");
    const hashes = new Map(preview.files.map(f=>[f.path,f.contentHash]));
    const authorization = {actorId,check:(job,blocker,binding,path,hash)=>{
      revalidate();
      requireCurrent(job.id === input.jobId && job.repositoryId === repositoryId && blocker.id === input.blockerId &&
        blocker.version === version && blocker.worktreeId === worktreeId && (!binding || isDeepStrictEqual(binding,owner)) &&
        (!path || (hashes.has(path) && hashes.get(path) === hash)),"COMMIT_POLICY_BLOCKER_CHANGED");
    }};
    revalidate();
    const payload = {decisions:choice.decisions};
    const job = preview.mode === "residue" ? await this.worktrees.resolveCommitPolicyResidue(input.jobId,payload,authorization)
      : await this.worktrees.resolveCommitPolicy(input.jobId,{...payload,blockerId:input.blockerId,version},authorization);
    return {job};
  }
}
