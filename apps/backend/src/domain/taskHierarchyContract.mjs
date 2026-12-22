// Bounded, provider-neutral resource data shared by native Detail projections.
const text = { type: "string", maxLength: 512 };
const count = { type: "integer", minimum: 0 };
const nullable = value => ({ anyOf: [value, { type: "null" }] });
const object = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const action = object({ available: { type: "boolean" }, reason: nullable(text) });
export const taskHierarchySummarySchema = object({
  version: { const: 1 }, rootWorkerSessionId: text, depth: { type: "integer", minimum: 0 }, revision: count,
  childCount: count, completedChildCount: count, activeChildCount: count,
  deliveryWorktreeId: nullable(text), bindingRevision: nullable(count),
  actions: object({ createChild: action }),
  acceptance: object({ state: text, receiptId: nullable(text), testedHeadOid: nullable(text), reason: nullable(text) })
});
export const worktreeHierarchySchema = object({
  version: { const: 1 }, role: { enum: ["parent", "child"] }, workerSessionId: text, rootWorkerSessionId: text,
  parentWorkerSessionId: nullable(text), parentWorktreeId: nullable(text), hierarchyRevision: count, bindingRevision: count,
  comparison: object({ kind: { enum: ["main", "parent"] }, worktreeId: text, branchName: nullable(text),
    headOid: nullable(text), ahead: nullable(count), behind: nullable(count), merged: nullable({ type: "boolean" }) }),
  childCount: count, integratedChildCount: nullable(count),
  actions: object({ createChild: action, mergeChildren: action, syncChildren: action, mergeToParent: action,
    syncFromParent: action, syncFromMain: action, promoteToMain: action })
});
// Additive optional projections; older hosts and clients remain readable.
worktreeHierarchySchema.properties.changeState = nullable(text);
worktreeHierarchySchema.properties.integrationRequirement = nullable(text);

const childActivity = object({phase:text,state:text,reason:text});
childActivity.properties.deliveryTarget = object({workerSessionId:text,logicalSessionId:text,title:text});
for (const field of ["verificationAt","jobId","sessionId","messageId"]) childActivity.properties[field] = nullable(text);
taskHierarchySummarySchema.properties.runningChildCount = count;
taskHierarchySummarySchema.properties.logicalSessionId = text;
taskHierarchySummarySchema.properties.rootLogicalSessionId = text;
taskHierarchySummarySchema.properties.parentLogicalSessionId = nullable(text);
worktreeHierarchySchema.properties.rootLogicalSessionId = nullable(text);
worktreeHierarchySchema.properties.ownHierarchyRevision = count;
worktreeHierarchySchema.properties.ownBindingRevision = count;
worktreeHierarchySchema.properties.logicalSessionId = nullable(text);
taskHierarchySummarySchema.properties.decisionChildCount = count;
taskHierarchySummarySchema.properties.reclamationBatch = object({completed:count,total:count});
taskHierarchySummarySchema.properties.activity = childActivity;
taskHierarchySummarySchema.properties.pendingChildren = { type:"array", items:object({id:text,title:text,activity:childActivity}) };
