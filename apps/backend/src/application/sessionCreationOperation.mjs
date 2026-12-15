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
      if (context.forkSource) {
        const operationId = context.forkRequestId ?? (await sessionForkService.forTask(context.taskId))?.request_id;
        if (operationId) await sessionForkService.recordTarget(operationId, createdSession.id);
      }
      let session = input.sessionKind
        ? (await store.setSessionKind(createdSession.id, input.sessionKind, context.actorId) ?? {
            ...createdSession,
            sessionKind: input.sessionKind,
            agentId: context.actorId ?? null
          })
        : createdSession;
      if (bindBeforeReady) session = await bindBeforeReady(session) ?? session;
      if (!["coordination-shadow", "coordination-request"].includes(context.source)) emitEvent("SessionStarted", {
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
