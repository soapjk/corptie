import { sessionWorkspacePath } from "../utils/workspacePaths.mjs";
import { defaultSessionTitleForWorkspace } from "../utils/sessionTitles.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";

export function createSessionCreationOperation({
  store, sessionApplicationService, sessionForkService, sessionTitleReservations,
  desiredToolDomainIds, assertDirectory, emitEvent, sendUnifiedSessionMessage
}) {
  const { reserveSessionTitle } = sessionTitleReservations;
  async function createSessionThroughApplication(providerId, input = {}, context = {}, bindBeforeReady = null) {
    const shadow = ["coordination-shadow", "coordination-request"].includes(context.source);
    if (input.sessionKind === "worker" && !shadow && (!context.workerSessionId || !context.reservedSessionId)) {
      throw Object.assign(new Error("任务会话须先预留启动身份。"), { code: "START_REFERENCE_INVALID", statusCode: 409 });
    }
    if (context.forkSource && (input.prompt?.trim() || context.actorId !== context.forkSource.session.agentId
        || (context.projectId ?? null) !== (context.forkSource.session.projectId ?? null)
        || providerId !== context.forkSource.reference.providerId || context.parentLogicalSessionId
        || context.parentWorkerSessionId || shadow
        || (input.sessionKind === "worker" && context.workerSessionId === context.forkSource.reference.logicalSessionId))) {
      throw Object.assign(new Error("分支启动上下文与来源不符。"), { code: "FORK_START_FORBIDDEN", statusCode: 403 });
    }
    if (context.forkSource && !sessionApplicationService.toolHostService?.usesFixedGateway?.(providerId)) {
      const reference = context.forkSource.reference;
      const materialization = await store.getSessionToolCatalogMaterialization(reference.logicalSessionId, reference.bindingId);
      context = { ...context, desiredToolDomains: desiredToolDomainIds(materialization) };
    }
    if (input.title != null && input.title !== "") validateEntityName(input.title, "title", "Chat");
    const cwd = sessionWorkspacePath(input.cwd);
    await assertDirectory(cwd);
    const requestedTitle = typeof input.title === "string" ? input.title.trim() : "";
    const defaultTitle = typeof input.defaultTitle === "string" ? input.defaultTitle.trim() : "";
    const baseTitle = requestedTitle || generatedEntityTitle(defaultTitle || defaultSessionTitleForWorkspace(cwd));
    const reserved = context.reservedSessionId ? await store.getSession(context.reservedSessionId) : null;
    if (input.sessionKind === "worker" && !shadow && (!reserved?.awaitingStartupBinding
        || reserved.id !== context.reservedSessionId || reserved.sessionKind !== "worker"
        || (context.forkSource && reserved.parentLogicalSessionId)
        || reserved.workerSessionId !== context.workerSessionId || reserved.logicalSessionId !== context.workerSessionId
        || reserved.projectId !== context.projectId || reserved.agentId !== context.actorId)) {
      throw Object.assign(new Error("任务会话的启动预留已变更。"), { code: "SESSION_BINDING_CHANGED", statusCode: 409 });
    }
    const title = reserved?.title ?? (requestedTitle && input.autoUniqueTitle !== true
      ? baseTitle
      : await sessionTitleReservations.availableTitle(baseTitle));
    const {
      defaultTitle: _defaultTitle,
      autoUniqueTitle: _autoUniqueTitle,
      prompt: initialPromptValue,
      ...providerInput
    } = input;
    const prepared = {
      ...providerInput,
      cwd,
      title
    };
    const releaseTitle = await reserveSessionTitle(title, reserved?.id);
    try {
      const createdSession = await sessionApplicationService.createSession(providerId, prepared, context);
      // Worker targets were reserved in the fork claim. Chat learns its target
      // here. Both publish SessionStarted only after the history commit.
      if (context.forkSource && context.forkRequestId && input.sessionKind === "assistantChat") {
        await sessionForkService.recordTarget(context.forkRequestId, createdSession.id);
      }
      let session = input.sessionKind
        ? (await store.setSessionKind(createdSession.id, input.sessionKind, context.actorId) ?? {
            ...createdSession,
            sessionKind: input.sessionKind,
            agentId: context.actorId ?? null
          })
        : createdSession;
      if (bindBeforeReady) session = await bindBeforeReady(session) ?? session;
      if (!shadow && !context.forkSource) emitEvent("SessionStarted", {
        session,
        provider: providerId,
        source: { type: context.source ?? "application" }
      });
      const initialPrompt = typeof initialPromptValue === "string" ? initialPromptValue.trim() : "";
      if (initialPrompt) {
        await sendUnifiedSessionMessage(session.id, initialPrompt, {
          type: "session-initialization",
          origin: context.source ?? "application"
        });
      }
      return await store.getSession(session.id) ?? session;
    } finally {
      releaseTitle();
    }
  }

  return { createSessionThroughApplication };
}
