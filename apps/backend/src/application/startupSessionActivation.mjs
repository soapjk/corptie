export async function activateStartupSessions({
  store, readSettings = () => store.settings(), storedSessionsAtStartup, developmentPreview, environmentName,
  corptieCodexRuntimePaths, corptieClaudeRuntimePaths,
  ensureAgentWorkDir, ensureCollaborationAgentForSession,
  publishProviderEventOutbox, workspaceContinuationCoordinator,
  providerEventPublisher, feishuGateway, taskSummaryService,
  configureChoiceParserRuntime, seedSessions, runtimeActivity,
  enableMockSessions
}) {
  // Native Provider processes inherit isolated Corptie runtime homes.
  process.env.CODEX_HOME = corptieCodexRuntimePaths.codexHome;
  process.env.CLAUDE_CONFIG_DIR = corptieClaudeRuntimePaths.configDir;

  for (const agent of developmentPreview ? [] : await store.listAgents()) {
    try {
      await ensureAgentWorkDir(agent, { environmentName });
    } catch (error) {
      console.warn(`[agent-workdir] failed to ensure work dir for ${agent.agentId}: ${error?.message ?? error}`);
    }
  }
  for (const session of developmentPreview ? [] : storedSessionsAtStartup) {
    await ensureCollaborationAgentForSession(session);
  }
  // Install consumers before replaying durable notifications.
  providerEventPublisher.addSessionEventListener((event) => feishuGateway.handleSessionEvent(event));
  providerEventPublisher.addSessionEventListener((event) => taskSummaryService.onSessionEvent(event));
  if (!developmentPreview) {
    await providerEventPublisher.start();
    await workspaceContinuationCoordinator.recover();
  }
  if (!developmentPreview) configureChoiceParserRuntime({
    ...(readSettings().choiceParser ?? {}),
    agentProxy: readSettings().agentProxy
  });
  if (!developmentPreview && enableMockSessions) {
    seedSessions();
    runtimeActivity.startMockTimer();
  }
}
