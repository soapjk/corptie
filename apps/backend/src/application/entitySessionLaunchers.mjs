import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";
import { resolve } from "node:path";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { taskExecutionPrompt } from "./taskAcceptance.mjs";
import { defaultSessionTitleForAgent, defaultSessionTitleForTask } from "../utils/sessionTitles.mjs";
import { ensureAgentWorkDir } from "../runtime/agentWorkDir.mjs";

// Application launch workflows; Provider selection stays in the shared registry.
export function createEntitySessionLaunchers({
  store, projectService, collaborationCore, projectChatContextService, projectDiscussionService,
  agentProviderRegistry, environmentName, resolveSessionProviderId, createSessionThroughApplication
}) {
  async function createProviderProjectSession({
    assigneeAgentId,
    assigneeName,
    workerSessionId,
    taskTitle,
    projectId,
    providerId: requestedProviderId,
    title,
    model,
    reasoningLevel,
    serviceTier,
    creationScene,
    prompt: requestedPrompt,
    workingDirectory = null,
    autoUniqueTitle = false,
    sandbox = null,
    approvalPolicy = null,
    runtimeWorkspaceRoots = null,
    deferInitialPromptUntilBound = false,
    deferToolHostFinalization = false,
    reservedSessionId = null,
    forkSource = null,
    startupTiming = null,
    runtimeWarmup,
    observePerformance = () => {}
  }) {
    const providerId = resolveSessionProviderId(requestedProviderId);
    if (!providerId) {
      const error = new Error(`Session Provider（${requestedProviderId ?? "未设置"}）暂不支持执行。`);
      error.code = "PROVIDER_UNSUPPORTED";
      throw error;
    }
    const cwd = typeof workingDirectory === "string" && workingDirectory.trim()
      ? resolve(workingDirectory.trim())
      : null;
    if (!cwd) {
      const error = new Error("Worker Session creation requires an authoritative prepared ExecutionSpace binding.");
      error.code = "START_EXECUTION_SPACE_BINDING_REQUIRED";
      throw error;
    }
    const prompt = deferInitialPromptUntilBound ? "" : (typeof requestedPrompt === "string" && requestedPrompt.trim())
      || taskExecutionPrompt(await projectService.getWorkerSession(workerSessionId));

    const phaseStartedAt = performance.now();
    const session = await createSessionThroughApplication(
      providerId,
      {
        cwd,
        title,
        defaultTitle: defaultSessionTitleForTask(taskTitle, assigneeName),
        prompt,
        agent: assigneeName,
        sessionKind: "worker",
        autoUniqueTitle,
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(Array.isArray(runtimeWorkspaceRoots) ? { runtimeWorkspaceRoots } : {})
      },
      {
        source: "entity",
        creationScene,
        reservedSessionId,
        actorId: assigneeAgentId,
        projectId,
        workerSessionId,
        sessionKind: "worker",
        deferToolHostFinalization,
        ...(startupTiming ? { startupTiming } : {}),
        ...(runtimeWarmup ? { runtimeWarmup } : {}),
        forkSource
      }
    );
    observePerformance("providerSessionCreateMs", performance.now() - phaseStartedAt);
    return session;
  }

  // 实体层自由对话入口：任意 Agent 均可创建，不绑定具体项目或 Task。
  // 与 startup coordinator 的低层 Session 构造端口复用 createSessionThroughApplication。
  // cwd 不再由客户端提供，而是取自该 Agent 独占的 work_dir；Task Worker 仍走权威
  // Project Session startup coordinator，并使用 Task ExecutionSpace。
  // Only local onboarding can create an explicitly authorized guide Session.
  // Ordinary chats and forks never derive permissions from their Role.
  async function launchFirstRunSession(providerId) {
    const agent = await store.createAgent({ name: "Corptie" });
    return launchChat({ agent, providerId, title: agent.name, prompt: "" },
      sessionId => store.grantSessionCapability(sessionId, "platform.manage"));
  }

  async function launchChat({ agent, providerId: requestedProviderId, title, prompt, model, reasoningLevel, serviceTier, sandbox, approvalPolicy, autoUniqueTitle = false, deferToolHostFinalization = false }, onBound) {
    const providerId = resolveSessionProviderId(requestedProviderId, "chat");
    if (!providerId) {
      const error = new Error(`Session Provider（${requestedProviderId ?? "未设置"}）暂不支持执行。`);
      error.code = "PROVIDER_UNSUPPORTED";
      throw error;
    }
    const cwd = await ensureAgentWorkDir(agent, { environmentName });
    const session = await createSessionThroughApplication(
      providerId,
      {
        cwd,
        title,
        defaultTitle: defaultSessionTitleForAgent(agent.name),
        autoUniqueTitle,
        prompt,
        model,
        ...(sandbox && { sandbox, approvalPolicy }),
        ...(reasoningLevel && { reasoningLevel }),
        ...(serviceTier && { serviceTier }),
        agent: agent.name,
        sessionKind: "assistantChat"
      },
      { source: "agent", actorId: agent.agentId, deferToolHostFinalization },
      async created => {
        await collaborationCore.bindSession({ agentId: agent.agentId, sessionId: created.id });
        await onBound?.(created.id);
      }
    );
    return session;
  }

  async function launchProjectChatSession({ agent, project, providerId: requestedProviderId, title, prompt: requestedPrompt }) {
    if (!project.contributorAgentIds.includes(agent.agentId)) {
      const error = new Error("只有挂载在当前项目下的 Agent 才能创建项目 Chat Session。");
      error.code = "AGENT_OUTSIDE_PROJECT";
      throw error;
    }
    const providerId = resolveSessionProviderId(requestedProviderId, "projectChat");
    if (!providerId) {
      const error = new Error(`Session Provider（${requestedProviderId ?? "未设置"}）暂不支持执行。`);
      error.code = "PROVIDER_UNSUPPORTED";
      throw error;
    }
    const workspacePath = await store.resolveWorkspaceRoot(project.workspaceId);
    const workspacePaths = workspacePath ? [workspacePath] : [];
    const cwd = workspacePath ?? await ensureAgentWorkDir(agent, { environmentName });
    const openingPrompt = typeof requestedPrompt === "string" ? requestedPrompt.trim() : "";
    const prompt = openingPrompt
      ? (agentProviderRegistry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH)
          ? openingPrompt
          : `${(await projectChatContextService.build(project.id)).prompt}\n\nUser opening message:\n${openingPrompt}`)
      : undefined;
    const session = await createSessionThroughApplication(
      providerId,
      {
        cwd,
        title,
        defaultTitle: generatedEntityTitle(`${project.name}_Chat`),
        prompt,
        agent: agent.name,
        sessionKind: "projectChat",
        runtimeWorkspaceRoots: workspacePaths.length > 0 ? workspacePaths : [cwd]
      },
      { source: "project", actorId: agent.agentId, projectId: project.id, sessionKind: "projectChat" },
      async created => {
        await collaborationCore.bindSession({ agentId: agent.agentId, sessionId: created.id });
        return store.bindSessionToProject(created.id, project.id);
      }
    );
    return session;
  }

  async function ensureProjectChatSession(project) {
    return projectDiscussionService.ensure(project.id, resolveSessionProviderId(null, "projectChat"));
  }

  async function reconcileProjectChatsAtStartup() {
    for (const project of await projectService.listProjects()) {
      if (await store.getProjectChatSession(project.id)) continue;
      try {
        const session = await ensureProjectChatSession(project);
        console.log(`[project-chat] backfilled project=${project.id} session=${session.id}`);
      } catch (error) {
        console.warn(`[project-chat] backfill skipped project=${project.id} code=${error.code ?? "PROJECT_CHAT_CREATE_FAILED"} error=${error.message}`);
      }
    }
  }

  return {
    createProviderProjectSession, launchAgentSession: input => launchChat(input), launchFirstRunSession, launchProjectChatSession,
    ensureProjectChatSession, reconcileProjectChatsAtStartup
  };
}
