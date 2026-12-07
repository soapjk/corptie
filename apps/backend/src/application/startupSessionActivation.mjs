export async function activateStartupSessions({
  developmentPreview,
  publishProviderEventOutbox, workspaceContinuationCoordinator,
  providerEventPublisher, feishuGateway, taskSummaryService,
  seedSessions, runtimeActivity,
  enableMockSessions
}) {
  // Install consumers before replaying durable notifications.
  if (!developmentPreview) providerEventPublisher.addSessionEventListener(event => feishuGateway.handleSessionEvent(event));
  providerEventPublisher.addSessionEventListener((event) => taskSummaryService.onSessionEvent(event));
  if (!developmentPreview) {
    await providerEventPublisher.start();
    await workspaceContinuationCoordinator.recover();
  }
  if (!developmentPreview && enableMockSessions) {
    seedSessions();
    runtimeActivity.startMockTimer();
  }
}
