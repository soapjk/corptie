import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seedDevelopmentFixtures } from "../src/application/developmentFixtureSeed.mjs";

function fixtureStore(skills = []) {
  const registry = new Map(skills.map((skill) => [skill.skillId, { ...skill }]));
  const assignments = new Map();
  const agents = new Map();
  return {
    dbPath: "/fixture/corptie.sqlite",
    registry,
    assignments,
    async getAgent(id) {
      return agents.get(id) ?? null;
    },
    async createAgent(input) {
      const agent = { agentId: input.id, ...input };
      agents.set(input.id, agent);
      return agent;
    },
    async setAgentRegistrySkills(agentId, skillIds) {
      assignments.set(agentId, [...skillIds]);
    },
    async listRegistrySkills() {
      return [...registry.values()];
    },
    async deleteRegistrySkill(skillId) {
      return registry.delete(skillId);
    }
  };
}

async function withMarker(run) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-development-fixtures-"));
  try {
    await run(join(directory, "development-fixtures-v1.json"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const legacyRegistration = {
  skillId: "skill:legacy-bundled",
  name: "Corptie Collaboration",
  sourceType: "local",
  source: "/bundle/resources/codex/skills/corptie-collaboration"
};

test("development fixtures seed Agents without registering the bundled protocol as a Skill", async () => {
  await withMarker(async (marker) => {
    const store = fixtureStore([legacyRegistration]);
    await seedDevelopmentFixtures({
      store, now: () => "2026-11-24T00:00:00.000Z", marker, enabled: true, cleanupLegacySkills: true
    });

    assert.deepEqual(store.assignments.get("agent:development-design"), []);
    assert.deepEqual(store.assignments.get("agent:development-engineering"), []);
    assert.equal(store.registry.has("skill:legacy-bundled"), false);
    assert.match(await readFile(marker, "utf8"), /"schemaVersion":1/);
  });
});

test("legacy bundled registration survives when cleanup is not authorized", async () => {
  await withMarker(async (marker) => {
    const store = fixtureStore([legacyRegistration]);
    await seedDevelopmentFixtures({
      store, now: () => "2026-11-24T00:00:00.000Z", marker, enabled: false, cleanupLegacySkills: false
    });

    assert.equal(store.registry.has("skill:legacy-bundled"), true);
    assert.equal(store.assignments.size, 0);
  });
});

test("a user-installed Skill is never mistaken for the bundled protocol", async () => {
  await withMarker(async (marker) => {
    const userSkill = {
      skillId: "skill:user-owned",
      name: "corptie-collaboration",
      sourceType: "local",
      source: "/Users/someone/my-skills/corptie-collaboration"
    };
    const remoteSkill = {
      skillId: "skill:remote-bundled",
      name: "Corptie Collaboration",
      sourceType: "git",
      source: "https://example.com/skills/corptie-collaboration"
    };
    const store = fixtureStore([userSkill, remoteSkill]);
    await seedDevelopmentFixtures({
      store, now: () => "2026-11-24T00:00:00.000Z", marker, enabled: false, cleanupLegacySkills: true
    });

    assert.deepEqual([...store.registry.keys()].sort(), ["skill:remote-bundled", "skill:user-owned"]);
  });
});
