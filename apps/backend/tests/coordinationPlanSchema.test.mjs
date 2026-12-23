import test from "node:test";
import assert from "node:assert/strict";
import Ajv from "ajv";
import { COORDINATION_PLAN_SCHEMA } from "../src/application/coordinationTurnService.mjs";
import { shadowPlanSchema, validateCoordinationPlan } from "../src/domain/coordinationPlanContract.mjs";

test("shadow output is constrained to this plan's eligible steps without mutating the shared schema", () => {
  const plan = { planId: "parent", steps: [
    {stepId:"done",status:"completed"}, {stepId:"current",status:"pending"},
    {stepId:"later",status:"pending",dependsOnStepIds:["current"]}, {stepId:"verify",dependsOnStepIds:["later"]}
  ] };
  const base = {kind:"discussion",reply:"",items:[],queries:[],progressUpdates:[],focus:"",requestRelation:null,
    decisionRequest:null,continuationPlans:[],verificationRequired:false};
  const decision = stepIds => ({...base,decisionRequest:{category:"business",question:"Proceed?",topicKey:"scope",
    existingDecisionId:null,recommendation:null,impact:null,stepIds,allowsText:true,options:[]}});
  const dispatch = (planId, stepId) => ({...base,kind:"dispatch",items:[{action:"send",workerSessionId:"child",title:"",text:"Work",
    agentId:"role",evidence:null,closeoutMode:null,reviewCriteria:null,afterDeliveryOf:null,checklistBinding:{planId,stepId}}]});
  const wait = {...base,continuationPlans:[{stepId:"current",action:"wait",resourceKind:"dispatch",resourceId:"d",dependencyPlanId:null,workerSessionId:null}]};
  const ajv = new Ajv({strict:false});
  for (const context of [null, {plan:{...plan,lifecycle:"completed"}}]) {
    const validate = ajv.compile(shadowPlanSchema(context));
    assert.ok(validate(base) && validate(decision([])));
    for(const output of [decision(["current"]), dispatch("parent","current"), wait]) assert.equal(validate(output),false);
  }
  const validate = ajv.compile(shadowPlanSchema({plan}));
  for (const output of [decision(["current"]),dispatch("parent","current"),wait]) assert.ok(validate(output));
  for (const id of ["later","verify","done","foreign"]) assert.equal(validate(decision([id])),false);
  assert.equal(validate(dispatch("child","current")),false);
  assert.ok(ajv.compile(COORDINATION_PLAN_SCHEMA)(dispatch("other","foreign")));
});

test("coordination output satisfies strict required-fields contract at every object", () => {
  function visit(schema, path = "$") {
    if (!schema || typeof schema !== "object") return;
    if (schema.properties) {
      assert.equal(schema.additionalProperties, false, path);
      assert.deepEqual([...schema.required ?? []].sort(), Object.keys(schema.properties).sort(), path);
      for (const [key, child] of Object.entries(schema.properties)) visit(child, `${path}.${key}`);
    }
    if (schema.items) visit(schema.items, `${path}[]`);
    for (const keyword of ["anyOf", "oneOf", "allOf"]) schema[keyword]?.forEach((child, i) => visit(child, `${path}.${keyword}[${i}]`));
  }
  visit(COORDINATION_PLAN_SCHEMA);
});

test("strict coordination output permits unused fields without inventing evidence", () => {
  const validate = new Ajv({ strict: false }).compile(COORDINATION_PLAN_SCHEMA);
  const base = { decisionRequest:null,continuationPlans:[],verificationRequired:false,kind: "discussion", reply: "回答", requestRelation: null, progressUpdates: [], focus: "", items: [], queries: [] };
  assert.ok(validate(base), JSON.stringify(validate.errors));
  const query = { tool: "list_children", workerSessionId: null, sessionId: null, query: null, cursor: null,
    messageId: null, offset: 0, limit: 6, targetType: null, targetId: null, section: null };
  assert.ok(validate({ ...base, kind: "read", queries: [query] }), JSON.stringify(validate.errors));
  const item = { action: "create", workerSessionId: null, title: "测试", text: "执行", agentId: "role:test", evidence: null, closeoutMode:null, reviewCriteria:null,checklistBinding:null,afterDeliveryOf:null };
  assert.ok(validate({ ...base, kind: "dispatch", items: [item] }), JSON.stringify(validate.errors));
  assert.ok(validate({...base,kind:"dispatch",items:[{...item,afterDeliveryOf:"session:prerequisite"}]}));
  assert.equal(validate({...base,kind:"dispatch",items:[{...item,afterDeliveryOf:""}]}),false);
  assert.equal(validate({ ...base, kind: "cleanup", items: [{ ...item, action: "delete", workerSessionId: "session:child" }] }), false);
  assert.equal(validate({ ...base, kind: "dispatch", items: [{ ...item, action: "delete", workerSessionId: "session:child" }] }), false);
  assert.ok(validate({ ...base, kind: "deliver", items: [{ ...item, action: "deliver", workerSessionId: "session:child", evidence: ["message:final"] }] }), JSON.stringify(validate.errors));
  assert.equal(validate({ ...base, kind: "shadow_reply" }), false);
  assert.equal(validate({ ...base, decisionReportId: "report:question" }), false);
  assert.equal(validate({ ...base, items: [{ ...item, evidence: 123 }] }), false);
  assert.equal(validate({ ...base, items: [{ ...item, deletion: { stopRunning: true } }] }), false);
});

 test('routine output no longer requires or accepts a repeated decision prose field',()=>{
 assert.equal(Object.hasOwn(COORDINATION_PLAN_SCHEMA.properties,'decision'),false);
 assert.equal(COORDINATION_PLAN_SCHEMA.required.includes('decision'),false);
 });

test("the dedicated conflict action cannot choose a recipient, invent a wait or pass as ordinary coordination",()=>{
  const action={kind:"resume_conflict",reply:"补齐迁移",repairDispatchId:null,items:[],queries:[],progressUpdates:[],
    focus:"",requestRelation:null,decisionRequest:null,continuationPlans:[],verificationRequired:false};
  assert.equal(validateCoordinationPlan(action,true),true);
  assert.equal(validateCoordinationPlan(action,false),false);
  for (const change of [{receiver:"other"},{reply:" "},{kind:"discussion"},{kind:"wait_repair"},
    {continuationPlans:[{stepId:"a"}]}])
    assert.equal(validateCoordinationPlan({...action,...change},true),false);
  assert.equal(validateCoordinationPlan({...action,kind:"wait_repair",repairDispatchId:"repair"},true),true);
});
