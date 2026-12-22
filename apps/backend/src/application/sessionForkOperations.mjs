import { availableShortWorktreePath } from "../utils/createGitWorktree.mjs";
import {isWorkspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createScopedGitWorkspaceSnapshot as readScopedWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { SessionForkService } from "./sessionForkService.mjs";

// Composition of TaskSession and assistant-chat forks with the same source binding
// validation and workspace inventory contract.
export function createSessionForkOperations({
  store, layout, agentProviderRegistry, sessionApplicationService,
  projectSessionStartApplicationService, chatResourceService, collaborationCore,
  createSessionThroughApplication, emitEvent, createForkWorktree,
  cleanupArtifactCommitHook, createScopedGitWorkspaceSnapshot = readScopedWorkspace
}) {
const sessionForkService = new SessionForkService({
  store, registry: agentProviderRegistry, sessionService: sessionApplicationService,
  startProjectSession: (command, authorizeFork) => projectSessionStartApplicationService.start(command, authorizeFork),
  onWorkerPublished: ready => projectSessionStartApplicationService.notifyPublishedStartup(ready),
  copyMetadata: (...args) => chatResourceService.copyForkMetadata(...args),
  createChat: async ({ source, input }) => {
    const logical = await store.getLogicalSessionByLegacySessionId(source.session.id);
    const workspace = logical?.repositoryId ? await prepareConversationForkWorkspace(source, `chat:${input.requestId}`) : null;
    let session;
    try {
      session = await createSessionThroughApplication(source.reference.providerId, {
        title: input.title, cwd: workspace?.path ?? source.session.external?.cwd,
        sessionKind: "assistantChat", model: source.session.external?.currentModel,
        reasoningLevel: source.session.external?.currentReasoningLevel,
        ...(source.scope?.sandbox && { sandbox: source.scope.sandbox }),
        ...(source.scope?.approvalPolicy && { approvalPolicy: source.scope.approvalPolicy }),
        ...(workspace ? { runtimeWorkspaceRoots: [workspace.path] } : {})
      }, { source: "conversation-fork", actorId: source.session.agentId,
        sessionKind: "assistantChat", forkSource: source, forkRequestId: input.requestId });
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (typeof workspace?.rollback === "function") {
        try { await workspace.rollback(); }
        catch (cleanupError) { error.cleanupError = cleanupError.message; }
      }
      throw error;
    }
    await collaborationCore.bindSession({ agentId: source.session.agentId, sessionId: session.id });
    return session;
  },
  onChanged: (type, payload) => emitEvent(type, payload)
});

async function prepareConversationForkWorkspace(source, targetId) {
  const logical = await store.getLogicalSessionByLegacySessionId(source.session.id);
  const sourcePath = logical?.activeBinding?.boundCwd;
  if (!logical?.repositoryId || !sourcePath || logical.activeBinding.bindingId !== source.reference.bindingId) {
    throw Object.assign(new Error("源会话没有有效的 Git Worktree 绑定。"), { code: "FORK_WORKSPACE_UNAVAILABLE" });
  }
  const suffix = createHash("sha256").update(targetId).digest("hex").slice(0, 24);
  const directory = resolve((typeof layout === "function" ? layout() : layout).worktreesDirectory, logical.repositoryId.split(":").at(-1));
  const targetPath = await availableShortWorktreePath(directory, "fk", targetId);
  const created = await createForkWorktree({ sourcePath, targetPath, branchName: `fork/${suffix}` });
  try {
    const snapshot = await createScopedGitWorkspaceSnapshot(targetPath);
    if (snapshot.repository.id !== logical.repositoryId) throw new Error("Fork Repository identity changed.");
    await store.upsertGitWorkspaceSnapshot(snapshot);
    const worktree = snapshot.worktrees.find(row => resolve(row.canonicalPath || row.path) === targetPath);
    if (!worktree || worktree.worktreeId === logical.activeWorkspaceId || resolve(sourcePath) === targetPath) {
      throw Object.assign(new Error("分支工作树未隔离。"), { code: "FORK_WORKSPACE_UNAVAILABLE" });
    }
    await cleanupArtifactCommitHook(targetPath);
    return { ...created, worktreeId: worktree.worktreeId, reused: false };
  } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
    if (typeof created.rollback === "function") {
      try { await created.rollback(); }
      catch (cleanupError) { error.cleanupError = cleanupError.message; }
    }
    throw error;
  }
}
  return { sessionForkService, prepareConversationForkWorkspace };
}
