import { SessionCapabilityRepository } from "./repositories/sessionCapabilityRepository.mjs";
import { RuntimeStateRepository } from "./repositories/runtimeStateRepository.mjs";
import { SessionAssociationRepository } from "./repositories/sessionAssociationRepository.mjs";
import { AssociationAuditRepository } from "./repositories/associationAuditRepository.mjs";
import { SessionMutationRepository } from "./repositories/sessionMutationRepository.mjs";
import { SessionReadRepository } from "./repositories/sessionReadRepository.mjs";
import { ProjectCodeReceiptRepository } from "./repositories/projectCodeReceiptRepository.mjs";
import { StateSyncRepository } from "./repositories/stateSyncRepository.mjs";
import { RoleRepository } from "./repositories/roleRepository.mjs";
import { TaskRepository as WorkerSessionRepository } from "./repositories/taskRepository.mjs";
import { TaskHierarchyRepository as WorkerSessionHierarchyRepository } from "./repositories/taskHierarchyRepository.mjs";
import { TaskCompletionRepository as WorkerSessionCompletionRepository } from "./repositories/taskCompletionRepository.mjs";
import { TaskDeletionRepository as WorkerSessionDeletionRepository } from "./repositories/taskDeletionRepository.mjs";
import { ProjectRepository } from "./repositories/projectRepository.mjs";
import { TimelineMutationRepository } from "./repositories/timelineMutationRepository.mjs";
import { SessionEventRepository } from "./repositories/sessionEventRepository.mjs";
import { SessionContextRepository } from "./repositories/sessionContextRepository.mjs";
import { TimelineReadRepository } from "./repositories/timelineReadRepository.mjs";
import { LegacyHistoryRepository } from "./repositories/legacyHistoryRepository.mjs";
import { SessionRouteRepository } from "./repositories/sessionRouteRepository.mjs";
import { SessionOwnershipRepository } from "./repositories/sessionOwnershipRepository.mjs";
import { WorkspaceTransitionRepository } from "./repositories/workspaceTransitionRepository.mjs";
import { SessionRecoveryRepository } from "./repositories/sessionRecoveryRepository.mjs";
import { MessageDeliveryRepository } from "./repositories/messageDeliveryRepository.mjs";
import { SessionToolCatalogRepository } from "./repositories/sessionToolCatalogRepository.mjs";
import { RepositoryIntegrationRepository } from "./repositories/repositoryIntegrationRepository.mjs";
import { WorkspaceRepository } from "./repositories/workspaceRepository.mjs";
import { CollaborationDirectoryRepository } from "./repositories/collaborationDirectoryRepository.mjs";
import { HubRepository } from "./repositories/hubRepository.mjs";
import { MemorySkillRepository } from "./repositories/memorySkillRepository.mjs";
import { ProviderEventRepository } from "./repositories/providerEventRepository.mjs";
import { SkillRegistryRepository } from "./repositories/skillRegistryRepository.mjs";
import { AgentWorkQueueRepository } from "./repositories/agentWorkQueueRepository.mjs";
import { ArtifactRepository } from "./repositories/artifactRepository.mjs";
import { AutomationRepository } from "./repositories/automationRepository.mjs";
import { FeishuRepository } from "./repositories/feishuRepository.mjs";
import { toRawStatus } from "./storedSessionInput.mjs";
import { sessionProjectionSelectSQL, sessionPresentationTitle } from "./storedSessionProjection.mjs";

// Constructs repository instances only. No Store object, database lifecycle, or methods are copied.
// ports are live callbacks; bound retains the existing captured-callback behavior of older repositories.
export function createStoreRepositories({ getDatabase, getSshWorkspaces, environmentName, ports, bound }) {
    const sessionCapabilityRepository = new SessionCapabilityRepository({
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      getSession: (...args) => ports.getSession(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
    });
    const runtimeStateRepository = new RuntimeStateRepository({
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
    });
    const sessionAssociationRepository = new SessionAssociationRepository({
      notifyTimelineDirty: (...args) => ports.notifyTimelineDirty(...args),
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      getSession: (...args) => ports.getSession(...args),
      getWorkerSession: (...args) => ports.getWorkerSession(...args),
      getProject: (...args) => ports.getProject(...args),
      getAgent: (...args) => ports.getAgent(...args),
      getRepositoryIntegrationRun: (...args) => ports.getRepositoryIntegrationRun(...args),
      getProjectChatSession: (...args) => ports.getProjectChatSession(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
    });
    const associationAuditRepository = new AssociationAuditRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      listProjects: (...args) => ports.listProjects(...args),
      getWorkspace: (...args) => ports.getWorkspace(...args),
      getAgent: (...args) => ports.getAgent(...args),
      listWorkerSessions: (...args) => ports.listWorkerSessions(...args),
      getProject: (...args) => ports.getProject(...args),
    });
    const sessionMutationRepository = new SessionMutationRepository({
      notifyTimelineDirty: (...args) => ports.notifyTimelineDirty(...args),
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getSession: (...args) => ports.getSession(...args),
      listSessions: (...args) => ports.listSessions(...args),
      ensureSessionLog: (...args) => ports.ensureSessionLog(...args),
      assertSessionAssociation: (...args) => ports.assertSessionAssociation(...args),
      getLogicalSessionByLegacySessionId: (...args) => ports.getLogicalSessionByLegacySessionId(...args),
      getLogicalSession: (...args) => ports.getLogicalSession(...args),
    });
    const sessionReadRepository = new SessionReadRepository({
      getItems: (...args) => ports.getItems(...args),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args)
    });
    const projectCodeReceiptRepository = new ProjectCodeReceiptRepository({
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
    });
    const stateSyncRepository = new StateSyncRepository({
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
    });
    const agentRepository = new RoleRepository({
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getDatabase: () => getDatabase(),
      environmentName,
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      getRegistrySkill: (...args) => ports.getRegistrySkill(...args),
      listRegistrySkillIdsForAgent: (...args) => ports.listRegistrySkillIdsForAgent(...args),
      recordSkillRuntimeEvent: (...args) => ports.recordSkillRuntimeEvent(...args),
    });
    const workerSessionHierarchyRepository = new WorkerSessionHierarchyRepository({
      listGitWorktrees: (...args) => ports.listGitWorktrees(...args),
      getDatabase, selectOne: (...args) => ports.selectOne(...args), selectAll: (...args) => ports.selectAll(...args),
      getWorkerSession: (...args) => ports.getWorkerSession(...args), getProject: (...args) => ports.getProject(...args),
      getWorkerSessionWorkspaceContext: (...args) => workerSessionRepository.getWorkerSessionWorkspaceContext(...args), scheduleSave: (...args) => ports.scheduleSave(...args)
    });
    const workerSessionRepository = new WorkerSessionRepository({
      hierarchy: workerSessionHierarchyRepository,
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      getProject: (...args) => ports.getProject(...args),
      getWorkspace: (...args) => ports.getWorkspace(...args),
      getGitRepositoryForWorkspace: (...args) => ports.getGitRepositoryForWorkspace(...args),
      hasPendingScheduledWakeForWorkerSession: (...args) => ports.hasPendingScheduledWakeForWorkerSession(...args),
      recordRejectedWorkerSessionCompletionBypass: (...args) => ports.recordRejectedWorkerSessionCompletionBypass(...args),
      getSession: (...args) => ports.getSession(...args),
      getSessionEvent: (...args) => ports.getSessionEvent(...args),
      assertAssignableAgent: (...args) => ports.assertAssignableAgent(...args),
    });
    const workerSessionCompletionRepository = new WorkerSessionCompletionRepository({
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getWorkerSession: (...args) => ports.getWorkerSession(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args)
    });
    const workerSessionDeletionRepository = new WorkerSessionDeletionRepository({
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getWorkerSession: (...args) => ports.getWorkerSession(...args)
    });
    const projectRepository = new ProjectRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      assertAssignableAgent: (...args) => ports.assertAssignableAgent(...args),
      getWorkspace: (...args) => ports.getWorkspace(...args),
      createWorkspace: (...args) => ports.createWorkspace(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      listWorkerSessionsByProject: (...args) => ports.listWorkerSessionsByProject(...args)
    });
    const timelineMutationRepository = new TimelineMutationRepository({
      runInTransaction: operation => ports.runInTransaction(operation),
      getDatabase: () => getDatabase(),
      normalizedSessionIdFilter,
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      getSession: (...args) => ports.getSession(...args),
      getSessionItem: (...args) => ports.getSessionItem(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      notifyTimelineDirty: (...args) => ports.notifyTimelineDirty(...args)
    });
    const sessionEventRepository = new SessionEventRepository({
      getDatabase: () => getDatabase(),
      normalizedSessionIdFilter,
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      getSession: (...args) => ports.getSession(...args)
    });
    const sessionContextRepository = new SessionContextRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args)
    });
    const timelineReadRepository = new TimelineReadRepository({
      getDatabase,
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      getSession: (...args) => ports.getSession(...args)
    });
    const legacyHistoryRepository = new LegacyHistoryRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      rowToSession: (...args) => ports.rowToSession(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getSession: (...args) => ports.getSession(...args),
      upsertTimelineItemProjection: (...args) => ports.upsertTimelineItemProjection(...args),
      upsertSessionTurn: (...args) => ports.upsertSessionTurn(...args),
      notifyTimelineDirty: (...args) => ports.notifyTimelineDirty(...args)
    });
    const sessionOwnershipRepository = new SessionOwnershipRepository({
      getDatabase,
      nextTopSortOrder: () => sessionMutationRepository.nextTopSortOrder(),
      hierarchySummaries: ids => workerSessionHierarchyRepository.hierarchySummaries(ids),
      ensureSessionLog: (...args) => ports.ensureSessionLog(...args),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args)
    });
    const sessionRouteRepository = new SessionRouteRepository({
      getDatabase: () => getDatabase(),
      sessionProjectionSelectSQL,
      sessionPresentationTitle,
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      getSession: (...args) => ports.getSession(...args),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getGitWorktree: (...args) => ports.getGitWorktree(...args),
      getWorkerSession: (...args) => ports.getWorkerSession(...args)
    });
    const workspaceTransitionRepository = new WorkspaceTransitionRepository({
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getDatabase: () => getDatabase(),
      toRawStatus,
      getLogicalSession: (...args) => ports.getLogicalSession(...args),
      assertLogicalProjectSessionBinding: (...args) => ports.assertLogicalProjectSessionBinding(...args),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      getProviderThreadBinding: (...args) => ports.getProviderThreadBinding(...args),
      getSessionToolCatalogMaterialization: (...args) => ports.getSessionToolCatalogMaterialization(...args),
      insertAppliedSessionToolCatalogMaterialization: (...args) => ports.insertAppliedSessionToolCatalogMaterialization(...args),
      assertLogicalSessionRoute: (...args) => ports.assertLogicalSessionRoute(...args),
      selectAll: (...args) => ports.selectAll(...args)
    });
    const sessionRecoveryRepository = new SessionRecoveryRepository({
      getDatabase: () => getDatabase(),
      selectOne: (...args) => ports.selectOne(...args),
      selectAll: (...args) => ports.selectAll(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getLogicalSession: (...args) => ports.getLogicalSession(...args),
      getSession: (...args) => ports.getSession(...args),
      assertLogicalSessionRoute: (...args) => ports.assertLogicalSessionRoute(...args),
      assertLogicalProjectSessionBinding: (...args) => ports.assertLogicalProjectSessionBinding(...args),
      getSessionToolCatalogMaterialization: (...args) => ports.getSessionToolCatalogMaterialization(...args),
      listArtifactReferences: (...args) => ports.listArtifactReferences(...args),
      listSessionContextReferences: (...args) => ports.listSessionContextReferences(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      insertAppliedSessionToolCatalogMaterialization: (...args) => ports.insertAppliedSessionToolCatalogMaterialization(...args)
    });
    const messageDeliveryRepository = new MessageDeliveryRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args),
      notifyTimelineDirty: (...args) => ports.notifyTimelineDirty(...args)
    });
    const sessionToolCatalogRepository = new SessionToolCatalogRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args)
    });
    const repositoryIntegrationRepository = new RepositoryIntegrationRepository({
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      runInTransaction: (...args) => ports.runInTransaction(...args)
    });
    const workspaceRepository = new WorkspaceRepository({
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getDatabase: () => getDatabase(),
      selectAll: (...args) => ports.selectAll(...args),
      selectOne: (...args) => ports.selectOne(...args),
      scheduleSave: (...args) => ports.scheduleSave(...args),
      getSshWorkspaces: () => getSshWorkspaces()
    });
    const collaborationDirectoryRepository = new CollaborationDirectoryRepository({
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave
    });
    const hubRepository = new HubRepository({
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave
    });
    const memorySkillRepository = new MemorySkillRepository({
      afterCommit: callback => ports.afterCommit(callback),
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave,
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getWorkerSession: bound.getWorkerSession,
      getSession: bound.getSession
    });
    const providerEventRepository = new ProviderEventRepository({
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne
    });
    const skillRegistryRepository = new SkillRegistryRepository({
      runInTransaction: (...args) => ports.runInTransaction(...args),
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave
    });
    const agentWorkQueueRepository = new AgentWorkQueueRepository({
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave
    });
    const artifactRepository = new ArtifactRepository({
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave
    });
    const automationRepository = new AutomationRepository({
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      runInTransaction: bound.runInTransaction,
      scheduleSave: bound.scheduleSave,
      environmentName
    });
    const feishuRepository = new FeishuRepository({
      getDatabase: () => getDatabase(),
      selectAll: bound.selectAll,
      selectOne: bound.selectOne,
      scheduleSave: bound.scheduleSave
    });
  return {
    sessionOwnershipRepository,
    sessionCapabilityRepository,
    runtimeStateRepository,
    sessionAssociationRepository,
    associationAuditRepository,
    sessionMutationRepository,
    sessionReadRepository,
    projectCodeReceiptRepository,
    stateSyncRepository,
    agentRepository,
    workerSessionRepository,
    workerSessionHierarchyRepository,
    workerSessionCompletionRepository,
    workerSessionDeletionRepository,
    projectRepository,
    timelineMutationRepository,
    sessionEventRepository,
    sessionContextRepository,
    timelineReadRepository,
    legacyHistoryRepository,
    sessionRouteRepository,
    workspaceTransitionRepository,
    sessionRecoveryRepository,
    messageDeliveryRepository,
    sessionToolCatalogRepository,
    repositoryIntegrationRepository,
    workspaceRepository,
    collaborationDirectoryRepository,
    hubRepository,
    memorySkillRepository,
    providerEventRepository,
    skillRegistryRepository,
    agentWorkQueueRepository,
    artifactRepository,
    automationRepository,
    feishuRepository
  };
}

function normalizedSessionIdFilter(sessionIds) {
  if (sessionIds == null) return null;
  const values = typeof sessionIds === "string" ? [sessionIds] : Array.from(sessionIds);
  return [...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean))];
}
