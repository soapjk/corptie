import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { ProjectMaintenanceBranches, checkedProjectTree, directoryName, projectBranchDigest } from "./projectMaintenanceBranches.mjs";
import { resolveProjectDirectory } from "./clientProjectDirectories.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { validateProjectInput } from "../domain/projectTaskValidation.mjs";
import { createScopedGitWorkspaceSnapshot, inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { cleanupArtifactCommitHook } from "../runtime/artifactCommitHook.mjs";
import { EntityCreationConflictError, projectCreationMatches } from "./projectApplicationService.mjs";
import { ensureRepositoryLocalState, inspectRepositoryLocalState, verifyRepositoryLocalState, rollbackRepositoryLocalState } from "../runtime/repositoryLocalStateDirectory.mjs";

const execFileAsync = promisify(execFile);
const fail = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });

export function validateProjectDraft(input) {
  const useDefaultName = input?.name == null || (typeof input.name === "string" && !input.name.trim());
  const normalized = validateProjectInput(useDefaultName ? {...input, name:"Project"} : input,"create");
  return {normalized,useDefaultName};
}

// A compensating transaction: never keep a database transaction open across
// filesystem/Provider awaits. Only resources allocated by this attempt are undone.
export class ProjectInitializationService {
  constructor({ store, projectService, discussionService, resolveProviderId, deleteSession,
    run = execFileAsync, snapshot = createScopedGitWorkspaceSnapshot, worktreesRoot }) {
    this.branches = new ProjectMaintenanceBranches({store, worktreesRoot});
    Object.assign(this, { store, projectService, discussionService, resolveProviderId, deleteSession, run, snapshot });
    this.tail = Promise.resolve();
  }

  serialize(perform) {
    const operation = this.tail.then(perform);
    this.tail = operation.catch(() => {});
    return operation;
  }

  create(input, { commit = value => value } = {}) {
    // Serializes directory claims and repository registration in this backend.
    return this.serialize(() => this.initialize(input, commit));
  }

  // Existing desktop/device contracts select a Workspace or ask Corptie to
  // allocate its managed directory. Neither exposes the persistence primitive.
  createForClient(input, { commit = value => value, identity, authorize } = {}) {
    return this.serialize(async () => {
      const { directoryPath, maintenance, ...projectInput } = input;
      const {normalized,useDefaultName} = validateProjectDraft(projectInput);
      const requestHash = projectBranchDigest([directoryPath,normalized.workspaceId,maintenance,useDefaultName]);
      const id = normalized.id ?? `project:${randomUUID()}`;
      const existing = (await this.store.getProject(id));
      if (existing) {
        const storedHash = await this.store.getRuntimeState("project-create-input:"+id);
        if ((storedHash && storedHash !== requestHash) || (!storedHash && maintenance) ||
            !projectCreationMatches(existing, { ...normalized, ...(useDefaultName && {name:existing.name}),
              ...(storedHash && {workspaceId:existing.workspaceId}) })) throw new EntityCreationConflictError("Project",id);
        const session = (await this.store.getProjectChatSession(id));
        const logical = session && (await this.store.getLogicalSessionByLegacySessionId(session.id));
        const result = { ...existing, workspace: (await this.store.getWorkspace(existing.workspaceId)),
          directory: (await this.store.resolveWorkspaceRoot(existing.workspaceId)),
          repository: (await this.store.getGitRepositoryForWorkspace(existing.workspaceId)),
          projectChat: { sessionId: session?.id, logicalSessionId: logical?.logicalSessionId,
            agentId: session?.agentId, providerId: logical?.activeBinding?.providerId } };
        return commit(await this.verify(result));
      }
      let directory;
      if (directoryPath !== undefined) {
        directory = { mode: "bind", path: (await resolveProjectDirectory(directoryPath, this.store, identity)).path };
      } else if (normalized.workspaceId) {
        const workspace = (await this.store.getWorkspace(normalized.workspaceId));
        if (!workspace || workspace.status !== "ready" || !workspace.canonicalRootPath
          || workspace.location?.transport === "ssh") throw fail("PROJECT_DIRECTORY_REQUIRED", "Selected Workspace must have a ready, actual local directory.");
        directory = { mode: "bind", path: workspace.canonicalRootPath };
      } else {
        const parent = join(this.store.dataRoot, "workspaces");
        await mkdir(parent, { recursive: true });
        directory = { mode: "create", path: join(parent, `project-${createHash("sha256").update(id).digest("hex")}`) };
      }
      const { id: _id, workspaceId: _workspaceId, ...project } = normalized;
      return this.initialize({ project, directory, creationId:id, useDefaultName, maintenance, requestHash, identity, authorize }, commit);
    });
  }

  async verify(result) {
    const project = result?.id && (await this.store.getProject(result.id));
    const workspace = project && (await this.store.getWorkspace(project.workspaceId));
    const session = project && (await this.store.getProjectChatSession(project.id));
    const logical = session && (await this.store.getLogicalSessionByLegacySessionId(session.id));
    if (!project || !result.directory || result.workspace?.workspaceId !== project.workspaceId
      || workspace?.canonicalRootPath !== result.directory || workspace.status !== "ready"
      || session?.id !== result.projectChat?.sessionId || !logical?.logicalSessionId
      || logical.logicalSessionId !== result.projectChat.logicalSessionId
      || logical.activeBinding?.state !== "active" || logical.activeBinding.boundCwd !== result.directory) {
      throw fail("PROJECT_CREATION_RECEIPT_INCOMPLETE", "Stored Project creation receipt is incomplete or no longer matches live resources; inspect and repair the exact Project before retrying. No resources were modified.");
    }
    if (await realpath(result.directory) !== result.directory || !(await stat(result.directory)).isDirectory()) throw fail("PROJECT_DIRECTORY_CHANGED", "Stored Project directory is unavailable or changed.");
    const repository = (await this.store.getGitRepositoryForWorkspace(project.workspaceId));
    if ((repository?.id ?? null) !== (result.repository?.id ?? null)) throw fail("PROJECT_CREATION_RECEIPT_INCOMPLETE", "Stored repository binding changed.");
    if (repository) {
      const snapshot = await createScopedGitWorkspaceSnapshot(result.directory);
      const binding = await this.store.getProjectGitBinding(project.id);
      const tree = snapshot.worktrees[0];
      if (snapshot.repository.id !== repository.id || tree?.canonicalPath !== result.directory ||
          (binding && (binding.status === "switching" || binding.repositoryId !== repository.id ||
            binding.worktreeId !== tree.worktreeId || binding.branchName !== tree.branchName)))
        throw fail("PROJECT_REPOSITORY_CHANGED", "Actual Git repository or branch no longer matches its binding.");
    }
    const localState = (await this.store.getRuntimeState(`project-local-state:${project.id}`));
    // Legacy successful receipts are not an implicit filesystem migration.
    if (localState) await verifyRepositoryLocalState(localState);
    return result;
  }

  async localState(projectId, { repair = false } = {}) {
    const project = (await this.store.getProject(projectId));
    const workspace = project && (await this.store.getWorkspace(project.workspaceId));
    if (!workspace?.canonicalRootPath || workspace.status !== "ready" || workspace.location?.transport === "ssh") {
      throw fail("PROJECT_DIRECTORY_REQUIRED", "Project requires an available local Workspace.");
    }
    const root = workspace.canonicalRootPath;
    const repository = (await this.store.getGitRepositoryForWorkspace(project.workspaceId));
    if (repository && (await inspectGitWorkspace(root)).repositoryId !== repository.id) throw fail("PROJECT_REPOSITORY_CHANGED", "Repository binding changed.");
    if (!repair) return inspectRepositoryLocalState(root, { scope: "projectShared" });
    if (repository) {
      const binding = await this.store.getProjectGitBinding(projectId);
      if (binding && binding.status!=="ready") throw fail("PROJECT_BINDING_CHANGED","维护分支暂不可用。");
      if (binding) await checkedProjectTree(root,repository.id,binding.branchName,binding.worktreeId);
    }
    const prepared = await ensureRepositoryLocalState(root, { scope: "projectShared" });
    if ((await this.store.getProject(projectId))?.workspaceId !== project.workspaceId
        || (await this.store.getWorkspace(project.workspaceId))?.canonicalRootPath !== root) {
      rollbackRepositoryLocalState(prepared);
      throw fail("PROJECT_DIRECTORY_CHANGED", "Project binding changed during repair.");
    }
    (await this.store.setRuntimeState(`project-local-state:${projectId}`, prepared));

    return { state: prepared.state, scope: prepared.scope, gitStatus: prepared.gitStatus };
  }

  async initialize(input, commit) {
    const {normalized,useDefaultName} = validateProjectDraft(input.project);
    if (normalized.id || normalized.workspaceId) throw fail("PROJECT_INITIALIZATION_INPUT_INVALID", "Use directory binding; preexisting Project/Workspace IDs cannot be supplied to create.");
    for (const agentId of normalized.contributorAgentIds) (await this.store.assertAssignableAgent(agentId, "contributorAgentIds"));
    const agentId = input.agentId ?? normalized.primaryAgentId ?? normalized.contributorAgentIds[0];
    if (!normalized.contributorAgentIds.includes(agentId)) throw fail("AGENT_OUTSIDE_PROJECT", "Project Chat Agent must be a Project contributor.");
    const providerId = this.resolveProviderId(input.providerId);
    if (!providerId) throw fail("PROVIDER_UNSUPPORTED", "A supported Project Chat Provider is required.");
    const directory = input.directory;
    if (!directory || !["create", "bind"].includes(directory.mode) || typeof directory.path !== "string" || !isAbsolute(directory.path)) {
      throw fail("PROJECT_DIRECTORY_REQUIRED", "directory requires mode=create|bind and an absolute local path; create requires an existing parent and a new leaf directory.");
    }
    if (Object.keys(directory).some(key => !["mode", "path"].includes(key))) throw fail("UNKNOWN_FIELD", "Unknown directory field.");
    const git = input.git ?? { mode: "detect" };
    if (!git || !["detect", "none", "init", "clone"].includes(git.mode)
      || Object.keys(git).some(key => !["mode", "url", "branch", "commit"].includes(key))) throw fail("INVALID_GIT_STRATEGY", "git.mode must be detect, none, init, or clone.");
    if (["init", "clone"].includes(git.mode) && directory.mode !== "create") throw fail("INVALID_GIT_STRATEGY", "Git initialization/clone is allowed only in a new directory.");
    if (git.mode !== "clone" && [git.url, git.branch, git.commit].some(value => value !== undefined)) throw fail("INVALID_GIT_STRATEGY", "Git URL/branch/commit apply only to clone.");
    if (git.mode === "clone" && (typeof git.url !== "string" || !git.url.trim() || git.url.startsWith("-"))) throw fail("INVALID_GIT_STRATEGY", "clone requires a Git URL or local repository path.");
    for (const field of ["branch", "commit"]) if (git[field] !== undefined && (typeof git[field] !== "string" || !git[field] || git[field].startsWith("-"))) throw fail("INVALID_GIT_STRATEGY", `Invalid Git ${field}.`);

    let root = directory.mode === "bind" ? await realpath(directory.path)
      : join(await realpath(dirname(directory.path)), basename(directory.path));
    const registeredWorkspace = (await this.store.listWorkspaces()).find(ws => ws.canonicalRootPath === root);
    if (registeredWorkspace && (directory.mode !== "bind" || (!input.maintenance && await this.store.readProjectForWorkspace(registeredWorkspace.workspaceId)))) throw fail("WORKSPACE_ALREADY_BOUND", "Directory's Workspace is already bound, or create would adopt existing resources.");
    let ownedDirectory = null, workspaceId = registeredWorkspace?.workspaceId ?? null, repositoryId = null, project = null;
    let workspaceOwned = false, repositoryOwned = false, localState = null;
    let prepared = null, gitBinding = null, generatedName;
    const entryPath = root;
    const projectId = input.creationId ?? `project:${randomUUID()}`;
    const gitRun = args => this.run("git", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    try {
      if (directory.mode === "create") {
        await mkdir(root); // Exclusive leaf creation; never adopts an existing directory.
        ownedDirectory = await lstat(root, { bigint: true });
      } else if (!(await stat(root)).isDirectory()) throw fail("INVALID_DIRECTORY", "Binding requires an existing directory.");
      if (git.mode === "init") {
        await gitRun(["-C", root, "init"]);
        // No invented README, staging, or commit is needed for an unborn repository.
      } else if (git.mode === "clone") {
        await gitRun(["clone", ...(git.branch ? ["--branch", git.branch] : []), "--", git.url, root]);
        if (git.commit) await gitRun(["-C", root, "checkout", "--detach", git.commit, "--"]);
      }
      let inventory = null;
      try { inventory = await this.snapshot(root); }
      catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        // Only a genuinely non-Git directory permits the non-Git path. An
        // inaccessible/corrupt Git inventory must never silently downgrade.
        const probe = await gitRun(["-C", root, "rev-parse", "--is-inside-work-tree"]).catch(() => null);
        const marker = await lstat(join(root, ".git")).catch(markerError => {
          if (markerError.code === "ENOENT") return null;
          throw markerError;
        });
        if (probe || marker || ["init", "clone"].includes(git.mode)) throw error;
      }
      const currentWorkspace = (await this.store.listWorkspaces()).find(ws => ws.canonicalRootPath === root);
      if (currentWorkspace?.workspaceId !== registeredWorkspace?.workspaceId) throw fail("WORKSPACE_ALREADY_REGISTERED", "Directory was registered during initialization.");
      if (inventory) {
        let tree = inventory.worktrees.find(entry => entry.canonicalPath === root);
        if (!tree || (!tree.isMain && !input.maintenance))
          throw fail("PROJECT_REPOSITORY_ROOT_REQUIRED", "请选择工作树根目录，并为关联工作树指定维护分支。");
        if (git.mode === "none") throw fail("GIT_REPOSITORY_PRESENT", "Directory contains Git; use detect to bind its repository.");
        repositoryId = inventory.repository.id;
        const existingRepository = await this.store.getGitRepository(repositoryId);
        if (input.maintenance) {
          if (directory.mode !== "bind") throw fail("INVALID_GIT_STRATEGY","分支选择需要已存在的仓库。");
          const context = await this.branches.inspect(root, {identity:input.identity, authorizePath:!!input.identity && input.identity.kind!=="local_user"});
          if (context.anchor?.repositoryId !== repositoryId) throw fail("PROJECT_REPOSITORY_CHANGED","Git 仓库已变化。");
          prepared = await this.branches.prepare(context,input.maintenance,input.authorize);
          tree = prepared.tree;
          root = prepared.path;
          workspaceId = prepared.workspace.workspaceId;
          workspaceOwned = prepared.workspaceOwned;
        } else {
          if (existingRepository && existingRepository.workspaceId !== workspaceId)
            throw fail("WORKSPACE_ALREADY_REGISTERED", "Repository is already bound to another Workspace.");
          if (tree.isDetached && git.mode !== "clone") throw fail("PROJECT_BRANCH_MISSING","请选择长期维护分支。");
          repositoryOwned = !existingRepository;
          workspaceOwned = !registeredWorkspace;
          await this.store.upsertGitWorkspaceSnapshot(inventory);
          workspaceId = (await this.store.getGitRepository(repositoryId)).workspaceId;
        }
        gitBinding = {repositoryId, workspaceId, worktreeId:tree.worktreeId, branchName:tree.branchName};
        if (ownedDirectory) await this.store.markProjectInitializationWorkspaceOwned(workspaceId,root);
        if (ownedDirectory) await cleanupArtifactCommitHook(root);
      } else {
        if (input.maintenance) throw fail("PROJECT_GIT_REQUIRED","当前目录没有可用的 Git 仓库。");
        if (registeredWorkspace && (await this.store.getGitRepositoryForWorkspace(workspaceId))) throw fail("PROJECT_REPOSITORY_CHANGED", "Workspace's registered repository is unavailable.");
        if (!registeredWorkspace) {
          workspaceId = `workspace:${randomUUID()}`;
          workspaceOwned = true;
          (await this.store.createWorkspace({ workspaceId, rootPath: root, canonicalRootPath: root,
            kind: ownedDirectory ? "managedLocal" : "linkedLocal",
            ownership: ownedDirectory ? "corptieManaged" : "userManaged", status: "ready" }));
        }
      }
      localState = await ensureRepositoryLocalState(root, { scope: "projectShared" });
      // Keep product notifications until the complete resource set is verified.
      if (useDefaultName || input.useDefaultName) {
        generatedName = directory.mode === "create" && input.creationId ? "Project" : directoryName(entryPath,inventory?.repository);
        normalized.name = generatedName;
      }
      await input.authorize?.();
      project = await this.store.projectTaskCreateProject({ ...normalized, id: projectId, workspaceId }, {gitBinding,generatedName});
      if (input.requestHash) await this.store.setRuntimeState("project-create-input:"+projectId,input.requestHash);
      const opened = await this.discussionService.open({ projectId, agentId, providerId });
      const session = (await this.store.getProjectChatSession(projectId));
      const logical = session && (await this.store.getLogicalSessionByLegacySessionId(session.id));
      if (!session || session.id !== opened.session?.id || session.projectId !== projectId || session.workerSessionId
        || session.sessionKind !== "projectChat" || !logical?.logicalSessionId
        || logical.activeBinding?.state !== "active" || logical.activeBinding?.providerId !== providerId
        || logical.activeBinding?.boundCwd !== root) throw fail("PROJECT_CHAT_INITIALIZATION_INCOMPLETE", "Project Chat must have a persisted logical Session bound to the new Project, Provider and directory.");
      if (await realpath(root) !== root || !(await stat(root)).isDirectory()) throw fail("PROJECT_DIRECTORY_CHANGED", "Project directory changed during initialization.");
      const result = { ...project, workspace: (await this.store.getWorkspace(workspaceId)), directory: root,
        repository: repositoryId ? (await this.store.getGitRepository(repositoryId)) : null,
        projectChat: { sessionId: session.id, logicalSessionId: logical.logicalSessionId, agentId, providerId } };
      (await this.store.setRuntimeState(`project-local-state:${projectId}`, localState));
      await this.verify(result);
      const committed = await commit(result);
      // Notification failure cannot roll back an already audited success.
      try { this.projectService.emit("ProjectChanged", project, "created"); }
      catch (notificationError) {
      if(isWorkspaceOutcomeUnknown(notificationError))throw notificationError; console.warn("[project-initialization] notification failed", projectId, notificationError.code ?? "NOTIFICATION_FAILED"); }
      return committed;
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const cleanupErrors = [];
      const providerCleanup = [];
      // Include Sessions persisted by a launch that threw before returning.
      for (const session of (await this.store.listSessionsByProject(projectId))) {
        if (session.sessionKind !== "projectChat" || session.agentId !== agentId) {
          cleanupErrors.push({ sessionId: session.id, code: "ROLLBACK_CONCURRENT_SESSION" });
          continue;
        }
        try {
          const deleted = await this.deleteSession(session.id);
          if ((await this.store.getProjectChatSession(projectId))?.id === session.id) throw fail("SESSION_CLEANUP_INCOMPLETE", "Project Chat binding is still active after deletion.");
          if (deleted?.providerDeleted === false) providerCleanup.push({ sessionId: session.id, providerId: deleted.providerId, providerErrorCode: deleted.providerErrorCode });
        }
        catch (cleanupError) {
      if(isWorkspaceOutcomeUnknown(cleanupError))throw cleanupError; cleanupErrors.push({ sessionId: session.id, code: cleanupError.code ?? "SESSION_CLEANUP_FAILED" }); }
      }
      if (!cleanupErrors.length) {
        try {
          if (localState) {
            const cleanup = rollbackRepositoryLocalState(localState);
            if (cleanup.retained) (await this.store.setRuntimeState(`project-local-state-recovery:${projectId}`, { directory: root, code: "LOCAL_STATE_ADOPTED" }));
          }
          await this.store.rollbackProjectInitializationResources({projectId,repositoryId,repositoryOwned,workspaceId,workspaceOwned,root});
          if (prepared) await this.branches.release(prepared);
          if (prepared?.published) error.message += " 已发布的分支已保留，请选择已有分支重试。";

          if (ownedDirectory) {
            const current = await lstat(root, { bigint: true });
            if (current.isSymbolicLink() || current.ino !== ownedDirectory.ino || current.dev !== ownedDirectory.dev) throw fail("ROLLBACK_DIRECTORY_CHANGED", "Refusing to remove a replaced directory.");
            // An opened Project Chat or another process can have added user data.
            // Never recursively erase a newly allocated directory on that basis.
            try { await rmdir(root); }
            catch (cleanupError) {
      if(isWorkspaceOutcomeUnknown(cleanupError))throw cleanupError;
              if (cleanupError.code !== "ENOTEMPTY") throw cleanupError;
              (await this.store.setRuntimeState(`project-local-state-recovery:${projectId}`, { directory: root, code: "PROJECT_DIRECTORY_RETAINED" }));
              error.retainedDirectory = root;
              error.message += " The allocated directory was retained for inspection.";
            }
          }
        } catch (cleanupError) {
      if(isWorkspaceOutcomeUnknown(cleanupError))throw cleanupError; cleanupErrors.push({ code: cleanupError.code ?? "RESOURCE_CLEANUP_FAILED" }); }
      }
      if (cleanupErrors.length) {
        const recovery = { projectId, workspaceId, directory: root, ownedDirectory: Boolean(ownedDirectory), cleanupErrors, causeCode: error.code ?? "INITIALIZATION_FAILED" };
        (await this.store.setRuntimeState(`project-initialization-recovery:${projectId}`, recovery));
        throw Object.assign(fail("PROJECT_INITIALIZATION_ROLLBACK_FAILED", "Project creation failed and compensation requires recovery; no success receipt was issued."), { cause: error, ...recovery });
      }
      if (providerCleanup.length) (await this.store.setRuntimeState(`project-initialization-recovery:${projectId}`, {
        projectId, directory: root, localRollbackComplete: true, providerCleanup, causeCode: error.code ?? "INITIALIZATION_FAILED"
      }));
      if (error.localStateRecovery) (await this.store.setRuntimeState(`project-local-state-recovery:${projectId}`, error.localStateRecovery));
      throw error;
    }
  }
}
