import { createGitWorkspaceSnapshot } from "../utils/gitWorktreeInventory.mjs";

// Roots are registered project configuration. All checkout records come from Git.
export class RepositoryWorktreeInventory {
  constructor(loadRepositories, snapshot = createGitWorkspaceSnapshot) {
    this.loadRepositories = loadRepositories;
    this.snapshot = snapshot;
    this.roots = new Map();
    this.entries = new Map();
    this.generation = 0;
  }

  register(id, root) {
    this.roots.set(id, root);
    this.entries.delete(id);
  }

  reset() {
    this.generation++;
    this.roots.clear();
    this.entries.clear();
    this.catalogue = null;
  }

  async initialize() {
    const generation = this.generation;
    this.catalogue ??= this.loadRepositories().then(repositories => {
      if (this.generation !== generation) return;
      for (const repository of repositories) {
        if (!this.roots.has(repository.id) && repository.root) this.register(repository.id, repository.root);
      }
    }).catch(error => {
      if (this.generation === generation) this.catalogue = null;
      throw error;
    });
    await this.catalogue;
  }

  async list(id) {
    if (!this.roots.has(id)) await this.initialize();
    const root = this.roots.get(id);
    if (!root) return [];
    const { snapshot } = await this.read(root, id);
    return snapshot.worktrees.map(row => ({ ...row, inventoryVersion: snapshot.inventoryVersion }));
  }

  read(root, id, { refresh = false, force = false, createSnapshot = this.snapshot, options } = {}) {
    const key = id || root;
    const previous = this.entries.get(key);
    if (previous && !force && (previous.loading || (!refresh && previous.expires > Date.now()))) return previous.promise;
    const entry = { loading: true };
    entry.promise = createSnapshot(root, options).then(snapshot => {
      if (id && snapshot.repository.id !== id) throw Object.assign(new Error("Repository identity changed."), { code: "WORKSPACE_IDENTITY_CHANGED" });
      entry.expires = Date.now() + 1000;
      entry.loading = false;
      if (this.entries.get(key) === entry) {
        this.roots.set(snapshot.repository.id, snapshot.worktrees.find(row => row.isMain)?.path ?? root);
        if (!id) this.entries.set(snapshot.repository.id, entry);
      }
      return { snapshot, byId: new Map(snapshot.worktrees.map(row => [row.worktreeId, row])) };
    }).catch(error => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    });
    this.entries.set(key, entry);
    return entry.promise;
  }

  async availableList(repositoryId) {
    try { return await this.list(repositoryId); }
    catch (error) {
      console.warn("[worktree-inventory]", { operation: "listGitWorktrees", stage: "inspect_repository", repositoryId,
        reason: error.code ?? "GIT_INSPECTION_FAILED", syscall: error.syscall ?? null });
      return [];
    }
  }

  async all() {
    await this.initialize();
    const rows = [];
    for (const id of this.roots.keys()) rows.push(...await this.availableList(id));
    return rows;
  }

  async presentSession(session) {
    const workspace = session?.external?.workspace;
    if (!workspace?.repositoryId || !workspace.id) return session;
    const rows = await this.availableList(workspace.repositoryId);
    const tree = rows.find(row => row.worktreeId === workspace.id);
    const main = rows.find(row => workspace.maintenanceWorktreeId
      ? row.worktreeId === workspace.maintenanceWorktreeId : row.isMain);
    const path = tree?.canonicalPath ?? tree?.path ?? workspace.path;
    return { ...session, external: { ...session.external, cwd: path, workspace: { ...workspace,
      path, projectPath: main?.path ?? workspace.projectPath, availability: tree?.availability ?? "missing",
      branchName: tree?.branchName ?? null, headOid: tree?.headOid ?? null } } };
  }

  async sessionHistory(context) {
    if (!context) return null;
    const { logicalSession, bindings } = context;
    const workspaces = logicalSession.repositoryId ? await this.list(logicalSession.repositoryId) : [];
    const byId = new Map(workspaces.map(row => [row.worktreeId, row]));
    const history = await Promise.all(bindings.map(async binding => {
      const tree = binding.worktreeId && (byId.get(binding.worktreeId) ?? await this.get(binding.worktreeId, binding.repositoryId));
      return { bindingId: binding.bindingId, providerId: binding.providerId, providerThreadId: binding.providerThreadId,
        state: binding.state, readOnly: binding.state !== "active", boundCwd: binding.boundCwd, worktreeId: binding.worktreeId,
        repositoryId: tree?.repositoryId ?? binding.repositoryId ?? null, branchName: tree?.branchName ?? null,
        headOid: tree?.headOid ?? null, availability: tree?.availability ?? null, createdAt: binding.createdAt, updatedAt: binding.updatedAt };
    }));
    return { logicalSession, workspaces, history };
  }

  async get(worktreeId, repositoryId, { fresh = false } = {}) {
    if (repositoryId) {
      if (!this.roots.has(repositoryId)) await this.initialize();
      const root = this.roots.get(repositoryId);
      if (!root) return null;
      const inventory = await this.read(root, repositoryId, { refresh: fresh });
      const row = inventory.byId.get(worktreeId);
      return row ? { ...row, inventoryVersion: inventory.snapshot.inventoryVersion } : null;
    }
    await this.initialize();
    for (const [id, entry] of this.entries) {
      if (entry.loading || !this.roots.has(id) || entry.expires <= Date.now()) continue;
      const inventory = await entry.promise;
      const hit = inventory.byId.get(worktreeId);
      if (hit) return { ...hit, inventoryVersion: inventory.snapshot.inventoryVersion };
    }
    for (const id of this.roots.keys()) {
      const rows = await this.availableList(id);
      const row = rows.find(candidate => candidate.worktreeId === worktreeId);
      if (row) return row;
    }
    return null;
  }
}
