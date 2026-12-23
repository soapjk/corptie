const active = new Set(["accepted", "preparing", "queued", "waiting_dispatch", "waiting_workspace", "waiting", "running"]);
const fail = (code, message) => { throw Object.assign(new Error(message), { code, statusCode: 400 }); };
const phaseOrder = { implementation: 0, verification: 1, delivery: 2 };

// Shared by selection, planner gap checks and the final admission transaction.
export function eligibleChecklistSteps(steps, fixed = false) {
  const completed = new Set();
  let phase = phaseOrder.delivery;
  for (const step of steps) {
    if (step.status === "completed") completed.add(step.stepId);
    else phase = Math.min(phase, phaseOrder[step.phase ?? "implementation"]);
  }
  const eligible = steps.filter(step => !completed.has(step.stepId)
    && phaseOrder[step.phase ?? "implementation"] === phase
    && (step.dependsOnStepIds ?? []).every(id => completed.has(id)));
  // Keep existing parallel assignments. A fixed list grants no new parallel work.
  return fixed ? eligible.filter((step, index) => index === 0 || step.assignment) : eligible;
}

export function validateChecklistDependencies(steps) {
  const ids = new Set(steps.map(step => step.stepId));
  if (ids.size !== steps.length) fail("CHECKLIST_INVALID_DEPENDENCY", "Checklist item identities must be unique.");
  const graph = new Map(steps.map(step => [step.stepId, step.dependsOnStepIds ?? []]));
  const phase = new Map(steps.map(step => [step.stepId, phaseOrder[step.phase ?? "implementation"]]));
  if ([...graph.values()].some(value => !Array.isArray(value))) fail("CHECKLIST_INVALID_DEPENDENCY", "Checklist dependencies must be an array of item identities.");
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) fail("CHECKLIST_DEPENDENCY_CYCLE", "Checklist dependencies contain a cycle.");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of graph.get(id)) {
      if (!ids.has(dependency)) fail("CHECKLIST_INVALID_DEPENDENCY", "A dependency is outside this checklist.");
      if (phase.get(dependency) > phase.get(id)) fail("CHECKLIST_DEPENDENCY_CYCLE", "清单事项不能依赖后续阶段。");
      visit(dependency);
    }
    visiting.delete(id); visited.add(id);
  }
  for (const id of ids) visit(id);
}

// Facts are supplied by the application from real operations/Turns. Neither
// a Task's cached status nor a model's claim of "already dispatched" is proof.
export function checklistStepCoverage(step, operations = []) {
  return operations.find(operation => active.has(operation.status)
    && operation.authorized === true && operation.superseded !== true
    && operation.stepIds?.includes(step.stepId)
    && (step.executionRevision ?? 0) === (operation.executionRevision ?? 0)) ?? null;
}

// A continuation can be queued before the parent finishes dispatching.
// Its own running operation is never evidence that a child took over.
export function checklistContinuationCovered(context, link, turnId) {
  if (!link?.stepIds?.length || context?.plan.planId !== link.planId
      || context.runtime?.generation !== link.generation) return false;
  const otherWork = context.coverage.filter(fact => fact.turnId !== turnId
    && (!context.runtime.operationId || fact.operationId !== context.runtime.operationId));
  return link.stepIds.every(id => {
    const step = context.plan.steps.find(step => step.stepId === id);
    return step && (step.status === "completed" || step.assignment
      && (step.executionRevision ?? 0) === (link.stepRevisions?.[id] ?? 0)
      && checklistStepCoverage(step, otherWork));
  });
}

export function selectChecklistWork({ plan, runtime, operations = [], waits = [], budgetPaused = false }) {
  if (!plan || !runtime?.enabled) return { kind: "progress_only", stepIds: [] };
  const steps = plan.steps;
  if (runtime.pauseReason === "user" || runtime.state === "cancelled") return { kind: "paused_user", stepIds: [] };
  if (runtime.pauseReason === "budget" || budgetPaused) return { kind: "paused_budget", stepIds: [] };
  if (!steps.length) return { kind: "needs_attention", stepIds: [], reason: "An empty checklist does not prove the original request was completed." };
  const unfinished = steps.filter(step => step.status !== "completed");
  if (!unfinished.length) return { kind: "complete", stepIds: [] };
  if (runtime.state === "needs_attention" && !runtime.blockedStepId) return { kind: "needs_attention", stepIds: [], reason:runtime.reason??null };
  const eligible = eligibleChecklistSteps(steps, runtime.fixed);
  const covered = [], waiting = [], blocked = [];
  for (const step of eligible) {
    const coverage = checklistStepCoverage(step, operations);
    if (coverage) { covered.push({ stepId: step.stepId, ...(coverage.dispatchId ? {dispatchId:coverage.dispatchId}:{operationId:coverage.operationId}) }); continue; }
    const wait = waits.find(value => value.stepId === step.stepId && value.satisfied !== true);
    if (wait) { waiting.push(wait); continue; }
    if (step.status === "blocked") { blocked.push(step); continue; }
    return { kind: "execute", stepIds: [step.stepId] };
  }
  if (covered.length) return { kind: "covered", stepIds: covered.map(item => item.stepId), coverage: covered };
  if (waiting.length) return { kind: waiting.every(wait => wait.kind === "decision") ? "waiting_user" : "waiting_dependency",
    stepIds: waiting.map(wait => wait.stepId), waits: waiting };
  if (blocked.length) {
    const technical=blocked.find(step=>!step.requiresUser);
    return { kind: technical?"needs_attention":"waiting_user", stepIds: blocked.map(step=>step.stepId), reason:(technical??blocked[0]).reason };
  }
  return { kind: "needs_attention", stepIds: unfinished.map(step => step.stepId), reason: "No eligible checklist item or recoverable dependency could be resolved." };
}
