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
