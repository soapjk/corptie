import Ajv from "ajv";
import {COORDINATION_READ_QUERY_SCHEMA} from "./coordinationReadContract.mjs";
import { eligibleChecklistSteps } from "./executionChecklistPolicy.mjs";
const text = { type: "string", maxLength: 16000 };
export const COORDINATION_PLAN_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind", "reply", "items", "queries", "progressUpdates", "focus", "requestRelation", "decisionRequest", "continuationPlans", "verificationRequired"], properties: {
    kind: { enum: ["discussion", "clarification", "read", "dispatch", "deliver", "reclaim_all", "set_auto_reclaim"] }, reply: text,
    requestRelation: { type: ["object", "null"], additionalProperties: false, required: ["kind", "requestId"],
      properties: { kind: { enum: ["supplement", "depends_on", "cancel"] }, requestId: { type: "string", maxLength: 512 } } },
    focus:{type:"string",maxLength:500},
    verificationRequired:{type:'boolean'},
    decisionRequest:{type:['object','null'],additionalProperties:false,required:['question','category','topicKey','existingDecisionId','stepIds','recommendation','impact','allowsText','options'],properties:{
      question:text,category:{enum:['engineering','business','authorization','external_input']},topicKey:{type:'string',maxLength:500},existingDecisionId:{type:['string','null']},
      stepIds:{type:'array',items:{type:'string'}},recommendation:{type:['string','null']},impact:{type:['string','null']},allowsText:{type:'boolean'},
      options:{type:'array',maxItems:12,items:{type:'object',additionalProperties:false,required:['id','label','description'],properties:{id:{type:'string'},label:{type:'string'},description:{type:'string'}}}}}},
    continuationPlans:{type:'array',maxItems:200,items:{type:'object',additionalProperties:false,required:['stepId','action','resourceKind','resourceId','dependencyPlanId','workerSessionId'],properties:{
      stepId:{type:'string'},action:{enum:['reuse','wait','needs_user','dispatch']},resourceKind:{enum:['operation','dispatch','step','decision',null]},resourceId:{type:['string','null']},dependencyPlanId:{type:['string','null']},workerSessionId:{type:['string','null']}}}},
    progressUpdates:{type:"array",maxItems:10,items:{type:"object",additionalProperties:false,required:["workerSessionId","summary","outcome"],
      properties:{workerSessionId:{type:"string",maxLength:512},summary:{type:"string",maxLength:240},outcome:{enum:["ready","needs_work","needs_input",null]}}}},
    queries: { type:"array",maxItems:3,items:COORDINATION_READ_QUERY_SCHEMA },
    items: { type: "array", maxItems: 10, items: {
      type: "object", additionalProperties: false, required: ["action", "workerSessionId", "title", "text", "agentId", "evidence", "closeoutMode","reviewCriteria","checklistBinding","afterDeliveryOf"], properties: {
        afterDeliveryOf:{type:["string","null"],minLength:1,maxLength:512},
        action: { enum: ["create", "send", "request_reclamation", "deliver", "enable_auto_reclaim", "disable_auto_reclaim"] }, workerSessionId: { type: ["string", "null"], maxLength: 512 },
        title: { type: "string", maxLength: 120 }, text, agentId: { type: "string", maxLength: 512 },
        checklistBinding:{type:["object","null"],additionalProperties:false,required:["planId","stepId"],
          properties:{planId:{type:"string",minLength:1,maxLength:512},stepId:{type:"string",minLength:1,maxLength:512}}},
        closeoutMode:{enum:[null,"host_on_result","model_review","user_signoff"]},
        reviewCriteria:{type:["string","null"],maxLength:2000},

        evidence: { type: ["array", "null"], minItems: 1, maxItems: 20, items: { type: "string", maxLength: 512 } }
      }
    } }
  }
};
export const validateCoordinationPlan = new Ajv({ strict: false }).compile(COORDINATION_PLAN_SCHEMA);

// A child's own checklist and the parent's most recent checklist may both be
// readable without either being the instruction this inspection can advance.
export function shadowPlanSchema(context) {
  const plan = context?.plan;
  const ids = plan && plan.lifecycle !== "completed"
    ? eligibleChecklistSteps(plan.steps).map(step => step.stepId) : [];
  const schema = structuredClone(COORDINATION_PLAN_SCHEMA);
  const { items, decisionRequest, continuationPlans } = schema.properties;
  const dispatch = items.items.properties;
  if (!ids.length) {
    dispatch.checklistBinding = { type: "null" };
    decisionRequest.properties.stepIds.maxItems = 0;
    continuationPlans.maxItems = 0;
  } else {
    dispatch.checklistBinding.properties.planId.enum = [plan.planId];
    dispatch.checklistBinding.properties.stepId.enum = ids;
    decisionRequest.properties.stepIds.items.enum = ids;
    continuationPlans.items.properties.stepId.enum = ids;
    continuationPlans.items.properties.dependencyPlanId.enum = [plan.planId, null];
  }
  return schema;
}
