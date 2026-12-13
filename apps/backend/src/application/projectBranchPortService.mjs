import { createHash } from "node:crypto";
import { withGitWriteResources, withWorktreeOperationLock } from "../runtime/worktreeOperationLock.mjs";
import {
  assertPortReady, includesPortResult, inspectPortBranches, portCommits, portError,
  preparePort, publishPort, stalePreview
} from "./projectBranchPortGit.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reviewKey = input => "project-branch-port:v1:preview:" + digest(input);
const text = value => typeof value === "string" && value.length > 0 && value === value.trim() && !value.includes("\0");
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const success = () => ({ schemaVersion: 1, ok: true });
const reused = () => portError("PORT_REQUEST_REUSED", "请求标识已用于另一项操作，请重新提交。");
const requestsByStore = new WeakMap();

function selection(input) {
  if (!text(input?.principal)) throw portError("PORT_PRINCIPAL_REQUIRED", "请先完成主机身份验证。", 401);
  const { principal, projectId, sourceBranch, targetBranch, mode, commits = [] } = input;
  if (!text(projectId) || !["merge", "cherry-pick"].includes(mode)
      || ![sourceBranch, targetBranch].every(name => text(name) && !name.startsWith("-")
        && !name.startsWith("refs/") && name !== "HEAD") || sourceBranch === targetBranch) {
    throw portError("PORT_INPUT_INVALID", "请选择来源项目、不同的本地分支和跨版本操作方式。", 400);
  }
  if (!Array.isArray(commits) || (mode === "merge" && commits.length)
      || commits.some(value => typeof value !== "string" || !oid.test(value)) || new Set(commits).size !== commits.length) {
    throw portError("PORT_COMMITS_INVALID", "请选择不重复的完整提交标识，Merge 无需选择提交。", 400);
  }
  const request = { principal, projectId, sourceBranch, targetBranch, mode, commits: [...commits] };
  const { resolutions } = input;
  if (resolutions !== undefined) {
    if (!Array.isArray(resolutions) || resolutions.length > 1024 || resolutions.some(item =>
      !item || typeof item.key !== "string" || !/^[a-f0-9]{64}$/u.test(item.key)
      || !["source","target"].includes(item.side)) || new Set(resolutions.map(item=>item.key)).size !== resolutions.length) {
      throw portError("PORT_RESOLUTIONS_INVALID", "请重新核对冲突处理选择。", 400);
    }
    request.resolutions = resolutions.map(({key,side})=>({key,side}));
  }
  return request;
}

function asPortError(error) {
  if (error?.statusCode >= 400 && error.statusCode < 500 && error.code) return error;
  if (error?.code === "GIT_ARTIFACT_POLICY_REJECTED") {
    return portError(error.code, "目标分支的文档提交授权检查未通过。");
  }
  if (error?.code === "REPOSITORY_BUSY" || error?.code === "TASK_HIERARCHY_SCOPE_REQUIRED") {
    return portError(error.code, "工作树正由会话或任务占用，请稍后重试。");
  }
  return portError("PORT_FAILED", "无法完成跨版本操作，请检查 Git 工作树和项目状态后重试。");
}

async function bindingPath(store, binding) {
  const row = await store.getGitWorktree(binding.worktreeId, binding.repositoryId);
  if (!row?.path || (row.availability && row.availability !== "available")
      || (row.repositoryId && row.repositoryId !== binding.repositoryId) || row.isLocked) {
    throw portError("PORT_WORKTREE_UNAVAILABLE", "项目维护分支的工作树不可用。");
  }
  return { worktreeId: binding.worktreeId, branchName: binding.branchName, path: row.path };
}

async function resolveScope(store, input) {
  const binding = await store.getProjectGitBinding(input.projectId);
  if (binding?.projectId !== input.projectId || binding.status !== "ready" || !binding.repositoryId
      || !binding.worktreeId || !Number.isSafeInteger(binding.revision)) {
    throw portError("PORT_SOURCE_UNAVAILABLE", "来源项目的维护分支不可用。");
  }
  const { repositoryId } = binding;
  const bindings = await store.listProjectGitBindings(repositoryId);
  const listed = bindings.find(row => row.projectId === input.projectId);
  if (listed?.status !== "ready" || listed.revision !== binding.revision
      || listed.worktreeId !== binding.worktreeId || listed.branchName !== binding.branchName) throw stalePreview();
  const targets = bindings.filter(row => row.branchName === input.targetBranch);
  const destination = targets[0];
  if (targets.length !== 1 || destination.repositoryId !== repositoryId || !destination.projectId
      || destination.projectId === input.projectId || destination.status !== "ready"
      || !destination.worktreeId || !Number.isSafeInteger(destination.revision)
      || destination.worktreeId === binding.worktreeId
      || (store.getProject && (await store.getProject(destination.projectId))?.status !== "active")) {
    throw portError("PORT_TARGET_UNAVAILABLE", "目标必须是同一仓库中其他可写项目的维护分支。", 403);
  }
  if (bindings.some(row => row.branchName === input.sourceBranch && row.projectId !== input.projectId)) {
    throw portError("PORT_SOURCE_FORBIDDEN", "不能使用其他项目的维护分支作为来源。", 403);
  }
  const [from, to] = await Promise.all([bindingPath(store, binding), bindingPath(store, destination)]);
  const { source, target } = await inspectPortBranches(repositoryId, from, to, input.sourceBranch);
  const [originOwner, targetOwner] = await Promise.all([
    store.getWorktreeProjectId(source.worktreeId), store.getWorktreeProjectId(target.worktreeId)
  ]);
  if (originOwner !== input.projectId && (originOwner != null || input.sourceBranch !== binding.branchName)) {
    throw portError("PORT_SOURCE_FORBIDDEN", "来源必须是当前项目的维护分支或任务分支。", 403);
  }
  if ((targetOwner != null && targetOwner !== destination.projectId)
      || await store.readWorktreeDeliveryOwner?.(target.worktreeId)) {
    throw portError("PORT_TARGET_FORBIDDEN", "目标工作树已被其他项目或任务占用。", 403);
  }
  return { repositoryId, source, target, sourceBinding: from, sourceRevision: binding.revision,
    targetProjectId: destination.projectId, targetRevision: destination.revision };
}

async function assertWritable(store, scope) {
  const { repositoryId, source, target } = scope;
  const jobs = await Promise.all([source, target].map(tree =>
    store.listWorktreeIntegrationJobsForWorktree?.(repositoryId, tree.worktreeId) ?? []));
  if (jobs.flat().some(job => job.status !== "completed"
      && (job.status !== "canceled" || job.phase === "canceled_conflict_preserved"))
      || await store.hasBusyWorktreeSession?.(target.worktreeId)) {
    throw portError("REPOSITORY_BUSY", "工作树有会话或集成作业正在进行，请处理后重试。");
  }
  await store.assertStandaloneWorktreeMutation?.({ worktreeIds: [target.worktreeId], paths: [target.path] });
  await store.assertMarkdownCommitWritable?.({ repository: { id: repositoryId }, workspace: { worktreeId: target.worktreeId } });
  await assertPortReady(scope);
}

export class ProjectBranchPortService {
  constructor({ store }) {
    this.store = store;
    this.inFlight = requestsByStore.get(store) ?? new Map();
    requestsByStore.set(store, this.inFlight);
  }

  async preview(input) {
    try {
      const request = selection(input);
      const scope = await resolveScope(this.store, request);
      await assertWritable(this.store, scope);
      const commits = await portCommits(scope, request);
      if (!commits.length || (request.mode === "cherry-pick" && !request.commits.length)) {
        // A candidate list is never a capability to apply all its commits.
        return { schemaVersion: 1, previewId: digest(["choices", request, scope]), commits, files: [] };
      }
      let candidate;
      try { candidate = await preparePort(this.store, scope, request); }
      catch (error) {
        if (error.code !== "PORT_RESOLUTION_REQUIRED") throw error;
        // This is a choice list, never authorization to update the target.
        const conflicts = error.conflicts;
        return { schemaVersion:1,previewId:digest(["conflicts",request,scope,conflicts]),commits,files:[],conflicts };
      }
      const {trees,files,patch} = candidate;
      const previewId = digest([request, scope, trees]);
      // Repeated previews of the same selection replace one small receipt.
      await this.store.setRuntimeState(reviewKey(request), { previewId, scopeHash: digest(scope), trees });
      return { schemaVersion: 1, previewId, commits, files, ...(patch !== undefined && {patch}) };
    } catch (error) { throw asPortError(error); }
  }

  async execute(input, authorize = async () => {}) {
    try {
      const request = selection(input);
      const { requestId, previewId } = input;
      if (!text(requestId) || !text(previewId) || (request.mode === "cherry-pick" && !request.commits.length)) {
        throw portError("PORT_PREVIEW_REQUIRED", "请先预览要提交的确切变更，并提供唯一请求标识。", 400);
      }
      const key = "project-branch-port:v1:request:" + digest(requestId);
      const fingerprint = digest([request, previewId]);
      const running = this.inFlight.get(key);
      if (running) {
        if (running.fingerprint !== fingerprint) throw reused();
        return await running.promise;
      }
      const promise = this.#execute(request, previewId, key, fingerprint, authorize).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, { fingerprint, promise });
      return await promise;
    } catch (error) { throw asPortError(error); }
  }

  async #execute(request, previewId, key, fingerprint, authorize) {
    const receipt = await this.store.getRuntimeState(key);
    if (receipt && receipt.fingerprint !== fingerprint) throw reused();
    if (receipt?.state === "completed") return success();
    const scope = await resolveScope(this.store, request);
    const { repositoryId, target } = scope;
    const scopeHash = digest(scope);
    const finish = async () => {
      try { await this.store.setRuntimeState(key, { state: "completed", fingerprint, repositoryId,
        projectId:request.projectId, targetProjectId:scope.targetProjectId, mode:request.mode, applied, head }); }
      catch { throw portError("PORT_RECEIPT_PENDING", "变更已写入，回执尚未确认，请用相同请求重试。"); }
      return success();
    };

    let head, applied = receipt?.applied;
    if (receipt) {
      // A reply can be lost between the fast-forward and the completed receipt.
      // Resolve only our own prepared commit, even if the target advanced again.
      if (receipt.state !== "prepared" || receipt.repositoryId !== repositoryId
          || receipt.targetWorktreeId !== target.worktreeId || !oid.test(receipt.head)) throw stalePreview();
      head = receipt.head;
      if (await includesPortResult(target, head)) return finish();
      if (receipt.scopeHash !== scopeHash) throw stalePreview();
    } else {
      const review = await this.store.getRuntimeState(reviewKey(request));
      if (review?.previewId !== previewId || review.scopeHash !== scopeHash
          || digest([request, scope, review.trees]) !== previewId) throw stalePreview();
      await assertWritable(this.store, scope);
      ({head,applied} = await preparePort(this.store, scope, request, review.trees));
    }

    // Use the shared lock order. Expensive conflict resolution and commit
    // hooks ran outside these locks, exclusively in a disposable checkout.
    return withWorktreeOperationLock(target.path, () => withGitWriteResources(repositoryId, target.path, null, async () => {
      const currentScope = async () => {
        const current = await resolveScope(this.store, request);
        if (digest(current) !== scopeHash) throw stalePreview();
        return current;
      };
      // The destination may have advanced while waiting for the lock. Do not
      // claim a prepared result already published by a different request.
      await currentScope();
      if (!receipt) {
        await this.store.setRuntimeState(key, { state: "prepared", fingerprint, scopeHash,
          repositoryId, targetWorktreeId: target.worktreeId, head, applied });
      }
      await publishPort(this.store, target, head, async () => {
        await assertWritable(this.store, await currentScope());
        await authorize();
      });
      return finish();
    }));
  }
}
