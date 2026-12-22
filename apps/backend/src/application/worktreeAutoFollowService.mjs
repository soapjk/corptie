import { assertGitBindingCurrent, sameGitBinding, sourceGitBinding } from "../runtime/projectGitTarget.mjs";

const STATE_KEY = "worktree:auto-follow:v1";
const sameScope = (left, right) => (left?.rootWorkerSessionId ?? null) === (right?.rootWorkerSessionId ?? null)
  && (left?.action ?? null) === (right?.action ?? null);
function presentState(entry) {
  return { enabled: entry?.enabled === true, status: entry?.status ?? "off", reason: entry?.reason ?? null, jobId: entry?.jobId ?? null };
}
const ACTIVE = new Set(["awaiting_confirmation", "queued", "running", "paused", "replanning", "cancellation_requested"]);

// A durable, explicitly opted-in project capability. Never depends on a
// Provider, an open card, or a device being online. Reuses integration jobs.
export class WorktreeAutoFollowService {
  constructor({ store, readDetail, jobs, readHead, onEvent = () => {}, intervalMs = 30_000 }) {
    Object.assign(this, { store, readDetail, jobs, readHead, onEvent, intervalMs });
    this.readDetail=async id=>{
      const detail=await readDetail(id),h=detail.worktree?.hierarchy;
      if(h?.role!=="child") return detail;
      return {...detail,mainWorktreeId:h.comparison.worktreeId,mainBranch:h.comparison.branchName,
        worktree:{...detail.worktree,behindMain:h.comparison.behind},
        taskScope:{version:1,rootWorkerSessionId:h.parentWorkerSessionId ?? h.rootWorkerSessionId,action:"sync_children",expectedHierarchyRevision:h.hierarchyRevision,expectedBindingRevision:h.bindingRevision,acceptanceReceiptId:null}};
    };
    this.timer = null;
    this.running = null;
    this.started = false;
    this.stopping = false;
    this.signatures = new Map();
  }
  async entries() { return await this.store.getRuntimeState(STATE_KEY) ?? {}; }
  async state(worktreeId) {
    return presentState((await this.entries())[worktreeId]);
  }
  async authorizes(job) {
    if (this.stopping || !job.details?.automaticFollow) return false;
    if (!await this.store.authorizeWorktreeAutoFollow(job)) return false;
    const entry = (await this.entries())[job.details.automaticFollow.worktreeId];
    if (!entry?.enabled || entry.revision !== job.details.automaticFollow.revision
      || !sameGitBinding(entry.projectGitBinding, job.details.plan?.projectGitBinding)) return false;
    await assertGitBindingCurrent(this.store, entry.projectGitBinding);
    return !this.stopping;
  }
  async save(id, changes, revision) {
    const result = await this.store.changeWorktreeAutoFollow(id, revision, changes, false);
    if (result.changed) this.notify(id, result.entry);
  }
  notify(id, entry) {
    this.onEvent("WorktreeAutoFollowChanged", { sessionId: entry.sessionId, worktreeId: id, autoFollow: presentState(entry) });
  }
  async set(sessionId, input) {
    if (typeof input?.enabled !== "boolean" || typeof input?.expectedWorktreeId !== "string") {
      throw Object.assign(new Error("A boolean and the displayed Worktree identity are required."), { code: "INVALID_AUTO_FOLLOW", statusCode: 400 });
    }
    const detail = await this.readDetail(sessionId);
    const tree = detail.worktree;
    if (!detail.attached || !tree || tree.isMain || tree.worktreeId === detail.mainWorktreeId || tree.worktreeId !== input.expectedWorktreeId
        || (input.enabled && (!detail.mainWorktreeId || !tree.branchName || !detail.mainBranch))) {
      throw Object.assign(new Error("The current Worktree binding changed or cannot follow main."), { code: "WORKTREE_STATE_CHANGED", statusCode: 409 });
    }
    const entries = await this.entries();
    const previous = entries[tree.worktreeId];
    const binding = input.enabled && await sourceGitBinding(this.store, detail.repositoryId, [tree.worktreeId],
      detail.projectId, detail.projectGitBinding);
    if (binding && !detail.taskScope && (binding.worktreeId !== detail.mainWorktreeId || binding.branchName !== detail.mainBranch)) {
      throw Object.assign(new Error("项目维护目标已变更，请刷新后重试。"), { code: "WORKTREE_STATE_CHANGED", statusCode: 409 });
    }
    if (previous?.enabled === input.enabled && previous.sessionId === sessionId && previous.mainWorktreeId===detail.mainWorktreeId
      && sameScope(previous.taskScope,detail.taskScope) && sameGitBinding(previous.projectGitBinding, binding)) return presentState(previous);
    let previousJobId = previous?.jobId ?? null;
    if (input.enabled && previousJobId) {
      let previousJob;
      try { previousJob = await this.jobs.get(previousJobId); }
      catch (error) { if (error.code !== "INTEGRATION_JOB_NOT_FOUND") throw error; }
      if (!previousJob || ["canceled", "cancelled", "failed"].includes(previousJob.status)) previousJobId = null;
    }
    const next = { sessionId, repositoryId: detail.repositoryId, worktreeId: tree.worktreeId,
      ...(binding ? { projectGitBinding: binding } : {}),
      ...(detail.projectId ? { projectId: detail.projectId } : {}),
      mainWorktreeId: detail.mainWorktreeId, sourceBranch: tree.branchName, targetBranch: detail.mainBranch,
      ...(detail.taskScope ? {taskScope:detail.taskScope} : {}),
      enabled: input.enabled, revision: (previous?.revision ?? 0) + 1,
      status: input.enabled ? "waiting" : "off", reason: null, jobId: previousJobId };
    const result = await this.store.changeWorktreeAutoFollow(tree.worktreeId, previous ?? null, next, true);
    if (result.conflict) throw Object.assign(new Error("Worktree preference changed"), {code:"WORKTREE_STATE_CHANGED", statusCode:409});
    this.signatures.delete(tree.worktreeId);
    this.notify(tree.worktreeId, next);
    if (this.started) this.schedule(0);
    return presentState(next);
  }
  start() { this.stopping = false; this.started = true; this.schedule(0); }
  stop() { this.stopping = true; this.started = false; clearTimeout(this.timer); this.timer = null; }
  schedule(delay = this.intervalMs) {
    if (!this.started) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      try { await this.tick(); }
      catch (error) { if (!this.stopping) console.warn("[worktree-auto-follow] Check deferred:", error.code ?? "STORE_UNAVAILABLE"); }
      finally { this.schedule(); }
    }, delay);
    this.timer.unref?.();
  }
  tick() {
    if (this.running) return this.running;
    this.running = this.run().finally(() => { this.running = null; });
    return this.running;
  }
  async run() {
    // No Git commands at all when every preference is off. Checks are serial
    // and bounded to opted-in Worktrees; no new filesystem watcher.
    for (const [id, entry] of Object.entries(await this.entries())) {
      if (this.stopping) break;
      if (!entry.enabled) continue;
      try { await this.check(id, entry); }
      catch (error) { await this.save(id, { status: "waiting", reason: error.code ?? "AUTO_FOLLOW_CHECK_FAILED" }, entry.revision); }
    }
  }
  async current(id, entry) {
    const now = (await this.entries())[id];
    return !this.stopping && now?.enabled === true && now.revision === entry.revision;
  }
  async readJob(id) {
    try { return await this.jobs.get(id); }
    catch (error) {
      if (error.code !== "INTEGRATION_JOB_NOT_FOUND") throw error;
      return null;
    }
  }
  async check(id, entry) {
    if (!await this.current(id, entry)) return;
    if (entry.status === "paused" && entry.reason === "AUTO_FOLLOW_NEEDS_ATTENTION" && !entry.jobId) return;
    let jobRetired = false;
    if (entry.jobId) {
      const job = await this.readJob(entry.jobId);
      jobRetired = !job;
      if (job?.status === "awaiting_confirmation") {
        // A restart interrupted our own draft. Discard that unexecuted plan
        // and regenerate from fresh Git state; never auto-confirm a stale one.
        if (job.automaticFollow?.worktreeId !== id || job.automaticFollow?.revision !== entry.revision) {
          await this.save(id, { status: "paused", reason: "AUTO_FOLLOW_NEEDS_ATTENTION" }, entry.revision); return;
        }
        await this.jobs.cancel(job.id);
      } else if (job) {
        const rebound = job.status === "canceled" && job.audit?.at(-1)?.event === "project_binding_changed"
          && job.automaticFollow?.worktreeId === id && job.automaticFollow.revision === entry.revision;
        if (!rebound && ["paused", "failed", "canceled", "cancelled"].includes(job.status)) {
          await this.save(id, { status: "paused", reason: "AUTO_FOLLOW_NEEDS_ATTENTION" }, entry.revision);
          return; // Explicit manual recovery, never retry a conflict automatically.
        }
        if (ACTIVE.has(job.status)) {
          await this.save(id, { status: "running", reason: null }, entry.revision);
          return;
        }
      }
      if (!jobRetired) await this.save(id, { jobId: null }, entry.revision);
      this.signatures.delete(id);
    }
    // Verify the route before using cached tips. A rebind can change the
    // target, but must never transfer opt-in to another source or project.
    const { logical, session } = await this.store.getSessionReferenceData(entry.sessionId) ?? {};
    if (!logical || logical.activeWorkspaceId !== id || logical.repositoryId !== entry.repositoryId
        || !logical.activeBinding?.boundCwd || !session || session.archived) {
      await this.save(id, { status: "paused", reason: "WORKTREE_BINDING_CHANGED" }, entry.revision); return;
    }
    const task = session.workerSessionId ? await this.store.getWorkerSession(session.workerSessionId) : null;
    if (task?.deletion_status || task?.archived || task?.lifecycle_state === "done"
        || session.workerSessionId && (!task || task.id!==logical.logicalSessionId || task.legacy_session_id!==session.id
          || task.project_id!==session.projectId || entry.taskScope && task.parent_logical_session_id!==entry.taskScope.rootWorkerSessionId)) {
      await this.save(id, { status: "paused", reason: "SESSION_UNAVAILABLE" }, entry.revision); return;
    }
    const projectId = task?.project_id ?? session.projectId ?? logical.projectId;
    if (entry.projectId && entry.projectId !== projectId) {
      await this.save(id, { status: "paused", reason: "WORKTREE_BINDING_CHANGED" }, entry.revision); return;
    }
    const binding = await sourceGitBinding(this.store, entry.repositoryId, [id], projectId);
    // The opt-in belongs to this task and Project. Only a verified Project
    // revision can retarget it. Child Worktrees still follow their parent.
    if (!sameGitBinding(entry.projectGitBinding, binding)) {
      const detail = await this.readDetail(entry.sessionId);
      const targetId = entry.taskScope ? entry.mainWorktreeId : binding?.worktreeId;
      const branch = entry.taskScope ? entry.targetBranch : binding?.branchName;
      if (!binding || binding.projectId !== projectId || detail.projectId !== projectId
        || entry.projectGitBinding && entry.projectGitBinding.projectId !== projectId
        || detail.repositoryId !== entry.repositoryId || detail.worktree?.worktreeId !== id
        || detail.worktree.branchName !== entry.sourceBranch || !sameScope(detail.taskScope, entry.taskScope)
        || detail.mainWorktreeId !== targetId || detail.mainBranch !== branch || id === targetId) {
        await this.save(id, { status: "paused", reason: "WORKTREE_BINDING_CHANGED" }, entry.revision); return;
      }
      await assertGitBindingCurrent(this.store, binding);
      const next = { ...entry, projectId, projectGitBinding: binding, mainWorktreeId: targetId, targetBranch: branch,
        revision: entry.revision + 1, status: "waiting", reason: null, jobId: null };
      const changed = await this.store.changeWorktreeAutoFollow(id, entry.revision, next, false);
      if (!changed.changed) return;
      this.signatures.delete(id);
      this.notify(id, next);
      entry = next;
    }
    const main = await this.store.getGitWorktree(entry.mainWorktreeId, entry.repositoryId);
    const source = await this.store.getGitWorktree(id, entry.repositoryId);
    if (!main || !source || main.branchName !== entry.targetBranch || source.branchName !== entry.sourceBranch) {
      await this.save(id, { status: "paused", reason: "WORKTREE_BINDING_CHANGED" }, entry.revision); return;
    }
    const signature = `${await this.readHead(main.path)}:${await this.readHead(source.path)}`;
    if (!await this.current(id, entry)) return;
    if (this.signatures.get(id) === signature && (await this.state(id)).status === "aligned") return;
    const detail = await this.readDetail(entry.sessionId);
    if (!await this.current(id, entry)) return;
    if(!sameScope(detail.taskScope,entry.taskScope)) {await this.save(id, {status:"paused",reason:"TASK_DELIVERY_BINDING_CHANGED"}, entry.revision);return;}
    if (detail.repositoryId !== entry.repositoryId || detail.worktree?.worktreeId !== id
        || detail.mainWorktreeId !== entry.mainWorktreeId || detail.mainBranch !== entry.targetBranch
        || detail.worktree.branchName !== entry.sourceBranch) {
      await this.save(id, { status: "paused", reason: "WORKTREE_BINDING_CHANGED" }, entry.revision); return;
    }
    const involvedJobs = async () => {
      const groups = await Promise.all([id, entry.mainWorktreeId].map(treeId =>
        this.store.listWorktreeIntegrationJobsForWorktree(entry.repositoryId, treeId)));
      return [...new Map(groups.flat().map(job => [job.id, job])).values()];
    };
    let other = (await involvedJobs()).find(job => ACTIVE.has(job.status));
    if (other?.status === "awaiting_confirmation"
        && other.details?.automaticFollow?.worktreeId === id
        && other.details.automaticFollow.revision === entry.revision) {
      await this.jobs.cancel(other.id);
      other = (await involvedJobs()).find(job => ACTIVE.has(job.status));
    }
    if (detail.blockedReason || other) {
      await this.save(id, { status: "waiting", reason: detail.blockedReason ?? "INTEGRATION_JOB_ACTIVE" }, entry.revision); return;
    }
    if (detail.worktree.behindMain === 0) {
      this.signatures.set(id, signature);
      await this.save(id, { status: "aligned", reason: null, jobId: null }, entry.revision); return;
    }
    if (!(detail.worktree.behindMain > 0)) {
      await this.save(id, { status: "waiting", reason: "WORKTREE_UNAVAILABLE" }, entry.revision); return;
    }
    if (jobRetired) {
      await this.save(id, { status: "paused", reason: "AUTO_FOLLOW_NEEDS_ATTENTION", jobId: null }, entry.revision);
      return;
    }
    let draft;
    try {
      draft = await this.jobs.preflight(entry.repositoryId, {
        ...(binding ? { projectId: binding.projectId, projectGitBinding: binding } : {}),
        operationType: "one_way_sync", sourceWorktreeIds: [id], targetWorktreeId: entry.mainWorktreeId,
        ...(detail.taskScope ? {taskScope:detail.taskScope,syncStrategy:"auto"} : {}),
        automaticFollow: { worktreeId: id, revision: entry.revision }
      });
      if (await this.current(id, entry)) await this.save(id, { jobId: draft.id }, entry.revision);
      if (!await this.current(id, entry) || draft.plan.blockingRisks.length) {
        await this.jobs.cancel(draft.id);
        if ((await this.entries())[id]?.jobId === draft.id) await this.save(id, { jobId: null }, entry.revision);
        if (await this.current(id, entry)) await this.save(id, { status: "waiting", reason: "WORKTREE_STATE_CHANGED", jobId: null }, entry.revision);
        return;
      }
      // The persisted opt-in authorizes synchronization of these exact trees.
      // Dirty files use the shared snapshot/autostash path; recheck the route.
      const fresh = await this.readDetail(entry.sessionId);
      if (!await this.current(id, entry) || fresh.blockedReason || fresh.worktree?.worktreeId !== id
          || fresh.mainWorktreeId !== entry.mainWorktreeId || fresh.mainBranch !== entry.targetBranch
          || fresh.worktree.branchName !== entry.sourceBranch || !sameScope(fresh.taskScope, entry.taskScope)) {
        await this.jobs.cancel(draft.id);
        if ((await this.entries())[id]?.jobId === draft.id) await this.save(id, { jobId: null }, entry.revision);
        if (await this.current(id, entry)) await this.save(id, { jobId: null }, entry.revision);
        return;
      }
      await assertGitBindingCurrent(this.store, binding);
      const job = await this.jobs.confirm(draft.id, { confirmed: true, planFingerprint: draft.planFingerprint,
        commitProtectionDecisions: [], automaticFollow: { worktreeId: id, revision: entry.revision } });
      if (job.status === "awaiting_confirmation") {
        await this.jobs.cancel(draft.id);
        await this.save(id, { status: "waiting", reason: "WORKTREE_STATE_CHANGED", jobId: null }, entry.revision); return;
      }
      await this.save(id, { status: "running", reason: null, jobId: job.id }, entry.revision);
    } catch (error) {
      if (draft && (await this.readJob(draft.id))?.status === "awaiting_confirmation") {
        await this.jobs.cancel(draft.id);
        await this.save(id, { jobId: null }, entry.revision);
      }
      throw error;
    }
  }
}
