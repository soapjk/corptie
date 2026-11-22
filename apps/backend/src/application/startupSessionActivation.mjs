export async function activateStartupSessions({
  store, readSettings = () => store.settings(), developmentPreview,
  corptieCodexRuntimePaths, corptieClaudeRuntimePaths,
  publishProviderEventOutbox, workspaceContinuationCoordinator,
  providerEventPublisher, feishuGateway, taskSummaryService,
  configureChoiceParserRuntime, seedSessions, runtimeActivity,
  enableMockSessions
}) {
  // Native Provider processes inherit isolated Corptie runtime homes.
  process.env.CODEX_HOME = corptieCodexRuntimePaths.codexHome;
  process.env.CLAUDE_CONFIG_DIR = corptieClaudeRuntimePaths.configDir;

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
