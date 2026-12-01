import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { parseChoiceStageWithConfiguredParser } from "../src/adapters/choiceParser.mjs";

test("local choices use the managed no-tools provider in an empty temporary directory", async () => {
  const text = "Please choose one option:\n1. Continue\n2. Cancel";
  let cwd;
  const settings = { provider: "local-agent", localModel: "selected-model", timeoutMs: 1234 };
  const parsed = await parseChoiceStageWithConfiguredParser(text, settings, null, async input => {
    cwd = input.cwd;
    await access(cwd);
    assert.equal(input.model, settings.localModel);
    assert.equal(input.timeoutMs, settings.timeoutMs);
    assert.equal(input.executionPolicy, "no-tools");
    assert.equal(input.permissionProfile, "read-only");
    return { text: JSON.stringify({ kind: "choice", prompt: "Choose", options: ["Continue", "Cancel"] }) };
  });
  assert.deepEqual(parsed.options.map(option => option.label), ["Continue", "Cancel"]);
  await assert.rejects(access(cwd), { code: "ENOENT" });
  await assert.rejects(parseChoiceStageWithConfiguredParser(text, settings), /runtime unavailable/);
});
