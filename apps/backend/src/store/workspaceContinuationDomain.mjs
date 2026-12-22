import { awaitingDispatchReceipt } from '../utils/dispatchDecision.mjs';
import {isMainThread} from 'node:worker_threads';
import {CollaborationCore} from '../collaboration/collaborationCore.mjs';
class WorkspaceContinuationDatabase {
  constructor(store){
    if(isMainThread)throw new Error('Workspace continuation requires database Worker.');
    this.store=store;this.events=[];this.resolveAgent=id=>new CollaborationCore(store,{initialize:false}).getAgentForSession(id);
    this.enqueueWork=input=>store.enqueueAgentTask(input);this.scheduleDrain=()=>{};
    this.onEvent=(type,payload)=>this.events.push({type,payload});
  }
  enqueueForTransition(transitionId) {
    const transition = this.store.getWorkspaceTransition(transitionId);
    if (!transition?.continuationPrompt || transition.phase !== "committed") return null;
    if (transition.continuationState === "completed") return null;
    const logical = this.requireCommittedRoute(transition);
    const ownership = this.store.assertLogicalProjectSessionBinding(transition.logicalSessionId);
    const sessionId = logical.legacySessionId;
    const agent = this.resolveAgent(sessionId);
    if (!agent) throw new Error(`Session ${sessionId} has no Agent identity for workspace continuation.`);
    if (ownership.agentId && ownership.agentId !== agent.agentId) {
      throw new Error(`Session ${sessionId} is no longer bound to the Task Agent.`);
    }
    const source = {
      type: "workspace-continuation",
      transitionId,
      logicalSessionId: transition.logicalSessionId,
      routingVersion: logical.routingVersion,
      bindingId: logical.activeBinding.bindingId,
      providerSessionId: logical.activeBinding.providerSessionId,
      productSessionId: sessionId,
      workerSessionId: ownership.workerSessionId,
      localVisibility: "status_only"
    };
    const existing=this.store.getAgentTask(continuationOperationId(transitionId));
    if(existing && (awaitingDispatchReceipt(existing)||['running','completed','failed','cancelled'].includes(existing.status)))return existing;
    if(existing&&!sameProjectTarget(existing.source,source))throw Object.assign(new Error('Workspace continuation target changed.'),{code:'STALE_WORKSPACE_CONTINUATION'});
    let task = this.enqueueWork({
      operationId: continuationOperationId(transitionId),
      agentId: agent.agentId,
      sessionId,
      kind: "user",
      priority: 200,
      text: transition.continuationPrompt,
      source,
      localVisibility: "status_only",
      createdAt: transition.updatedAt
    });
    if (task && !sameProjectTarget(task.source, source)) {
      task = this.store.updateAgentTask(task.operationId, { source });
    }
    const state = task?.status === "running" ? "running" : "queued";
    this.store.updateWorkspaceTransitionContinuation(transitionId, {
      state,
      turnId: task?.targetTurnId ?? null,
      error: null
    });
    this.onEvent("WorkspaceContinuationQueued", { transition, logicalSession: logical, task });
    this.scheduleDrain(sessionId);
    return task;
  }

  assertProjectTarget(task) {
    const transitionId = continuationTransitionId(task);
    if (!transitionId) return null;
    const transition = this.store.getWorkspaceTransition(transitionId);
    if (!transition || transition.phase !== "committed") {
      throw new Error(`Workspace continuation ${transitionId} no longer has a committed transition.`);
    }
    const logical = this.requireCommittedRoute(transition);
    const ownership = this.store.assertLogicalProjectSessionBinding(transition.logicalSessionId);
    const source = task.source ?? {};
    if (task.sessionId !== logical.legacySessionId
      || source.productSessionId !== logical.legacySessionId
      || source.logicalSessionId !== logical.logicalSessionId
      || source.routingVersion !== logical.routingVersion
      || source.bindingId !== logical.activeBinding.bindingId
      || source.providerSessionId !== logical.activeBinding.providerSessionId
      || (source.workerSessionId ?? null) !== (ownership.workerSessionId ?? null)) {
      const error = new Error("The workspace continuation target changed before dispatch.");
      error.code = "STALE_WORKSPACE_CONTINUATION";
      throw error;
    }
    return { logical, ownership };
  }

  requireCommittedRoute(transition) {
    const logical = this.store.getLogicalSession(transition.logicalSessionId);
    if (!logical?.activeBinding
      || logical.routingVersion !== transition.sourceRoutingVersion + 1
      || logical.activeThreadId !== transition.newThreadId) {
      throw new Error("The committed workspace route does not match its continuation checkpoint.");
    }
    return logical;
  }

  recover() {
    const results = [];
    for (const transition of this.store.listWorkspaceTransitionsAwaitingContinuation()) {
      const task = this.store.getAgentTask(continuationOperationId(transition.transitionId));
      if (task?.status === "completed") {
        this.store.updateWorkspaceTransitionContinuation(transition.transitionId, {
          state: "completed",
          turnId: task.targetTurnId,
          error: null
        });
        continue;
      }
      try {
        this.requireCommittedRoute(transition);
        this.store.assertLogicalProjectSessionBinding(transition.logicalSessionId);
      } catch (error) {
        if(awaitingDispatchReceipt(task))continue;
        if (task && ["queued", "running"].includes(task.status)) {
          this.store.updateAgentTask(task.operationId, {
            status: "failed",
            lastError: error.message
          });
        }
        this.store.updateWorkspaceTransitionContinuation(transition.transitionId, {
          state: "failed",
          turnId: task?.targetTurnId ?? null,
          error: error.message
        });
        this.onEvent("WorkspaceContinuationSuperseded", {
          transitionId: transition.transitionId,
          error: error.message
        });
        continue;
      }
      if(task && (['failed','cancelled','running'].includes(task.status)||awaitingDispatchReceipt(task)))continue;
      try {
        results.push(this.enqueueForTransition(transition.transitionId));
      } catch (error) {
        this.onEvent("WorkspaceContinuationDeferred", {
          transitionId: transition.transitionId,
          error: error.message
        });
      }
    }
    return results.filter(Boolean);
  }

  recordWorkRequeued(task) {
    const transitionId = continuationTransitionId(task);
    if (!transitionId) return;
    this.store.updateWorkspaceTransitionContinuation(transitionId, {
      state: "queued",
      turnId: null,
      error: task.lastError ?? null
    });
    this.onEvent("WorkspaceContinuationQueued", { transitionId, task });
  }

  recordWorkStarted(task) {
    const transitionId = continuationTransitionId(task);
    if (!transitionId) return;
    this.store.updateWorkspaceTransitionContinuation(transitionId, {
      state: "running",
      turnId: task.targetTurnId ?? null,
      error: null
    });
    this.onEvent("WorkspaceContinuationStarted", { transitionId, task });
  }

  recordWorkSettled(task) {
    const transitionId = continuationTransitionId(task);
    if (!transitionId) return;
    const state = task.status === "completed" ? "completed" : "failed";
    this.store.updateWorkspaceTransitionContinuation(transitionId, {
      state,
      turnId: task.targetTurnId ?? null,
      error: task.lastError ?? null
    });
    this.onEvent(state === "completed" ? "WorkspaceContinuationCompleted" : "WorkspaceContinuationFailed", {
      transitionId,
      task
    });
  }
}

export function continuationOperationId(transitionId) {
  return `workspace-continuation:${transitionId}`;
}

function continuationTransitionId(task) {
  return task?.source?.type === "workspace-continuation"
    ? task.source.transitionId
    : null;
}

function sameProjectTarget(actual, expected) {
  return actual?.type === expected.type
    && actual.transitionId === expected.transitionId
    && actual.logicalSessionId === expected.logicalSessionId
    && actual.routingVersion === expected.routingVersion
    && actual.bindingId === expected.bindingId
    && actual.providerSessionId === expected.providerSessionId
    && actual.productSessionId === expected.productSessionId
    && (actual.workerSessionId ?? null) === (expected.workerSessionId ?? null);
}

function execute(store,method,args){const domain=new WorkspaceContinuationDatabase(store);const value=domain[method](...args);return {value,events:domain.events};}
export const workspaceContinuationDomainHandlers=Object.freeze({
 enqueueWorkspaceTransitionContinuation:(store,id)=>execute(store,'enqueueForTransition',[id]),
 assertWorkspaceContinuationTarget:(store,task)=>execute(store,'assertProjectTarget',[store.getAgentTask(task.operationId)??task]),
 readWorkspaceContinuationCommittedRoute:(store,transition)=>execute(store,'requireCommittedRoute',[transition]),
 recoverWorkspaceTransitionContinuations:(store)=>execute(store,'recover',[]),
 recordWorkspaceContinuationRequeued:(store,task)=>execute(store,'recordWorkRequeued',[store.getAgentTask(task.operationId)??task]),
 recordWorkspaceContinuationStarted:(store,task)=>execute(store,'recordWorkStarted',[store.getAgentTask(task.operationId)??task]),
 recordWorkspaceContinuationSettled:(store,task)=>execute(store,'recordWorkSettled',[store.getAgentTask(task.operationId)??task])
});
