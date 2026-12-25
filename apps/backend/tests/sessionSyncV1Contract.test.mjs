import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";

function readJSON(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const schema = readJSON("../src/contracts/session-sync-v1.schema.json");
const cases = readJSON("./fixtures/session-sync-v1.json");
const validate = new Ajv2020({ allErrors: true }).compile(schema);

for (const scenario of cases) {
  test(`session-sync v1 accepts the wire frames for ${scenario.name}`, () => {
    for (const frame of scenario.frames) {
      assert.equal(validate(frame), true, JSON.stringify(validate.errors));
    }
  });
}

test("session-sync v1 requires an address for each subscription scope", () => {
  for (const [scope, field] of [["session", "sessionId"], ["summaries", "projectId"]]) {
    const frame = { type: "subscribe", subscriptionId: "sub", scope };
    assert.equal(validate(frame), false);
    assert.equal(validate({ ...frame, [field]: "target" }), true);
  }
});

test("session-sync v1 preserves revisions larger than JavaScript's safe integer", () => {
  const frame = { type: "caughtUp", subscriptionId: "sub", revision: "9007199254740993" };
  assert.equal(validate(frame), true);
  assert.equal(validate({ ...frame, revision: Number(frame.revision) }), false);
});

test("session-sync v1 requires a visible error for failures and rejected commands", () => {
  const rejected = { type: "receipt", commandId: "cmd", status: "rejected" };
  const failed = structuredClone(cases.find(({ name }) => name === "quota-error-without-text").frames[0]);
  const operation = failed.changes[0].ops[0];
  assert.equal(validate({ ...rejected, error: operation.error }), true);
  assert.equal(validate(rejected), false);
  delete operation.error;
  assert.equal(validate(failed), false);
});

test("interaction frames bind one session and cannot mix text with submitted values",()=>{
  const card = {messageId:"answer",definitionKey:"a".repeat(64)};
  const address = {sessionId:"owner",subscriptionId:"s",requestId:"request"};
  const values = {items:{i0:0}};
  const edit = {...card,expectedRevision:"0",values};
  assert.equal(validate({type:"hello",version:1}),false);
  assert.ok(validate({type:"hello",version:1,interactionVersion:1}));
  assert.ok(validate({type:"interaction.read",...address,cards:[card]}));
  assert.ok(validate({type:"interaction.save",...address,card:edit}));
  const updated = {...card,values,revision:"1",submittedMessageId:null};
  assert.ok(validate({type:"interaction.state",...address,states:[updated]}));
  assert.ok(validate({type:"interaction.updated",...address,state:updated}));
  const params = {interaction:edit,clientMessageId:"u1",createdAt:new Date().toISOString()};
  const command = {type:"command",operation:"send",sessionId:"owner",commandId:"c",params};
  assert.ok(validate(command));
  assert.equal(validate({...command,params:{...params,text:"no"}}),false);
});
