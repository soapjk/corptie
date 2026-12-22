import { parseAcceptanceAssessment } from "./taskAcceptance.mjs";

// These tools use the authenticated route. They never build a client projection.
export function createWorkerSessionCommands({store, projectService}) {
  async function reportWorkerSessionAcceptanceForAgent(agentId, input = {}, metadata = {}) {
    const { sessionId, task, expectedExecution } = await resolveBoundWorkerSessionForAgent(agentId, metadata);
    const updated = await projectService.recordAcceptanceAssessment(task.id, {
      sourceSessionId: sessionId,
      expectedExecution,
      results: input.results,
      ...(input.integrationSnapshotId ? {integrationSnapshotId:input.integrationSnapshotId} : {})
    });
    return { logicalSessionId: expectedExecution.logicalSessionId,
      acceptanceAssessment: parseAcceptanceAssessment(updated.acceptance_assessment_json) };
  }

  async function getBoundWorkerSessionForAgent(agentId, _input = {}, metadata = {}) {
    const { task, expectedExecution } = await resolveBoundWorkerSessionForAgent(agentId, metadata, true);
    return {
      logicalSessionId: expectedExecution.logicalSessionId,
      workerSessionId: task.id, parentWorkerSessionId: task.parent_logical_session_id ?? null,
      projectId: task.project_id, title: task.title,
      revision: task.revision, ownershipRevision: task.ownership_revision,
      hierarchyRevision: task.hierarchy_revision, bindingRevision: task.delivery_revision ?? null,
      acceptanceAssessment: parseAcceptanceAssessment(task.acceptance_assessment_json)
    };
  }

  async function captureWorkerSessionIntegrationForAgent(agentId,input={},metadata={}) {
    const {task,sessionId,expectedExecution}=await resolveBoundWorkerSessionForAgent(agentId,metadata);
    return projectService.integrationAcceptance.captureSnapshot(task.id,input,{revalidate:async()=>{
      const current=await resolveBoundWorkerSessionForAgent(agentId,metadata);
      if(current.task.id!==task.id || current.sessionId!==sessionId || current.expectedExecution.bindingId!==expectedExecution.bindingId || current.expectedExecution.routingVersion!==expectedExecution.routingVersion) {
        throw Object.assign(new Error("Session binding changed during integration snapshot capture."),{code:"TASK_SESSION_MISMATCH",statusCode:403});
      }
    }});
  }

  function resolveBoundWorkerSessionForAgent(agentId, metadata = {}, includeDeliveryRevision = false) {
    const scope = Object.fromEntries(["sessionId", "logicalSessionId", "providerBindingId", "bindingId", "routingVersion", "workerSessionId"].map(key => [key, metadata[key] ?? null]));
    return store.readBoundWorkerSessionForActor(agentId, scope, includeDeliveryRevision);
  }

  return {
    reportWorkerSessionAcceptanceForAgent, getBoundWorkerSessionForAgent,
    captureWorkerSessionIntegrationForAgent
  };
}
