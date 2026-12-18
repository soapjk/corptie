export function executeChecklistTool(service, input) {
  const { task, logical, session, ownerLogicalSessionId,instructionId,planId,sourceOperationId } = service.scope(input.context);
  const args = input.arguments ?? {};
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
  if (args.action === "get") return compact(service.result(service.read(task.id,(args.planId??planId)?{planId:args.planId??planId}:{}) ?? { steps: [], revision: 0, lifecycle: "not_created" }));
  return compact(service.mutate(task.id, {...args,...(!args.planId&&planId&&args.action!=='create'?{planId}:{})}, { model: true, logicalSessionId: logical.logicalSessionId,ownerLogicalSessionId,instructionId,sourceOperationId,
    turnId: session.external?.activeTurnId ?? session.rawStatus?.activeTurnId, bindingId: logical.activeBinding.bindingId }));
}
