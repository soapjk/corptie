const inputSchema = {
  type: "object", additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["get", "create", "add", "edit", "remove", "move", "status", "assign", "unassign", "close"] },
    expectedRevision: { type: "integer", minimum: 0 }, operationId: { type: "string", minLength: 1, maxLength: 200 },
    itemIds: { type: "array", minItems: 1, maxItems: 200, items: { type: "string" } },
    workerSessionId: { type: "string", maxLength: 200 }, dispatchId: { type: "string", maxLength: 200 },
    planId:{type:"string",maxLength:200},executionEnabled:{type:"boolean"},fixed:{type:"boolean",description:"Set true on create for a user-specified fixed checklist. Only the user may change its scope."},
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
  allOf: [{ if: { properties: { action: { enum: ["create", "add", "edit", "remove", "move", "status", "assign", "unassign", "close"] } }, required: ["action"] },
    then: { required: ["expectedRevision", "operationId"] } },
    { if: { properties: { action: { enum: ["assign", "unassign"] } }, required: ["action"] },
      then: { anyOf: [{ required: ["itemId"] }, { required: ["itemIds"] }] },
      else: { not: { anyOf: [{ required: ["workerSessionId"] }, { required: ["dispatchId"] }, { required: ["itemIds"] }] } } },
    { if: { properties: { action: { const: "assign" } }, required: ["action"] },
      then: { anyOf: [{ required: ["workerSessionId"] }, { required: ["dispatchId"] }] } } ]
};
export const executionChecklistDynamicTools = Object.freeze([{
  type: "function", name: "corptie_execution_checklist_manage", deferLoading: false, inputSchema,
  description: "Maintain the finite execution checklist for the current worker Session and original instruction. First get, then create a checklist of authorized actions with completion conditions. After each item use status completed; undo with pending. Use close to hide the current batch without stopping work. Use create for a new instruction; unrelated active plans remain independent. Keep fixed checklists in the original order. Use add/edit/remove/move only for adjustable scope. Never recreate a Goal. Give the completion evidence in reason for verification and Goal acceptance. assign/unassign links itemIds to an existing child Session by workerSessionId or dispatchId from corptie_child_create or corptie_child_instruct. Assigning does not dispatch work or complete items; edits do not expand execution authority. Updates return remaining items. Do not rebuild after every item: keep final verification as an item. Completion is a progress claim, not acceptance. New execution plans continue unfinished authorized work through the host. Legacy progress-only plans stay inactive. Closing hides only; user stop/pause and verification budgets take priority. Set phase=verification for checks after all development. There is no additional continuation turn quota."
}]);
export async function callExecutionChecklistTool(service,input) {
  const live=await input.context?.revalidate?.()??input.context;
  return service.store[input.arguments?.action==='get'?'query':'command'](input.arguments?.action==='get'?'readExecutionChecklistTool':'mutateExecutionChecklistTool',[{context:{metadata:live?.metadata??null,binding:live?.binding??null},arguments:input.arguments??{}}]);
}
