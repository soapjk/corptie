import {isMainThread} from "node:worker_threads";
import { activeStoredSessionProjections } from "../application/providerSessionProjection.mjs";
import { sortSessionsForList, withLastMessageTimestamp, withSessionMessageCursors } from "../application/sessionListPresentation.mjs";
import { presentRepositoryIntegrationRun } from "../application/repositoryWorktreeIntegrationService.mjs";
import { presentTaskAcceptance } from "../application/taskAcceptance.mjs";

// Read-only control-plane projection shared by snapshots and incremental reads.
// Provider callbacks, not this reader, own durable projection repair.
export function createClientControlPlaneDatabase({ store, environmentName, decorateSessionForClient }) {
  if(isMainThread)throw new Error("Client projection database reads require the central Worker.");
  function controlPlaneSnapshot() {
    // Strictly read the durable projection. Provider callbacks own writes before
    // publishing wake events; a client snapshot/detail read is never a repair
    // hook. Provider transport caches must not be reachable from this path.
    // Archived Sessions are deliberately absent from the resident global state
    // stream. Their durable rows and Timeline remain available through the
    // explicit archived list/detail endpoints and rejoin this projection when
    // restored. Keeping them here made every archived row a permanent client
    // subscription despite the active-only synchronization contract.
    const persisted = activeStoredSessionProjections(store);
    const residentSessionIds = persisted.map((session) => session.id);
    const latestMessageTimes = store.listLatestSessionMessageTimes(residentSessionIds);
    const messageCursors = store.listSessionMessageCursors(residentSessionIds);
    const timelineRevisions = store.listSessionTimelineRevisions(residentSessionIds);
    const residentTasks = store.listTasks({ includeCompleted: false });
    // A completed root is context for its still-active children, not an orphan
    // row or a reason to warm every completed Task in this Project.
    residentTasks.push(...(store.taskHierarchyAncestors?.(residentTasks) ?? []));
    const pendingScheduledWakeTaskIds = new Set(store.listTaskIdsWithPendingScheduledWake({
      environment: environmentName
    }));
    const schedules = store.sessionScheduleIndicators({ environment: environmentName });
    const sessionsById = new Map(persisted.map((session) => [
      session.id,
      presentControlPlaneSession(session, {
        schedules,
        latestMessageTime: latestMessageTimes.get(session.id),
        messageCursor: messageCursors.get(session.id),
        timelineRevision: timelineRevisions.get(session.id)
      })
    ]));
    if (process.env.CORPTIE_DEBUG_STATE_SYNC) {
      const openclacky = [...sessionsById.values()].filter((s) => s.id.startsWith("openclacky:"));
      const detail = openclacky.map((s) => `${s.id.slice(10, 18)}:${s.status}`).join(",");
      console.log(`[snapshot] sessions=${sessionsById.size} tasks=${residentTasks.length} ` +
        `openclacky=[${detail}]`);
    }
    const hierarchySummaries = store.hierarchySummaries?.(residentTasks.map(task => task.id));
    return {
      sessions: sortSessionsForList([...sessionsById.values()]),
      // Completed Project Items are cold history. The Project Room loads them through
      // the explicit 50-row Task cursor API only when the user opens that view.
      tasks: residentTasks.map((task) => presentTaskForClient(task, pendingScheduledWakeTaskIds, hierarchySummaries)),
      projects: store.listProjects(),
      agents: store.listAgents().map((agent) => ({
        ...agent,
        skillIds: store.listRegistrySkillIdsForAgent(agent.agentId)
      })),
      skills: store.listRegistrySkills(),
      repositories: store.listGitRepositories(),
      integrationRuns: store.listRepositoryIntegrationRuns(50).map((run) => (
        presentRepositoryIntegrationRun(run, {
          resolveTask: (taskId) => store.getTask(taskId)
        })
      ))
    };
  }

  function presentControlPlaneSession(session, {
    schedules = store.sessionScheduleIndicators({ environment: environmentName, sessionIds: [session.id] }),
    latestMessageTime = null,
    messageCursor = null,
    timelineRevision = 0
  } = {}) {
    const indicators = schedules.get(session.id);
    return withSessionMessageCursors(
      withLastMessageTimestamp({ ...decorateSessionForClient(session),
        hasPendingScheduledWake: indicators?.hasPendingScheduledWake ?? false,
        activeScheduledTaskCount: indicators?.activeScheduledTaskCount ?? 0 }, latestMessageTime),
      messageCursor,
      timelineRevision
    );
  }

  function readControlPlaneEntity(entityType, entityId) {
    switch (entityType) {
      case "session": {
        const session = store.getSession(entityId);
        if (!session || session.archived === true) return null;
        return presentControlPlaneSession(session, {
          latestMessageTime: store.listLatestSessionMessageTimes([entityId]).get(entityId),
          messageCursor: store.listSessionMessageCursors([entityId]).get(entityId),
          timelineRevision: store.sessionTimelineRevision(entityId)
        });
      }
      case "task": {
        const task = store.getTask(entityId);
        return task && task.deletion_status !== "deleted" && (task.creation_state ?? "ready") === "ready" && task.lifecycle_state !== "done" ? presentTaskForClient(task) : null;
      }
      case "project": return store.getProject(entityId);
      case "agent": {
        const agent = store.getAgent(entityId);
        return agent ? { ...agent, skillIds: store.listRegistrySkillIdsForAgent(agent.agentId) } : null;
      }
      case "skill": return store.getRegistrySkill(entityId);
      case "repository": return store.getGitRepository(entityId);
      case "integrationRun": {
        const run = store.getRepositoryIntegrationRun(entityId);
        return run ? presentRepositoryIntegrationRun(run, {
          resolveTask: (taskId) => store.getTask(taskId)
        }) : null;
      }
      default: return null;
    }
  }

  function presentTaskForClient(task, pendingScheduledWakeTaskIds = null, hierarchySummaries = null) {
    const hierarchy = hierarchySummaries?.get(task.id) ?? store.hierarchySummaries?.([task.id])?.get(task.id);
    return presentTaskAcceptance(task, {
      hierarchy,
      coordinationDispatches: (task.coordination_enabled === 1 || hierarchy?.childCount > 0)
        ? store.listTaskCoordinationDispatches?.(task.id) ?? [] : [],
      hasPendingScheduledWake: pendingScheduledWakeTaskIds
        ? pendingScheduledWakeTaskIds.has(task.id)
        : store.hasPendingScheduledWakeForTask(task.id, { environment: environmentName })
    });
  }

  return { controlPlaneSnapshot, readControlPlaneEntity, presentTaskForClient, presentControlPlaneSession };
}
