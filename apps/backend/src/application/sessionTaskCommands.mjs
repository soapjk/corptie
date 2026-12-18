import { parseAcceptanceAssessment } from "./taskAcceptance.mjs";

// These tools use the authenticated route. They never build a client projection.
export function createSessionTaskCommands({store, projectService}) {
  async function reportTaskAcceptanceForAgent(agentId, input = {}, metadata = {}) {
    const { sessionId, task, expectedExecution } = await resolveBoundTaskForAgent(agentId, metadata);
    const updated = await projectService.recordAcceptanceAssessment(task.id, {
      sourceSessionId: sessionId,
      expectedExecution,
      results: input.results,
      ...(input.integrationSnapshotId ? {integrationSnapshotId:input.integrationSnapshotId} : {})
    });
    return { logicalSessionId: expectedExecution.logicalSessionId,
      acceptanceAssessment: parseAcceptanceAssessment(updated.acceptance_assessment_json) };
  }

  async function getBoundTaskForAgent(agentId, _input = {}, metadata = {}) {
    const { task, expectedExecution } = await resolveBoundTaskForAgent(agentId, metadata, true);
    return {
      logicalSessionId: expectedExecution.logicalSessionId,
      resourceId: task.id, parentResourceId: task.parent_task_id ?? null,
      projectId: task.project_id, title: task.title,
      revision: task.revision, resourceVersion: task.resource_version,
      hierarchyRevision: task.hierarchy_revision, bindingRevision: task.delivery_revision ?? null,
      acceptanceAssessment: parseAcceptanceAssessment(task.acceptance_assessment_json)
    };
  }

  async function captureTaskIntegrationForAgent(agentId,input={},metadata={}) {
    const {task,sessionId,expectedExecution}=await resolveBoundTaskForAgent(agentId,metadata);
    return projectService.integrationAcceptance.captureSnapshot(task.id,input,{revalidate:async()=>{
      const current=await resolveBoundTaskForAgent(agentId,metadata);
      if(current.task.id!==task.id || current.sessionId!==sessionId || current.expectedExecution.bindingId!==expectedExecution.bindingId || current.expectedExecution.routingVersion!==expectedExecution.routingVersion) {
        throw Object.assign(new Error("Session binding changed during integration snapshot capture."),{code:"TASK_SESSION_MISMATCH",statusCode:403});
      }
    }});
  }

  function resolveBoundTaskForAgent(agentId, metadata = {}, includeDeliveryRevision = false) {
    const scope = Object.fromEntries(["sessionId", "logicalSessionId", "providerBindingId", "bindingId", "routingVersion", "taskId"].map(key => [key, metadata[key] ?? null]));
    return store.readBoundTaskForActor(agentId, scope, includeDeliveryRevision);
  }

  return {
    reportTaskAcceptanceForAgent, getBoundTaskForAgent,
    captureTaskIntegrationForAgent
  };
}
