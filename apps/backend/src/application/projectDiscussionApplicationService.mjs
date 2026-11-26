/** Shared Project discussion creation, independent of client layout and Provider implementation.
 * Transport authentication remains at the caller. Agent IDs identify resources, not actors.
 * One service instance per backend serializes creation per Project, including startup repair.
 * This is not a durable command receipt; device transports still need their own journal.
 */
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";

export class ProjectDiscussionApplicationService {
  constructor({ projectService, launch }) {
    this.projectService = projectService;
    this.launch = launch;
    this.pending = new Map();
  }

  async validate({ projectId, agentId, providerId }) {
    const project = await this.projectService.getProject(projectId);
    if (typeof agentId !== "string" || !agentId.trim()) throw coded("INVALID_INPUT", "agentId is required.", 400);
    const agent = await this.projectService.store.getAgent(agentId.trim());
    if (!agent) throw coded("AGENT_NOT_FOUND", "Agent not found.", 404);
    if (!(project.contributorAgentIds ?? []).includes(agent.agentId)) {
      throw coded("AGENT_OUTSIDE_PROJECT", "只有挂载在当前项目下的 Agent 才能创建项目 Chat Session。", 403);
    }
    if (typeof providerId !== "string" || !providerId.trim()) throw coded("INVALID_INPUT", "providerId is required.", 400);
    return { project, agent, providerId: providerId.trim() };
  }

  async open(input) {
    if (input.title != null && input.title !== "") validateEntityName(input.title, "title", "Chat");
    const pending = this.pending.get(input.projectId);
    if (pending) {
      // Never let an overlapping click become a second launch, even on failure.
      await this.validate(input);
      const result = await pending;
      await this.validate(input);
      return { session: result.session, created: false };
    }
    // Defer launch until the promise is registered, including synchronous callbacks.
    const operation = Promise.resolve().then(async () => {
      const context = await this.validate(input);
      const existing = await this.projectService.store.getProjectChatSession(input.projectId);
      if (existing) return { session: existing, created: false };
      if (typeof this.launch !== "function") throw coded("CAPABILITY_UNAVAILABLE", "Project discussion creation is unavailable.", 503);
      const session = await this.launch({
        ...context,
        title: optionalText(input.title),
        prompt: optionalText(input.prompt)
      });
      return { session, created: true };
    });
    this.pending.set(input.projectId, operation);
    try { return await operation; }
    finally { if (this.pending.get(input.projectId) === operation) this.pending.delete(input.projectId); }
  }

  async ensure(projectId, providerId) {
    const pending = this.pending.get(projectId);
    if (pending) return (await pending).session;
    const project = await this.projectService.getProject(projectId);
    const existing = await this.projectService.store.getProjectChatSession(projectId);
    if (existing) return existing;
    const agent = (await Promise.all((project.contributorAgentIds ?? []).map(id => this.projectService.store.getAgent(id)))).find(Boolean);
    if (!agent) throw coded("PROJECT_CONTRIBUTOR_REQUIRED", "创建项目 Chat 需要至少一个有效的 Contributor Agent。", 400);
    return (await this.open({ projectId, agentId: agent.agentId, providerId, title: generatedEntityTitle(`${project.name}_Chat`) })).session;
  }
}

function optionalText(value) { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function coded(code, message, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
