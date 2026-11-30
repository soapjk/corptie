import assert from "node:assert/strict";
import test from "node:test";
import { codexUserInputItem, codexUserInputResponse, normalizeCodexUserInputRequest } from "../src/adapters/codexUserInput.mjs";

const request = {
  method: "item/tool/requestUserInput", requestId: "request:one",
  params: { turnId: "turn:one", isBlocking: true, questions: [
    { id: "strategy", header: "Strategy", question: "Which route?", isOther: true,
      isSecret: false, options: [
        { label: "A", description: "Fast" }, { label: "B", description: "Safe" }
      ] },
    { id: "token", header: "Credential", question: "Enter token", isOther: false,
      isSecret: true, options: null }
  ] }
};

test("Codex user-input request preserves typed questions without answers", () => {
  const normalized = normalizeCodexUserInputRequest(request);
  assert.equal(normalized.schemaVersion, 1);
  assert.equal(normalized.requestId, "request:one");
  assert.equal(normalized.questions.length, 2);
  assert.deepEqual(normalized.questions[0].options.map((option) => option.label), ["A", "B"]);
  assert.equal(normalized.questions[1].isSecret, true);
  assert.equal(normalized.questions[1].options, null);
  assert.equal(JSON.stringify(normalized).includes("secret-value"), false);
});

test("Codex user-input item exposes a provider-neutral question schema without answers", () => {
  const item = codexUserInputItem("thread:one", request);
  assert.equal(item.id, "thread:one:app-server-user-input:request:one");
  assert.equal(item.type, "userInput");
  assert.equal(item.status, "pending");
  const publicRequest = JSON.parse(item.rawMetadataJSON).userInput;
  assert.equal(publicRequest.schemaVersion, 1);
  assert.equal(publicRequest.questions.length, 2);
  assert.equal(publicRequest.questions[1].isSecret, true);
  assert.equal(item.rawMetadataJSON.includes("secret-value"), false);
  assert.equal(item.rawMetadataJSON.includes("request:one"), false);
  const nonBlocking = codexUserInputItem("thread:one", {
    ...request, params: { ...request.params, isBlocking: false }
  });
  assert.equal(nonBlocking.turnStatus, "inProgress");
});

test("Codex user-input response maps all question IDs and accepts declared or other answers", () => {
  const response = codexUserInputResponse(request, {
    strategy: ["A", "custom route"], token: ["secret-value"]
  });
  assert.deepEqual({ ...response.answers }, {
    strategy: { answers: ["A", "custom route"] }, token: { answers: ["secret-value"] }
  });
});

test("Codex user-input rejects missing, undeclared and oversized answers", () => {
  const noOther = structuredClone(request);
  noOther.params.questions[0].isOther = false;
  for (const answers of [
    { strategy: ["A"] },
    { strategy: ["other"], token: ["secret-value"] },
    { strategy: ["A"], token: ["secret-value"], extra: ["x"] },
    { strategy: ["A"], token: ["x".repeat(4_001)] }
  ]) {
    assert.throws(() => codexUserInputResponse(noOther, answers),
      { code: "INVALID_USER_INPUT_ANSWER" });
  }
  const duplicateQuestions = structuredClone(request);
  duplicateQuestions.params.questions[1].id = "strategy";
  assert.equal(normalizeCodexUserInputRequest(duplicateQuestions), null);
  const noTurn = structuredClone(request);
  delete noTurn.params.turnId;
  assert.equal(normalizeCodexUserInputRequest(noTurn), null);
  const duplicateOptions = structuredClone(request);
  duplicateOptions.params.questions[0].options[1].label = "A";
  assert.equal(normalizeCodexUserInputRequest(duplicateOptions), null);
});

