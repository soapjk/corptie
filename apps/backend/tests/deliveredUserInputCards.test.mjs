import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { repairDeliveredUserInputCards } from "../src/store/migrations/deliveredUserInputCards.mjs";

test("legacy card repair requires one accepted reply on the same Session and binding", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_items(session_id,id,binding_id,created_at,raw_metadata_json,type,status);
    CREATE TABLE agent_operations(session_id,operation_id,target_turn_id,text,kind,created_at);
    CREATE TABLE message_deliveries(session_id,message_id,provider_turn_id,binding_id);`);
  const input = {schemaVersion:1, responseMode:"message", questions:[{id:"q", question:"Choose", options:[{label:"A"}]}]};
  for (const id of ["ok","duplicate","unconfirmed","foreign","missing","claimed"]) {
    const raw = JSON.stringify({userInput:input, ...(id==="claimed" && {userInputDispatch:{claimId:"live"}})});
    db.prepare("INSERT INTO session_items VALUES ('session',?,'binding',1,?,'userInput','dispatching')").run(id,raw);
    if (id==="missing") continue;
    for (let i=0; i<(id==="duplicate" ? 2 : 1); i++) {
      const messageId=id+i, text=`回答消息 ${id} 中的问题：\n\nChoose\nA`;
      db.prepare("INSERT INTO agent_operations VALUES ('session',?,'turn',?,'user',2)").run(messageId,text);
      db.prepare("INSERT INTO message_deliveries VALUES ('session',?,?,?)").run(messageId,
        id==="unconfirmed" ? null : "turn",id==="foreign" ? "other" : "binding");
    }
  }
  const repair = () => repairDeliveredUserInputCards({
    db:{run:(sql,args)=>db.prepare(sql).run(...args)}, selectAll:(sql,args=[])=>db.prepare(sql).all(...args)
  });
  repair(); repair();
  const updated=db.prepare("SELECT id,raw_metadata_json FROM session_items WHERE status='submitted'").all();
  assert.deepEqual(updated.map(row=>row.id),["ok"]);
  assert.deepEqual(JSON.parse(updated[0].raw_metadata_json).userInput.submittedAnswers,{q:["A"]});
});
