const inputSchema = {
  type: "object", additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["get", "create", "add", "edit", "remove", "move", "status", "assign", "unassign", "close"] },
    expectedRevision: { type: "integer", minimum: 0 }, operationId: { type: "string", minLength: 1, maxLength: 200 },
    itemIds: { type: "array", minItems: 1, maxItems: 200, items: { type: "string" } },
    workerSessionId: { type: "string", maxLength: 200 }, dispatchId: { type: "string", maxLength: 200 },
    planId: { type: "string", minLength: 1, maxLength: 200, description: "Use the planId from get for every update. On create, supply it only to explicitly replace that plan." },
    executionEnabled:{type:"boolean"},fixed:{type:"boolean",description:"Set true on create for a user-specified fixed checklist. Only the user may change its scope."},
    phase:{type:"string",enum:["implementation","verification","delivery"]},
    dependsOnStepIds:{type:"array",maxItems:200,items:{type:"string",maxLength:200}},
    itemId: { type: "string" }, text: { type: "string", maxLength: 2000 }, condition: { type: "string", maxLength: 2000 },
    requiresUser: { type:"boolean", description:"Only for blocked items that require a concrete user action." },
    status: { type: "string", enum: ["pending", "inProgress", "completed", "blocked"] }, reason: { type: "string", maxLength: 2000 },
    position: { type: "integer", minimum: 0 },
    offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 50 },
    steps: { type: "array", minItems: 1, maxItems: 200, items: { type: "object", additionalProperties: false,
      properties: { text: { type: "string", minLength: 1, maxLength: 2000 }, condition: { type: "string", maxLength: 2000 },phase:{type:"string",enum:["implementation","verification","delivery"]},dependsOnStepIds:{type:"array",maxItems:200,items:{type:"string"}} }, required: ["text"] } }
  }, required: ["action"],
  allOf: [{ if: { properties: { action: { const: "create" } } },
    then: { required: ["expectedRevision", "operationId", "steps"] } },
    { if: { properties: { action: { enum: ["add", "edit", "remove", "move", "status", "assign", "unassign", "close"] } } },
      then: { required: ["planId", "expectedRevision", "operationId"] } },
    { if: { properties: { action: { enum: ["assign", "unassign"] } }, required: ["action"] },
      then: { anyOf: [{ required: ["itemId"] }, { required: ["itemIds"] }] },
      else: { not: { anyOf: [{ required: ["workerSessionId"] }, { required: ["dispatchId"] }, { required: ["itemIds"] }] } } },
    { if: { properties: { action: { const: "assign" } }, required: ["action"] },
      then: { anyOf: [{ required: ["workerSessionId"] }, { required: ["dispatchId"] }] } } ]
};
export const executionChecklistDynamicTools = Object.freeze([{
  type: "function", name: "corptie_execution_checklist_manage", deferLoading: false, inputSchema,
  description: "Manage checklists in this Session across turns. First get the relevant plan (default: the explicit continuation or current plan). Reuse it for answers, follow-ups and wake-ups. Update with its planId, latest expectedRevision and a unique operationId. Create without planId for independent work; only replace a named plan when explicitly requested. Use status completed after each item, pending to undo, close to hide without stopping. Keep fixed scope and order. Never recreate a Goal. For verification set phase=verification and pass the same planId to the verification run. Give actual evidence in reason for verification and Goal acceptance. Link itemIds to a child Session with assign/unassign using workerSessionId or dispatchId. Assignment does not dispatch work or expand authority. Updates return remaining items. Completion is a progress claim, not acceptance. The host continues unfinished authorized work. Legacy progress-only plans stay inactive. User stop/pause and verification budgets take priority."
}]);
export async function callExecutionChecklistTool(service,input) {
  const live=await input.context?.revalidate?.()??input.context;
  return service.store[input.arguments?.action==='get'?'query':'command'](input.arguments?.action==='get'?'readExecutionChecklistTool':'mutateExecutionChecklistTool',[{context:{metadata:live?.metadata??null,binding:live?.binding??null},arguments:input.arguments??{}}]);
}
