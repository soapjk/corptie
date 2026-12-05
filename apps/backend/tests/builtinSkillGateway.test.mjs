import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SkillRegistryService } from "../src/application/skillRegistryService.mjs";

const AGENT = "agent-builtin";
const BUILTIN_ID = "builtin:corptie-collaboration";

function stubStore() {
  return {
    listRegistrySkills: async () => [],
    getAgent: async (id) => (id === AGENT ? { agentId: AGENT } : null),
    getRegistrySkill: () => assert.fail("unexpected registry lookup"),
    recordSkillRuntimeEvent: () => assert.fail("unexpected Skill event write")
  };
}

async function withBuiltin(run) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-builtin-skill-"));
  const skillPath = join(directory, "SKILL.md");
  await mkdir(directory, { recursive: true });
  await writeFile(skillPath, [
    "---",
    "name: corptie-collaboration",
    "description: peer Session channel communication between exact Corptie Sessions",
    "---",
    "",
    "# Corptie Session Channels",
    ""
  ].join("\n"), "utf8");
  try {
    const service = new SkillRegistryService({
      store: stubStore(),
      builtinSkills: [{
        skillId: BUILTIN_ID,
        name: "corptie-collaboration",
        displayName: "Corptie Session Channels",
        description: "peer Session channel communication between exact Corptie Sessions",
        skillPath
      }]
    });
    await run({ service, skillPath });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("built-in Skill is discoverable through the gateway without any installed package", async () => {
  await withBuiltin(async ({ service }) => {
    const skills = await service.skillsForAgent(AGENT);
    assert.deepEqual(skills.map(skill => skill.skillId), [BUILTIN_ID]);
    assert.equal(skills[0].builtin, true);
    assert.equal(skills[0].name, "corptie-collaboration");
  });
});

test("built-in Skill survives a Session ability filter that excludes it", async () => {
  await withBuiltin(async ({ service }) => {
    service.sessionAbilityPreferences = {
      preferences: async () => ({ enabledSkillIds: new Set(["skill:something-else"]) })
    };
    assert.deepEqual((await service.skillsForAgent(AGENT, "logical:session")).map(skill => skill.skillId), [BUILTIN_ID]);
  });
});

test("skill search resolves the built-in Skill from intent", async () => {
  await withBuiltin(async ({ service }) => {
    const result = await service.searchForAgent(AGENT, "peer Session channel communication");
    assert.equal(result.found, true);
    assert.equal(result.candidates[0].skillId, BUILTIN_ID);
  });
});

test("skill load returns the bundled instructions without installation state", async () => {
  await withBuiltin(async ({ service, skillPath }) => {
    const loaded = await service.loadForAgent(AGENT, BUILTIN_ID);
    assert.equal(loaded.skillId, BUILTIN_ID);
    assert.match(loaded.content, /# Corptie Session Channels/);
    assert.match(loaded.content, /name: corptie-collaboration/);
    assert.ok(loaded.contentHash.length > 0);
    assert.equal(loaded.changedSinceRegistration, false);
  });
});

test("built-in Skill still requires an authenticated Agent", async () => {
  await withBuiltin(async ({ service }) => {
    await assert.rejects(service.loadForAgent("unknown-agent", BUILTIN_ID), /AGENT_NOT_FOUND|Agent not found/);
    await assert.rejects(service.loadForAgent("", BUILTIN_ID), /AGENT_NOT_FOUND|Agent not found/);
  });
});

test("built-in Skills never appear as installable MCP assignments", async () => {
  await withBuiltin(async ({ service }) => {
    assert.deepEqual(await service.mcpServersForAgent(AGENT, "claude-sdk"), {});
    assert.equal(await service.mcpAssignmentRevisionForAgent(AGENT), "none");
  });
});

test("empty search and missing package return their business outcomes without diagnostic I/O", async () => {
  await withBuiltin(async ({ service }) => {
    assert.deepEqual(await service.searchForAgent(AGENT, "zzzzzz"), { found: false, candidates: [] });
    await assert.rejects(service.loadForAgent(AGENT, "missing"), { code: "SKILL_NOT_INSTALLED" });
  });
});
