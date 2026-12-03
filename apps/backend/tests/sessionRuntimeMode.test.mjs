import test from "node:test";
import assert from "node:assert/strict";
import { CoordinationTurnService } from "../src/application/coordinationTurnService.mjs";
import { CoordinationRequestService } from "../src/application/coordinationRequestService.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";

test("ready Sessions select their mode while saving; routing never queries the store", async () => {
  let finishSave;
  const store = {
    query() { assert.fail("ready routing read the database"); },
    command() { assert.fail("ready routing wrote to the database"); },
    projectTaskUpdateTask: () => new Promise(resolve => { finishSave = resolve; })
  };
  const turns = new CoordinationTurnService({ store, dispatch: {} });
  const requests = new CoordinationRequestService({ store, turns });
  const tasks = new ProjectApplicationService({ store });
  tasks.setSessionMode = (...args) => turns.setSessionMode(...args);
  const ref = { sessionId: "session:owner", metadata: {session: {
    superAgentRole: "ordinary", superAgentEnabled: true, taskId: "task:1", modeOwnerSessionId: "session:owner"
  }} };
  const other = { ...ref, sessionId: "session:other", metadata: { session: {
    ...ref.metadata.session, superAgentEnabled: false, modeOwnerSessionId: "session:other", taskId: "task:other"
  }} };
  const selected = turns.enabled(ref);
  const saving = tasks.updateTask("task:1", {coordinationEnabled: false}, {id: "task:1", current_session_id: ref.sessionId});
  assert.equal(turns.enabled(ref), false);
  assert.equal((await turns.admitMessage(ref, {}, selected)).coordinated, true);
  assert.equal(requests.accepts(ref, {}, selected), true);
  assert.equal(requests.accepts(ref), false);
  assert.equal(turns.enabled(other), false);
  finishSave({ value: {id: "task:1"} });
  await saving;
});
