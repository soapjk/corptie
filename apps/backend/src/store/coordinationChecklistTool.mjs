import { createHash, randomUUID } from "node:crypto";

function itemView(step) {
  const { stepId: itemId, ordinal, text, condition, status, reason, requiresUser, dependsOnStepIds, assignment } = step;
  let link;
  if (assignment) {
    const { workerSessionId, dispatchId, title, status, reason } = assignment;
    link = { workerSessionId, dispatchId, title, status, reason };
  }
  return { itemId, ordinal, text, condition, status, reason, dependsOnStepIds,
    ...(requiresUser && { requiresUser }), ...(link && { assignment: link }) };
}

// Do not expose the client sync model or the host's internal operation receipt.
function compact(service, result, { action, offset = 0, limit = action === "get" ? 20 : 8 }) {
  const { checklist: value, receipt, instruction, remaining } = result;
  if (!value.planId) return { checklist: { lifecycle: "not_created", steps: [] },
    remaining: [], instruction, totalSteps: 0, remainingCount: 0, nextOffset: null };
  const { planId, workerSessionId, lifecycle, closed, steps, completedCount, continuation } = service.display(value, false);
  const visible = new Map();
  const view = step => {
    if (!visible.has(step.stepId)) visible.set(step.stepId, itemView(step.assignment
      ? { ...step, assignment: service.resolveAssignment(workerSessionId, step.assignment) } : step));
    return visible.get(step.stepId);
  };
  const { enabled, mode, state, pauseReason, reason, nextStepIds } = continuation ?? {};
  const itemIds = receipt?.itemIds ?? [];
  const target = itemIds.length === 1 && steps.find(step => step.stepId === itemIds[0]);
  return {
    ...(receipt && { replayed: result.replayed, effect: receipt.changed ? "applied" : "unchanged", affectedItemIds: itemIds,
      ...(target && { item: view(target) }) }),
    checklist: { planId, workerSessionId, lifecycle, closed, completedCount,
      continuation: continuation && { enabled, mode, state, pauseReason, reason, nextItemIds: nextStepIds },
      steps: steps.slice(offset, offset + limit).map(view) },
    totalSteps: steps.length, remainingCount: remaining.length,
    remaining: remaining.slice(0, 8).map(view),
    nextOffset: offset + limit < steps.length ? offset + limit : null, instruction
  };
}

export function executeChecklistTool(service, input) {
  const args = input.arguments ?? {};
  const { task, logical, session, ownerLogicalSessionId, planId, sourceOperationId } = service.scope(input.context, args);
  if (Object.hasOwn(args, "operationId") || Object.hasOwn(args, "expectedRevision") ||
      Object.hasOwn(args, "executionEnabled") || args.action === "create" && args.planId !== undefined) {
    throw Object.assign(new Error("Use the current checklist action fields. Only replace accepts an existing plan for creation."),
      { code: "TOOL_ARGUMENT_SCHEMA_INVALID", statusCode: 400 });
  }
  if (args.action === "get") {
    const target = args.planId ?? planId;
    const plan = service.read(task.id, { planId: target });
    if (target && !plan) throw Object.assign(new Error("The selected checklist no longer exists."),
      { code: "CHECKLIST_NOT_FOUND", statusCode: 404 });
    return compact(service, service.result(plan ?? { steps: [], lifecycle: "not_created" }), args);
  }

  const { limit, ...change } = args;
  if (change.action === "replace") {
    if (!change.planId) throw Object.assign(new Error("replace requires planId"), { code: "CHECKLIST_PLAN_ID_REQUIRED", statusCode: 400 });
    change.action = "create";
  }
  const bindingId = logical.activeBinding.bindingId;
  const turnId = input.context.metadata.turnId ?? session.external?.activeTurnId ?? session.rawStatus?.activeTurnId;
  // Scope the receipt to authenticated dispatch identity, never to the item text.
  const identity = [logical.logicalSessionId, bindingId, input.invocationId ?? randomUUID()];
  const operationId = "tool:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return compact(service, service.mutate(task.id, { ...change, operationId }, {
    tool: true, caller: input.context, model: true, logicalSessionId: logical.logicalSessionId, ownerLogicalSessionId,
    sourceOperationId, turnId, bindingId
  }), args);
}
