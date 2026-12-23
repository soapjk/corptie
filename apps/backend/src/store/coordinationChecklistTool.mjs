export function executeChecklistTool(service, input) {
  const args = input.arguments ?? {};
  const { task, logical, session, ownerLogicalSessionId, planId, sourceOperationId } = service.scope(input.context, args);
  const compact = result => {
    const value = result.checklist;
    const offset = args.action === "get" ? args.offset ?? 0 : 0;
    const limit = args.action === "get" ? args.limit ?? 20 : 8;
    const display = value.planId ? service.display(value) : value;
    return { ...result, checklist: { ...display, steps: display.steps.slice(offset, offset + limit) },
      totalSteps: value.steps.length, remainingCount: result.remaining.length,
      remaining: result.remaining.slice(0, 8),
      nextOffset: offset + limit < value.steps.length ? offset + limit : null };
  };
  if (args.action === "get") {
    const plan = service.read(task.id, { planId: args.planId ?? planId });
    return compact(service.result(plan ?? { steps: [], revision: 0, lifecycle: "not_created" }));
  }
  return compact(service.mutate(task.id, args, { model: true, logicalSessionId: logical.logicalSessionId, ownerLogicalSessionId, sourceOperationId,
    turnId: session.external?.activeTurnId ?? session.rawStatus?.activeTurnId, bindingId: logical.activeBinding.bindingId }));
}
