import { randomUUID } from "node:crypto";

const id = { type: "string", minLength: 1, maxLength: 200 };
const text = { type: "string", maxLength: 2000 };
const definition = {
  text: { ...text, minLength: 1 }, condition: text,
  dependsOnStepIds: { type: "array", maxItems: 200, items: id }
};
const steps = {
  type: "array", minItems: 1, maxItems: 200,
  items: { type: "object", additionalProperties: false, properties: definition, required: ["text"] },
  description: "Use an array for both create and add, including a single item. Add commits the entire array together."
};
const target = ["planId", "itemId"];
const actions = {
  get: { optional: ["planId", "offset"] },
  create: { required: ["steps"], optional: ["fixed"] },
  replace: { required: ["planId", "steps"], optional: ["fixed"] },
  add: { required: ["planId", "steps"] },
  edit: { required: target, any: Object.keys(definition) },
  remove: { required: target },
  move: { required: [...target, "position"] },
  status: { required: [...target, "status"], optional: ["reason", "requiresUser"] },
  assign: { required: ["planId", "itemIds"], any: ["workerSessionId", "dispatchId"] },
  unassign: { required: ["planId", "itemIds"] },
  close: { required: ["planId"] }
};
const inputSchema = {
  type: "object", additionalProperties: false, required: ["action"],
  properties: {
    action: { type: "string", enum: Object.keys(actions) },
    planId: { ...id, description: "Target the exact plan. Omit for independent creation." },
    itemId: id, itemIds: { type: "array", minItems: 1, maxItems: 200, items: id },
    workerSessionId: id, dispatchId: id, steps, ...definition,
    fixed: { type: "boolean", description: "Use true for a user-specified fixed scope and order." },
    requiresUser: { type: "boolean", description: "True only when blocked on concrete user action." },
    status: { type: "string", enum: ["pending", "inProgress", "completed", "blocked"] },
    reason: text, position: { type: "integer", minimum: 0 }, offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 50, description: "Preview length only. Defaults to 20 on get and 8 on writes." }
  },
  allOf: [
    ...Object.entries(actions).map(([action, { required = [], optional = [], any = [] }]) => ({
      if: { properties: { action: { const: action } }, required: ["action"] },
      then: {
        additionalProperties: false,
        properties: Object.fromEntries(["action", "limit", ...required, ...optional, ...any].map(name => [name, {}])),
        ...(required.length && { required }),
        ...(any.length && { anyOf: any.map(name => ({ required: [name] })) })
      }
    })),
    { if: { properties: { status: { const: "blocked" } }, required: ["status"] },
      then: { required: ["reason"], properties: { reason: { minLength: 1 } } },
      else: { properties: { requiresUser: { const: false } } } }
  ]
};

export const executionChecklistDynamicTools = Object.freeze([{
  type: "function", name: "corptie_execution_checklist_manage", deferLoading: false, inputSchema,
  description: "Get the current or named checklist. Reuse its planId and itemId across replies and wake-ups. Write directly with known IDs. Create independent work with steps. Only replace a named plan on explicit request. Add one or more steps atomically. Use status completed with reason for results, blocked with reason for blockers, pending to undo. Respect fixed order, Goal evidence, user stops and budget pauses. Assign/unassign itemIds without dispatching. Close only hides the card. If a response is lost, inspect the plan before any further changes."
}]);

export async function callExecutionChecklistTool(service, input) {
  const live = await input.context?.revalidate?.() ?? input.context;
  const read = input.arguments?.action === "get";
  return service.store[read ? "query" : "command"](read ? "readExecutionChecklistTool" : "mutateExecutionChecklistTool", [{
    context: { metadata: live?.metadata ?? null, binding: live?.binding ?? null },
    arguments: input.arguments ?? {},
    ...(!read && { invocationId: input.invocationId ?? randomUUID() })
  }]);
}
