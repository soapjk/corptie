import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { RepositoryBranches } from "../runtime/repositoryBranches.mjs";
import { withGitWriteResources } from "../runtime/worktreeOperationLock.mjs";
import { createScopedGitWorkspaceSnapshot, inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { availableShortWorktreePath, createGitWorktree } from "../utils/createGitWorktree.mjs";
import { stableJson } from "./platformConfirmationService.mjs";
import { isWorkspaceOutcomeUnknown } from "./projectWorkspaceOutcome.mjs";
import { resolveProjectDirectory } from "./clientProjectDirectories.mjs";

const run = promisify(execFile);
const fail = (code, message) => Object.assign(new Error(message), {code, statusCode:409});
const local = name => "refs/heads/" + name;
const reserved = name => /^(task|integration)\//.test(name);
const digest = data => createHash("sha256").update(stableJson(data)).digest("hex");

async function git(path, args) {
  try {
    const {stdout} = await run("git", ["-C",path,...args], {
      timeout:120000, maxBuffer:4194304, encoding:"utf8", env:{...process.env,GIT_TERMINAL_PROMPT:"0"}
    });
    return stdout.trim();
  } catch {
    // Remote errors can echo URLs with credentials. Never return raw stderr.
    throw fail("BRANCH_GIT_FAILED","Git 分支操作失败，请检查分支、目录、网络和远端权限。");
  }
}

export function directoryName(path, repository) {
  const common = repository?.commonGitDirCanonicalPath;
  return basename(common ? ([".git","worktrees"].includes(basename(common)) ? dirname(common) : common) : path) || "Project";
}

export async function checkedProjectTree(path, repositoryId, branchName, worktreeId) {
  const snapshot = await createScopedGitWorkspaceSnapshot(path);
  const tree = snapshot.worktrees[0];
  if (!tree || tree.canonicalPath !== path || tree.repositoryId !== repositoryId
    || (worktreeId && tree.worktreeId !== worktreeId) || tree.branchName !== branchName
    || tree.availability !== "available" || tree.isLocked || tree.isDetached)
    throw fail("PROJECT_BINDING_CHANGED","维护工作树或分支已变化，请刷新后重试。");
  return { tree, snapshot };
}

export class ProjectMaintenanceBranches {
  constructor({store, worktreesRoot}) {
    this.store = store;
    this.worktreesRoot = worktreesRoot;
    this.branches = new RepositoryBranches({store, gitWorkspaces:{execFile: run}});
  }

  async inspect(path, {projectId, identity, authorizePath} = {}) {
    const anchor = await inspectGitWorkspace(path).catch(async error => {
      const marker = await lstat(resolve(path,".git")).catch(e => e.code === "ENOENT" ? null : Promise.reject(e));
      if (marker || error.code !== 128) throw error;
      return null;
    });
    if (!anchor) return {path, options:{schemaVersion:1,git:false,defaultName:directoryName(path),branches:[],remoteBranches:[],remotes:[]}};
    if (anchor.canonicalPath !== path) throw fail("PROJECT_REPOSITORY_ROOT_REQUIRED","请选择 Git 工作树的根目录。");
    if (authorizePath && !anchor.isMain) await resolveProjectDirectory(dirname(anchor.commonGitDirCanonicalPath),this.store,identity);
    const id = anchor.repositoryId;
    const directory = directoryName(path,anchor);
    const [inventory, bindings, head, paths] = await Promise.all([
      this.branches.projectInventory(anchor), this.store.listProjectGitBindings(id),
      createScopedGitWorkspaceSnapshot(path,{anchor}),
      projectId ? this.store.projectWorkerSessionCheckoutPaths(projectId,id) : []
    ]);
    const current = head.worktrees[0];
    if (!current || current.availability!=="available" || reserved(current.branchName) || (await this.store.readStartupWorktreeRegistration(anchor.worktreeId))?.dedicated)
      throw fail("PROJECT_TASK_WORKTREE","不能使用任务或集成工作树作为项目目录。");
    const binding = bindings.find(item=>item.projectId===projectId);
    if (projectId && !binding) throw fail("PROJECT_REPOSITORY_CHANGED","项目所属仓库已变化。");
    const taken = new Map(bindings.filter(b=>b.projectId!==projectId).map(b=>[b.branchName,b]));
    const branches = inventory.branches.map(({name,headOid}) => ({
      name, headOid, ...(taken.has(name) ? {owner:taken.get(name).projectId, disabledReason:"已绑定其他项目"} :
        reserved(name) ? {disabledReason:"任务或集成专用分支"} : {})
    }));
    const owned = new Set(paths);
    const taskBranches = inventory.branches.filter(row=>row.worktreePath && owned.has(row.worktreePath)).map(row=>row.name);
    const options = { schemaVersion:1, git:true, repositoryName:directory, defaultName:directory,
      taskBranches,remoteTips:inventory.remoteTips,
      currentBranch:current.branchName, maintenanceBranch:binding?.branchName, revision:binding?.revision,
      branches, remoteBranches:inventory.remoteBranches, remotes:inventory.remotes };
    return {path,anchor,current,options,inventory,bindings,binding,identity,authorizePath};
  }

  async refresh(context, remote, authorize) {
    if (!context.inventory?.remotes.includes(remote) || remote.startsWith("-") || /[:\x00-\x20]/u.test(remote))
      throw fail("INVALID_REMOTE","请选择已配置的远端。");
    return withGitWriteResources(context.anchor.repositoryId,context.path,null,async () => {
      if ((await inspectGitWorkspace(context.path)).repositoryId!==context.anchor.repositoryId)
        throw fail("PROJECT_REPOSITORY_CHANGED","仓库已变化。");
      await authorize();
      await git(context.path,["fetch","--no-tags","--no-recurse-submodules","--",remote,
        "refs/heads/*:refs/remotes/"+remote+"/*"]);
    });
  }

  async select(context, selection) {
    if (!context.anchor) throw fail("PROJECT_GIT_REQUIRED","请选择 Git 仓库。");
    const {mode,branch,base,remote,remoteBranch,expectedHead} = selection ?? {};
    if (Object.keys(selection ?? {}).some(key=>!["mode","branch","base","remote","remoteBranch","expectedHead","confirmPublish"].includes(key)))
      throw fail("INVALID_BRANCH","分支选择包含未知参数。");
    if (!["local","remote","create","publish"].includes(mode)
      || typeof branch !== "string" || !branch || branch.startsWith("-") || branch.startsWith("refs/") || branch==="HEAD" || reserved(branch)
      || branch.length > 512 || branch.includes("\0")) throw fail("INVALID_BRANCH","请选择有效的长期维护分支。");
    await git(context.path,["check-ref-format",local(branch)]);
    const {inventory,bindings,binding,anchor} = context;
    if (bindings.some(item=>item.branchName===branch && item.projectId!==binding?.projectId))
      throw fail("PROJECT_BRANCH_IN_USE","此分支已绑定其他项目。");
    const entry = inventory.branches.find(row=>row.name===branch);
    const publish = mode==="publish";
    const remoteName = publish ? branch : remoteBranch;
    const remoteRef = remote + "/" + remoteName;
    if ((mode==="remote" || publish) && (!inventory.remotes.includes(remote) || remote.startsWith("-") || /[:\x00-\x20]/u.test(remote) ||
      typeof remoteName!=="string" || !remoteName || remoteName.startsWith("-")))
      throw fail("INVALID_REMOTE","请选择已配置的远端。");
    if (entry?.upstreamRef && inventory.branches.some(other => other.name!==entry.name
        && other.upstreamRef===entry.upstreamRef && bindings.some(b=>b.branchName===other.name && b.projectId!==binding?.projectId)))
      throw fail("PROJECT_BRANCH_IN_USE","此远端维护方向已有项目。");
    let head;
    if (mode==="remote") {
      head = inventory.remoteTips[remoteRef];
      if (!head || !inventory.remoteBranches.includes(remoteRef)) throw fail("BRANCH_NOT_FOUND","远端分支不存在，请刷新引用。");
      if (entry && (entry.upstreamRef!=="refs/remotes/"+remoteRef || entry.headOid!==head))
        throw fail("BRANCH_COLLISION","本地同名分支与所选远端不一致，请选择本地分支或更换名称。");
      if (inventory.branches.some(row=>row.upstreamRef==="refs/remotes/"+remoteRef &&
        bindings.some(item=>item.branchName===row.name && item.projectId!==binding?.projectId)))
        throw fail("PROJECT_BRANCH_IN_USE","此远端维护方向已有项目。");
    } else if (mode==="local") {
      head = entry?.headOid;
    } else {
      if (entry || (publish && inventory.remoteBranches.includes(remoteRef))) throw fail("BRANCH_COLLISION","分支已经存在。");
      head = inventory.branches.find(row=>row.name===base)?.headOid;
    }
    if (!head || (expectedHead && expectedHead !== head)) throw fail("BRANCH_CHANGED","起点不存在或提交已改变，请刷新。");
    if (mode!=="local" && mode!=="remote" && reserved(base)) throw fail("INVALID_BRANCH","不能从任务或集成专用分支创建维护方向。");
    if (entry?.worktreePath) {
      const checked = await realpath(entry.worktreePath);
      if (context.authorizePath && checked!==context.path && !await this.isManaged(checked,anchor.repositoryId)) {
        await resolveProjectDirectory(checked,this.store,context.identity);
      }
      const {tree} = await checkedProjectTree(checked,anchor.repositoryId,branch);
      const owner = await this.store.getWorktreeProjectId(tree.worktreeId);
      if (tree.headOid!==head || (owner && owner!==binding?.projectId) || (await this.store.readStartupWorktreeRegistration(tree.worktreeId))?.dedicated)
        throw fail("PROJECT_WORKTREE_INVALID","该工作树已被占用或提交已变化。");
    }
    return {mode,branch,remote,remoteName,base,head,existing:!!entry,path:entry?.worktreePath ?? null};
  }

  root(id) {
    return this.worktreesRoot?.({repositoryId:id}) ?? resolve(this.store.dataRoot,"worktrees",id.split(":").at(-1));
  }

  async isManaged(path,id) {
    return /^pm-[0-9a-f]{12}(-\d+)?$/.test(basename(path)) && dirname(path)===await realpath(this.root(id)).catch(()=>null);
  }

  async prepare(context, selection, authorize = () => {}) {
    const {path,anchor} = context;
    return withGitWriteResources(anchor.repositoryId,path,null,async () => {
      const chosen = await this.select(context,selection);
      const {mode,branch,head,remote,remoteName} = chosen;
      if (mode==="publish" && selection.confirmPublish!==true)
        throw fail("PUBLISH_CONFIRMATION_REQUIRED","请先确认远端和新分支名。");
      const live = await inspectGitWorkspace(path);
      if (live.repositoryId!==anchor.repositoryId || live.worktreeId!==anchor.worktreeId || live.canonicalPath!==path)
        throw fail("PROJECT_REPOSITORY_CHANGED","仓库已变化。");
      await authorize();
      if (mode==="remote") {
        const ref = "refs/remotes/"+remote+"/"+remoteName;
        await git(path,["fetch","--no-tags","--no-recurse-submodules","--",remote,local(remoteName)+":"+ref]);
        if (await git(path,["rev-parse","--verify",ref]) !== head) throw fail("BRANCH_CHANGED","远端提交已更新，请重新选择。");
      }
      if (mode==="publish" && await git(path,["ls-remote","--refs","--",remote,local(branch)]))
        throw fail("BRANCH_COLLISION","远端已存在此分支，请刷新后选择已有分支。");
      let targetPath = chosen.path ? await realpath(chosen.path) : await availableShortWorktreePath(this.root(anchor.repositoryId),"pm",branch);
      const prepared = {path:targetPath,origin:path,branch,head,created:false,createdBranch:!chosen.existing};
      try {
        if (!chosen.path) {
          await createGitWorktree(git,path,{targetPath,...(chosen.existing ? {branch} : {newBranch:branch,baseRef:head})});
          prepared.created = true;
          targetPath = await realpath(targetPath);
          prepared.path = targetPath;
        }
        const {tree,snapshot} = await checkedProjectTree(targetPath,anchor.repositoryId,branch);
        if (tree.headOid!==head) throw fail("BRANCH_CHANGED","所选分支的提交已变化。");
        prepared.tree = tree;
        if (mode==="remote" && !chosen.existing)
          await git(path,["branch","--set-upstream-to=refs/remotes/"+remote+"/"+remoteName,"--",branch]);
        if (mode==="publish") {
          await authorize();
          const ref = local(branch);
          // The empty expected value means create-only, even under a concurrent push.
          prepared.published = true;
          const pushed = await git(path,["-c","remote."+remote+".mirror=false","push","--porcelain","--no-follow-tags","--recurse-submodules=no",
            "--force-with-lease="+ref+":","--",remote,head+":"+ref]);
          const remoteTip = await git(path,["ls-remote","--refs","--",remote,ref]);
          if (!pushed.split("\n").some(line=>line.startsWith("*\t")) || remoteTip.split(/\s/)[0]!==head) throw fail("PUBLISH_UNCONFIRMED","请刷新远端后确认发布结果。");
          await git(path,["branch","--set-upstream-to=refs/remotes/"+remote+"/"+branch,"--",branch]);
        }
        await this.store.upsertGitWorkspaceSnapshot(snapshot);
        const workspace = (await this.store.listWorkspaces()).find(w=>w.canonicalRootPath===targetPath);
        prepared.workspace = workspace ?? await this.store.createWorkspace({rootPath:targetPath,canonicalRootPath:targetPath,
          kind:"linkedLocal",ownership:"userManaged",status:"ready"});
        prepared.workspaceOwned = !workspace;
        return prepared;
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        if (prepared.published) throw fail("PUBLISH_UNCONFIRMED","已保留本地分支。请核实远端发布结果后选择已有分支继续，不会自动覆盖或删除远端。");
        await this.release(prepared);
        throw error;
      }
    });
  }

  async release(prepared) {
    if (!prepared?.created || prepared.published || !prepared.tree) return;
    const {origin,path,tree,branch,head} = prepared;
    if (await this.store.getWorktreeProjectId(tree.worktreeId)) return;
    const current = await checkedProjectTree(path,tree.repositoryId,branch,tree.worktreeId);
    if (current.tree.headOid!==head || await git(path,["status","--porcelain","--ignored","--untracked-files=all"])) return;
    await git(origin,["worktree","remove","--",path]);
    if (prepared.createdBranch) await git(origin,["update-ref","-d",local(branch),head]);
    await this.store.retirePreparedProjectWorkspace({workspaceId:prepared.workspaceOwned ? prepared.workspace.workspaceId : null,
      worktreeId:tree.worktreeId,path});
  }
}

export { digest as projectBranchDigest };
