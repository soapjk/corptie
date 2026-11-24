import { writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";

// Development fixtures exist to exercise Agent Profiles and the Agent Skill
// assignment UI. They deliberately seed Agents only: the built-in collaboration
// protocol is discovered through the Corptie skill gateway and must never be
// registered as a user-installable Skill, otherwise the same document shows up
// twice (once as `builtin:` and once as a package) and a user "uninstall" looks
// like it removed a capability that is actually still there.
export async function seedDevelopmentFixtures({
  store, now, marker, enabled, cleanupLegacySkills = false
}) {
  if (cleanupLegacySkills) await removeLegacyBundledSkillRegistrations(store);
  if (!enabled) return;

  const designAgent = await store.getAgent("agent:development-design") ?? await store.createAgent({
    id: "agent:development-design",
    name: "产品设计",
    description: "用于验证 Agent Profile、长文本与 Memory 的开发样例。",
    systemPrompt: "梳理用户目标，输出清晰、可验证的产品方案。",
    capabilities: ["product", "ux", "research"]
  });
  const engineeringAgent = await store.getAgent("agent:development-engineering") ?? await store.createAgent({
    id: "agent:development-engineering",
    name: "开发验证",
    description: "用于验证聊天 Session 与 Task Worker 共用同一 Agent 的开发样例。",
    systemPrompt: "实现变更，运行相关测试，并给出可复现证据。",
    capabilities: ["swiftui", "backend", "testing"]
  });
  await store.setAgentRegistrySkills(designAgent.agentId, []);
  await store.setAgentRegistrySkills(engineeringAgent.agentId, []);
  await writeFile(marker, `${JSON.stringify({ schemaVersion: 1, seededAt: now() })}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  console.log(`[development-fixtures] seeded agents=2 skills=0 database=${store.dbPath}`);
}

// Earlier builds registered the bundled collaboration directory as a local
// Skill package. Those rows point at a path that no longer exists, so drop them
// instead of leaving a dead entry in the Skill list. Only the bundled protocol
// location matches; a Skill the user installed themselves is never touched.
async function removeLegacyBundledSkillRegistrations(store) {
  for (const skill of await store.listRegistrySkills()) {
    if (!isBundledCollaborationSource(skill)) continue;
    try {
      await store.deleteRegistrySkill(skill.skillId);
      console.log(`[development-fixtures] removed legacy bundled Skill registration id=${skill.skillId}`);
    } catch (error) {
      console.warn(`[development-fixtures] legacy bundled Skill cleanup skipped id=${skill.skillId} reason=${error?.code ?? error?.message ?? "unknown"}`);
    }
  }
}

function isBundledCollaborationSource(skill) {
  if (skill?.sourceType !== "local") return false;
  const source = String(skill.source ?? "");
  return basename(source) === "corptie-collaboration" && basename(dirname(source)) === "skills";
}
