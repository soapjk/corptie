import { randomUUID } from "node:crypto";
import { isWorkspaceOutcomeUnknown } from "./projectWorkspaceOutcome.mjs";
import { resolveProjectDirectory } from "./clientProjectDirectories.mjs";
import { clientCommandPrincipalKey } from "./clientCommandPrincipal.mjs";
import { checkedProjectTree, projectBranchDigest } from "./projectMaintenanceBranches.mjs";
import { ensureRepositoryLocalState, rollbackRepositoryLocalState } from "../runtime/repositoryLocalStateDirectory.mjs";
import { createScopedGitWorkspaceSnapshot } from "../utils/gitWorktreeInventory.mjs";

const fail = (code,message,statusCode=409) => Object.assign(new Error(message), {code,statusCode,status:statusCode});
const actions = new Set(["options","refresh","switch-preview","switch","port-preview","port"]);
const required = (value,field) => {
  if (typeof value !== "string" || !value.trim() || value.length > 512)
    throw fail("INVALID_PROJECT_COMMAND","缺少有效字段 " + field,400);
  return value;
};

export class ProjectBranchService {
  constructor({initialization, transitionRuntime, portService}) {
    this.initialization = initialization;
    this.store = initialization.store;
    this.branches = initialization.branches;
    this.transitionRuntime = transitionRuntime;
    this.portService = portService;
    this.previews = new Map();
  }

  async initialize() {
    // Do not infer the new target from a cached branch name in a registration.
    const pending = await this.store.listUnboundGitProjects();
    const migrate = async row => {
      let tree;
      try {
        const snapshot = await createScopedGitWorkspaceSnapshot(row.path);
        const current = snapshot.worktrees[0];
        if (current?.isMain && current.availability==="available" && !current.isLocked && current.canonicalPath===row.path &&
            current.repositoryId===row.repositoryId) {
          await this.store.upsertGitWorkspaceSnapshot(snapshot);
          tree = current;
        }
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        // A missing disk must never route work to another checkout.
      }
      await this.store.registerProjectGitBinding({...row,worktreeId:tree?.worktreeId,branchName:tree?.branchName});
    };
    for (let i=0; i<pending.length; i+=4) await Promise.all(pending.slice(i,i+4).map(migrate));
    await this.recoverPending();
  }

  async recoverPending() {
    for (const change of await this.store.listProjectBranchChanges()) {
      try { await this.reconcile(change); }
      catch (error) { console.warn("[project-branch] recovery pending",change.projectId,error.code); }
    }
  }

  async context(input,identity) {
    let path;
    const projectId = input.projectId;
    if (projectId) {
      const project = await this.store.getProject(required(projectId,"projectId"));
      if (!project || project.status!=="active") throw fail("PROJECT_NOT_FOUND","项目不存在或已经归档。",404);
      path = await this.store.resolveWorkspaceRoot(project.workspaceId);
    } else if (input.directoryPath) {
      path = (await resolveProjectDirectory(input.directoryPath,this.store,identity)).path;
    } else {
      if (identity.kind!=="local_user") throw fail("DIRECTORY_ACCESS_DENIED","请通过设备目录选择器选择文件夹。",403);
      path = await this.store.resolveWorkspaceRoot(required(input.workspaceId,"workspaceId"));
    }
    if (!path) throw fail("PROJECT_DIRECTORY_REQUIRED","项目目录不可用。");
    return this.branches.inspect(path,{projectId,identity,authorizePath:identity.kind!=="local_user"});
  }

  async handle(action,input,identity,authenticate) {
    if (!actions.has(action) || !input || typeof input !== "object" || Array.isArray(input))
      throw fail("INVALID_PROJECT_COMMAND","无效的项目操作。",400);
    const principal = clientCommandPrincipalKey(identity);
    const authorize = async () => {
      if (authenticate && clientCommandPrincipalKey(await authenticate())!==principal)
        throw fail("INVALID_CREDENTIAL","设备授权已变化。",403);
    };
    await authorize();
    if (action==="options" || action==="refresh") {
      if (action==="refresh") {
        const context = await this.context(input,identity);
        await this.branches.refresh(context,required(input.remote,"remote"),authorize);
      }
      const {options} = await this.context(input,identity);
      await authorize();
      return options;
    }
    required(input.projectId,"projectId");
    if (action==="switch" || action==="port") required(input.requestId,"requestId");
    if (action.startsWith("port")) {
      const project = await this.store.getProject(input.projectId);
      if (!project || project.status!=="active") throw fail("PROJECT_NOT_FOUND","来源项目不可用。",404);
      const args = {...input,principal};
      if (action==="port-preview") return this.portService.preview(args);
      return this.initialization.serialize(async () => {
        await authorize();
        return this.portService.execute(args,authorize);
      });
    }
    if (action==="switch-preview") {
      const {context,impact,signature,target} = await this.review(input,identity);
      const previewId = randomUUID();
      const now = Date.now();
      for (const [id,plan] of this.previews) if (plan.expiry<=now) this.previews.delete(id);
      if (this.previews.size>=256) this.previews.delete(this.previews.keys().next().value);
      this.previews.set(previewId,{principal,signature,expiry:now+300000});
      return {schemaVersion:1,previewId,from:context.binding.branchName ?? "未绑定",to:target.branch,
        revision:context.binding.revision,sessionCount:impact.sessionCount,planCount:impact.plans.length,followCount:impact.followCount};
    }
    return this.initialization.serialize(()=>this.switch(input,identity,principal,authorize));
  }

  async review(input,identity) {
    const context = await this.context(input,identity);
    const {binding} = context;
    if (!binding || binding.status==="switching") throw fail("PROJECT_BUSY","当前没有可更换的维护分支，或切换尚未完成。");
    const target = await this.branches.select(context,input.maintenance);
    const chat = await this.store.getProjectChatSession(input.projectId);
    const logical = chat && await this.store.getLogicalSessionByLegacySessionId(chat.id);
    if (chat?.projectId!==input.projectId || logical?.activeBinding?.state!=="active"
      || logical.transitionState || logical.activeBinding.boundCwd!==context.path
      || await this.store.hasUnsettledSessionRuntimeWork(chat.id))
      throw fail("PROJECT_CHAT_BUSY","项目讨论正在执行或目录已发生变化，请先处理后再试。");
    if (target.path!==context.path && !this.transitionRuntime)
      throw fail("PROVIDER_WORKSPACE_TRANSITION_UNSUPPORTED","当前 Provider 无法安全更换项目目录。");
    let runtime = null;
    if (target.path!==context.path) {
      try { runtime = await this.transitionRuntime(logical); }
      catch (error) {
        if (error.code!=="PROVIDER_WORKSPACE_TRANSITION_UNSUPPORTED") throw error;
        throw fail(error.code,"当前项目讨论使用的 Provider 不支持安全更换工作目录，请先切换讨论的 Provider。");
      }
      if (typeof runtime?.manager?.switchWorkspace!=="function")
        throw fail("PROVIDER_WORKSPACE_TRANSITION_UNSUPPORTED","当前 Provider 无法安全更换项目目录。");
    }
    const impact = await this.store.projectBranchImpact(input.projectId);
    const signature = projectBranchDigest([binding,context.current.branchRef,context.current.headOid,
      logical.logicalSessionId,logical.routingVersion,impact.signature,target]);
    return {context,target,logical,runtime,impact,signature};
  }

  async switch(input,identity,principal,authorize) {
    const operationId = "project-switch:" + projectBranchDigest([principal,input.requestId]);
    const fingerprint = projectBranchDigest([input.projectId,input.maintenance,input.previewId]);
    let stored = await this.store.getRuntimeState(operationId);
    if (!stored) {
      const pending = (await this.store.listProjectBranchChanges()).find(change=>change.operationId===operationId);
      if (pending) {
        if (pending.fingerprint!==fingerprint) throw fail("IDEMPOTENCY_CONFLICT","请求内容已变化。");
        await this.reconcile(pending);
        stored = await this.store.getRuntimeState(operationId);
      }
    }
    if (stored) {
      if (stored.fingerprint!==fingerprint) throw fail("IDEMPOTENCY_CONFLICT","请求内容已变化。");
      return stored.result;
    }
    const preview = this.previews.get(input.previewId);
    if (preview?.principal!==principal || preview.expiry<=Date.now()) throw fail("PREVIEW_EXPIRED","请重新预览切换。");
    const {context,target,impact,signature,runtime,logical} = await this.review(input,identity);
    if (signature!==preview.signature) throw fail("PROJECT_BINDING_CHANGED","分支或项目状态已变化，请重新预览。");
    await authorize();
    const previous = context.binding;
    if (previous.status==="ready" && target.branch===previous.branchName && target.path===context.path) {
      const result = {schemaVersion:1,ok:true,revision:previous.revision,maintenanceBranchIsMain:context.current.isMain};
      await this.store.setRuntimeState(operationId,{fingerprint,result});
      return result;
    }
    const prepared = await this.branches.prepare(context,input.maintenance,authorize);
    let change, claimed = false, localState;
    try {
      localState = await ensureRepositoryLocalState(prepared.path,{scope:"projectShared"});
      change = {operationId,fingerprint,projectId:input.projectId,previous,impact,localState,
        repositoryId:previous.repositoryId,worktreeId:prepared.tree.worktreeId,branchName:target.branch,
        path:prepared.path,head:target.head,workspaceId:prepared.workspace.workspaceId,oldPath:context.path,
        logicalSessionId:logical.logicalSessionId};
      await authorize();
      if (await this.store.hasUnsettledSessionRuntimeWork(logical.legacySessionId))
        throw fail("PROJECT_CHAT_BUSY","项目讨论已有新任务，请结束后再切换。");
      await this.store.beginProjectBranchChange(change);
      claimed = true;
      this.previews.delete(input.previewId);
      if (runtime) await runtime.manager.switchWorkspace({...runtime.options,logicalSessionId:logical.logicalSessionId,
        targetWorktreeId:change.worktreeId,transitionId:operationId});
      await this.reconcile(change);
      const result = await this.store.getRuntimeState(operationId);
      if (!result) throw fail("PROJECT_TRANSITION_FAILED","未完成项目讨论目录迁移，已保留原绑定。");
      return result.result;
    } catch (error) {
      if (isWorkspaceOutcomeUnknown(error)) throw error;
      if (claimed) {
        const receipt = await this.store.getRuntimeState(operationId);
        if (receipt) return receipt.result;
        const route = await this.store.getLogicalSession(change.logicalSessionId);
        // After a provider effect, inspect the recorded route instead of repeating it.
        if (route?.transitionState || route?.activeBinding?.boundCwd!==change.oldPath) throw error;
        if ((await this.store.getProjectGitBinding(change.projectId))?.status==="switching")
          await this.store.finishProjectBranchChange(operationId,false);
      }
      if (localState) rollbackRepositoryLocalState(localState);
      await this.branches.release(prepared);
      throw error;
    }
  }

  async reconcile(change) {
    const route = await this.store.getLogicalSession(change.logicalSessionId);
    const cwd = route?.activeBinding?.boundCwd;
    if (!cwd || route.transitionState || (cwd!==change.path && cwd!==change.oldPath))
      throw fail("PROJECT_RECOVERY_PENDING","无法确认项目讨论目录，已暂停分支写入。");
    const commit = cwd===change.path;
    if (commit) {
      const {tree} = await checkedProjectTree(change.path,change.repositoryId,change.branchName,change.worktreeId);
      if (tree.headOid!==change.head) throw fail("BRANCH_CHANGED","目标已更新，请核实目录后恢复。");
    }
    const project = await this.store.finishProjectBranchChange(change.operationId,commit);
    if (commit) this.initialization.projectService.emit("ProjectChanged",project,"updated");
  }
}
