import { logError, logHttpFailure } from "../utils/errorDiagnostics.mjs";
import { requestRoleId } from "../utils/sessionRequestHeaders.mjs";
import { desktopUserIdentity } from "../application/desktopChatCreationHttp.mjs";

export function handleCollaborationHttpRequest({
  request,
  response,
  url,
  core,
  sessionCollaborationService,
  sessionChannelService,
  onChannelRequestStaged,
  onChannelRequestResolved,
  onChannelMessageCreated,
  onListWorkspaces,
  onCreateWorktree,
  onSwitchWorkspace,
  onMemoryOperation,
  onSearchMemory,
  onSearchSkills,
  onLoadSkill,
  onReportWorkerSessionAcceptance
}) {
  const isInternal = url.pathname.startsWith("/internal/collaboration/");
  const isProductApi = url.pathname === "/collaboration/overview"
    || url.pathname.startsWith("/collaboration/channels/")
    || url.pathname.startsWith("/collaboration/channel-requests/")
    || url.pathname.startsWith("/collaboration/confirmations/")
    || url.pathname === "/collaboration/services"
    || url.pathname.startsWith("/collaboration/services/");
  if (!isInternal && !isProductApi) return false;

  Promise.resolve()
    .then(async () => {
      if (isProductApi) {
        return handleProductRequest({ request, response, url, core, sessionChannelService,
          onChannelRequestResolved, onChannelMessageCreated });
      }
      const sessionMetadata = memoryMetadata(request);
      if (request.method === "POST" && ["/internal/collaboration/worker-sessions/children/create", "/internal/collaboration/worker-sessions/children/instruct"].includes(url.pathname)) {
        const coordinator = sessionCollaborationService?.taskCoordinationService;
        if (!coordinator) throw apiError("CAPABILITY_UNAVAILABLE", "Coordination unavailable.", 503);
        const input = await readJson(request);
        const create = url.pathname.endsWith("/create");
        if (create && !Array.isArray(input.items)) throw apiError("INVALID_INPUT", "Expected a list of children.", 400);
        const items = create ? input.items.map(item => ({ ...item, action: "create" })) : [{ ...input, action: "send" }];
        return sendJson(response, 202, await coordinator.acceptDispatch(dispatchMetadata(request, sessionMetadata), { items }));
      }
      if (request.method === "POST" && url.pathname === "/internal/collaboration/worker-sessions/children/deliver") {
        const coordinator = sessionCollaborationService?.taskCoordinationService;
        if (!coordinator) throw apiError("CAPABILITY_UNAVAILABLE", "Coordination unavailable.", 503);
        return sendJson(response, 202, await coordinator.deliverChild(dispatchMetadata(request, sessionMetadata), await readJson(request)));
      }
      if (request.method === "POST" && url.pathname === "/internal/collaboration/worker-sessions/reclaim") {
        const coordinator = sessionCollaborationService?.taskCoordinationService;
        if (!coordinator) throw apiError("CAPABILITY_UNAVAILABLE", "Coordination unavailable.", 503);
        const metadata = dispatchMetadata(request, sessionMetadata);
        const { requestKey, workerSessionIds, all } = await readJson(request);
        if (typeof requestKey !== "string" || !requestKey.trim() || requestKey.length > 100)
          throw apiError("INVALID_INPUT", "A request key is required.", 400);
        if (all === true && workerSessionIds === undefined)
          return sendJson(response, 202, await coordinator.reclaimAll(metadata, { requestKey }));
        if (all !== undefined || !Array.isArray(workerSessionIds) || !workerSessionIds.length || workerSessionIds.length > 100 ||
            workerSessionIds.some(id => typeof id !== "string" || !id.length) || new Set(workerSessionIds).size !== workerSessionIds.length)
          throw apiError("INVALID_INPUT", "Select direct children or request all direct children.", 400);
        const items = workerSessionIds.map(workerSessionId => ({
          action: "request_reclamation", workerSessionId, text: "回收直属子任务",
          idempotencyKey: `reclaim:${requestKey.length}:${requestKey}:${workerSessionId}`
        }));
        return sendJson(response, 202, await coordinator.acceptDispatch(metadata, { items }));
      }
      if (request.method === "POST" && url.pathname === "/internal/collaboration/worker-sessions/auto-reclaim") {
        const coordinator = sessionCollaborationService?.taskCoordinationService;
        if (!coordinator) throw apiError("CAPABILITY_UNAVAILABLE", "Coordination unavailable.", 503);
        return sendJson(response, 200, await coordinator.setAutoReclaim(dispatchMetadata(request, sessionMetadata), await readJson(request)));
      }
      if (request.method === "GET" && url.pathname === "/internal/collaboration/workspaces") {
        if (!onListWorkspaces) throw apiError("WORKSPACE_TOOLS_UNAVAILABLE", "Workspace tools are unavailable.", 503);
        return sendJson(response, 200, await onListWorkspaces(null, sessionMetadata));
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/worktrees") {
        if (!onCreateWorktree) throw apiError("WORKSPACE_TOOLS_UNAVAILABLE", "Workspace tools are unavailable.", 503);
        return sendJson(response, 201, await onCreateWorktree(null, await readJson(request), sessionMetadata));
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/workspaces/switch") {
        if (!onSwitchWorkspace) throw apiError("WORKSPACE_TOOLS_UNAVAILABLE", "Workspace tools are unavailable.", 503);
        return sendJson(response, 202, await onSwitchWorkspace(null, await readJson(request), sessionMetadata));
      }

      const sessionRead = request.method === "GET" && /^\/internal\/collaboration\/(?:session-capabilities|(?:worker-sessions|sessions|channels)(?:\/[^/]+)?)$/.test(url.pathname);
      const actorAgentId = sessionRead ? null : await requiredActor(request, core);

      if (request.method === "GET" && url.pathname === "/internal/collaboration/session-capabilities") {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Session collaboration tools are unavailable.", 503);
        return sendJson(response, 200, (await sessionCollaborationService.capabilities(sessionMetadata, actorAgentId)));
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/sessions") {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Session discovery is unavailable.", 503);
        return sendJson(response, 200, { sessions: (await sessionCollaborationService.discoverSessions(sessionMetadata, actorAgentId, {
          agentId: url.searchParams.get("agentId") || undefined,
          projectId: url.searchParams.get("projectId") || undefined,
          workerSessionId: url.searchParams.get("workerSessionId") || undefined,
          sessionKind: url.searchParams.get("sessionKind") || undefined
        })) });
      }

      const scopedSessionMatch = url.pathname.match(/^\/internal\/collaboration\/sessions\/([^/]+)$/);
      if (request.method === "GET" && scopedSessionMatch) {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Session discovery is unavailable.", 503);
        return sendJson(response, 200, { session: (await sessionCollaborationService.getSession(
          sessionMetadata, actorAgentId, decodeURIComponent(scopedSessionMatch[1])
        )) });
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/worker-sessions") {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Scoped Task tools are unavailable.", 503);
        return sendJson(response, 200, { workerSessions: (await sessionCollaborationService.listWorkerSessions(sessionMetadata, actorAgentId)) });
      }

      const scopedTaskMatch = url.pathname.match(/^\/internal\/collaboration\/worker-sessions\/([^/]+)$/);
      if (request.method === "GET" && scopedTaskMatch) {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Scoped Task tools are unavailable.", 503);
        return sendJson(response, 200, { task: (await sessionCollaborationService.getWorkerSession(
          sessionMetadata, actorAgentId, decodeURIComponent(scopedTaskMatch[1])
        )) });
      }

      // Retired clients may still attempt this URL. It can only stage a user
      // decision; no Agent-facing route can execute an unconfirmed deletion.
      if (request.method === "POST" && url.pathname === "/internal/collaboration/worker-sessions/delete-child") {
        if (!sessionCollaborationService) throw apiError("CAPABILITY_UNAVAILABLE", "删除确认暂不可用。", 503);
        return sendJson(response, 202, await sessionCollaborationService.requestChildDiscard(dispatchMetadata(request, sessionMetadata), actorAgentId, await readJson(request)));
      }
      if (request.method === "POST" && url.pathname === "/internal/collaboration/worker-sessions") {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Scoped Task tools are unavailable.", 503);
        const input = await readJson(request);
        if (input.parentWorkerSessionId != null) throw apiError("INVALID_INPUT", "Use child creation for a child Task.", 400);
        return sendJson(response, 201, await sessionCollaborationService.createWorkerSessionAndSession(
          dispatchMetadata(request, sessionMetadata), actorAgentId, input
        ));
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/task-relations") {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Scoped Task tools are unavailable.", 503);
        return sendJson(response, 201, { relationship: (await sessionCollaborationService.relateWorkerSessions(
          sessionMetadata, actorAgentId, await readJson(request)
        )) });
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/task-artifact-references") {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Scoped Artifact sharing is unavailable.", 503);
        return sendJson(response, 201, (await sessionCollaborationService.shareArtifact(
          sessionMetadata, actorAgentId, await readJson(request)
        )));
      }

      const scopedTaskAction = url.pathname.match(/^\/internal\/collaboration\/worker-sessions\/([^/]+)\/start$/);
      if (request.method === "POST" && scopedTaskAction) {
        if (!sessionCollaborationService) throw apiError("SESSION_COLLABORATION_UNAVAILABLE", "Scoped Task tools are unavailable.", 503);
        const input = await readJson(request);
        const workerSessionId = decodeURIComponent(scopedTaskAction[1]);
        if (input.workerSessionId !== workerSessionId) {
          throw apiError("TASK_REFERENCE_MISMATCH", "Project Session command Task does not match the HTTP resource.", 409);
        }
        const result = await sessionCollaborationService.startWorkerSession(sessionMetadata, actorAgentId, input);
        return sendJson(response, 200, result);
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/worker-sessions/acceptance") {
        if (!onReportWorkerSessionAcceptance) {
          throw apiError("TASK_ACCEPTANCE_UNAVAILABLE", "Task acceptance reporting is unavailable.", 503);
        }
        return sendJson(
          response,
          200,
          await onReportWorkerSessionAcceptance(actorAgentId, await readJson(request), sessionMetadata)
        );
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/memory/search") {
        if (!onMemoryOperation && !onSearchMemory) throw apiError("MEMORY_TOOLS_UNAVAILABLE", "Memory search is unavailable.", 503);
        const intent = String(url.searchParams.get("intent") ?? "").trim();
        return sendJson(response, 200, onMemoryOperation
          ? await onMemoryOperation(actorAgentId, "corptie_memory_search", { intent }, memoryMetadata(request))
          : await onSearchMemory(actorAgentId, intent));
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/memory") {
        if (!onMemoryOperation) throw apiError("MEMORY_TOOLS_UNAVAILABLE", "Memory tools are unavailable.", 503);
        return sendJson(response, 200, await onMemoryOperation(actorAgentId, "corptie_memory_list", {
          scope: url.searchParams.get("scope") || undefined,
          include_revoked: url.searchParams.get("includeRevoked") === "true"
        }, memoryMetadata(request)));
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/memory") {
        if (!onMemoryOperation) throw apiError("MEMORY_TOOLS_UNAVAILABLE", "Memory tools are unavailable.", 503);
        return sendJson(response, 201, await onMemoryOperation(
          actorAgentId,
          "corptie_memory_remember",
          await readJson(request),
          memoryMetadata(request)
        ));
      }

      const memoryActionMatch = url.pathname.match(/^\/internal\/collaboration\/memory\/([^/]+)\/(update|revoke)$/);
      if (request.method === "POST" && memoryActionMatch) {
        if (!onMemoryOperation) throw apiError("MEMORY_TOOLS_UNAVAILABLE", "Memory tools are unavailable.", 503);
        const input = await readJson(request);
        const memoryId = decodeURIComponent(memoryActionMatch[1]);
        const action = memoryActionMatch[2];
        return sendJson(response, 200, await onMemoryOperation(
          actorAgentId,
          action === "update" ? "corptie_memory_update" : "corptie_memory_revoke",
          { ...input, memory_id: memoryId },
          memoryMetadata(request)
        ));
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/skills/search") {
        if (!onSearchSkills) throw apiError("SKILL_TOOLS_UNAVAILABLE", "Skill search is unavailable.", 503);
        const intent = String(url.searchParams.get("intent") ?? "").trim();
        if (!intent) throw apiError("INVALID_INPUT", "intent is required.", 400);
        return sendJson(response, 200, await onSearchSkills(actorAgentId, intent, sessionMetadata));
      }

      const skillLoadMatch = url.pathname.match(/^\/internal\/collaboration\/skills\/([^/]+)$/);
      if (request.method === "GET" && skillLoadMatch) {
        if (!onLoadSkill) throw apiError("SKILL_TOOLS_UNAVAILABLE", "Skill loading is unavailable.", 503);
        return sendJson(response, 200, await onLoadSkill(actorAgentId, decodeURIComponent(skillLoadMatch[1]), sessionMetadata));
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/agents") {
        const requestedStatus = url.searchParams.get("status") || undefined;
        const sourceCapabilities = sessionCollaborationService && sessionMetadata.sessionId
          ? (await sessionCollaborationService.capabilities(sessionMetadata, actorAgentId))
          : null;
        return sendJson(response, 200, {
          agents: (await core.listAgents({ status: requestedStatus })).map((agent) => agent.agentId === actorAgentId && sourceCapabilities
            ? withAuthoritativeBinding(agent, sourceCapabilities)
            : agent),
          actorAgentId
        });
      }

      const agentMatch = url.pathname.match(/^\/internal\/collaboration\/agents\/([^/]+)$/);
      if (request.method === "GET" && agentMatch) {
        let agent = (await core.getAgent(decodeURIComponent(agentMatch[1])));
        if (!agent) throw apiError("AGENT_NOT_FOUND", "Agent was not found.", 404);
        if (agent.agentId === actorAgentId && sessionCollaborationService && sessionMetadata.sessionId) {
          agent = withAuthoritativeBinding(
            agent,
            (await sessionCollaborationService.capabilities(sessionMetadata, actorAgentId))
          );
        }
        return sendJson(response, 200, { agent, actorAgentId });
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/services") {
        return sendJson(response, 200, {
          services: (await core.listServices({
            roleId: url.searchParams.get("roleId") || undefined,
            status: url.searchParams.get("status") || undefined
          }))
        });
      }

      const serviceMatch = url.pathname.match(/^\/internal\/collaboration\/services\/([^/]+)$/);
      if (request.method === "GET" && serviceMatch) {
        const service = (await core.getService(decodeURIComponent(serviceMatch[1])));
        if (!service) throw apiError("SERVICE_NOT_FOUND", "Service was not found.", 404);
        return sendJson(response, 200, {
          service,
          consumers: (await core.listServiceConsumers(service.serviceId))
        });
      }

      if (request.method === "GET" && url.pathname === "/internal/collaboration/channels") {
        if (!sessionChannelService) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channels are unavailable.", 503);
        const statuses = url.searchParams.getAll("status");
        return sendJson(response, 200, { channels: (await sessionChannelService.listChannels(
          sessionMetadata.sessionId,
          { statuses: statuses.length ? statuses : undefined, limit: url.searchParams.get("limit") }
        )) });
      }

      const channelMatch = url.pathname.match(/^\/internal\/collaboration\/channels\/([^/]+)$/);
      if (request.method === "GET" && channelMatch) {
        if (!sessionChannelService) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channels are unavailable.", 503);
        const channelId = decodeURIComponent(channelMatch[1]);
        const channel = await sessionChannelService.getChannel(channelId);
        if (!channel) throw apiError("CHANNEL_NOT_FOUND", "Channel was not found.", 404);
        return sendJson(response, 200, {
          channel,
          ...(await sessionChannelService.listMessagePage(channelId, sessionMetadata.sessionId, {
            limit: url.searchParams.get("limit"),
            beforeCursor: url.searchParams.get("beforeCursor"), afterCursor: url.searchParams.get("afterCursor")
          }))
        });
      }

      const channelMessagesMatch = url.pathname.match(/^\/internal\/collaboration\/channels\/([^/]+)\/messages$/);
      if (request.method === "POST" && channelMessagesMatch) {
        if (!sessionChannelService) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channels are unavailable.", 503);
        const input = await readJson(request);
        const result = (await sessionChannelService.sendMessage({
          channelId: decodeURIComponent(channelMessagesMatch[1]),
          senderSessionId: sessionMetadata.sessionId,
          providerBindingId: sessionMetadata.providerBindingId,
          body: input.body, messageKind: input.messageKind, deliveryIntent: input.deliveryIntent,
          inReplyToMessageId: input.inReplyToMessageId, idempotencyKey: input.idempotencyKey
        }));
        announceChannelMessage(onChannelMessageCreated, result);
        return sendJson(response, 201, result);
      }

      const channelRevokeMatch = url.pathname.match(/^\/internal\/collaboration\/channels\/([^/]+)\/revoke$/);
      if (request.method === "POST" && channelRevokeMatch) {
        if (!sessionChannelService) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channels are unavailable.", 503);
        const input = await readJson(request);
        return sendJson(response, 200, { channel: (await sessionChannelService.revokeChannel(
          decodeURIComponent(channelRevokeMatch[1]), sessionMetadata.sessionId, input.reason,
          { type: "authenticated_session" }, sessionMetadata.providerBindingId
        )) });
      }

      if (request.method === "POST" && url.pathname === "/internal/collaboration/channel-requests") {
        if (!sessionChannelService || !sessionCollaborationService) {
          throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channel creation is unavailable.", 503);
        }
        const input = await readJson(request);
        const sourceCapabilities = (await sessionCollaborationService.capabilities(
          sessionMetadata, actorAgentId, { validateContext: true }
        ));
        let recipientSessionId = input.recipientSessionId ?? null;
        let aliasResolution = null;
        if (!recipientSessionId && input.recipientSessionName) {
          aliasResolution = (await resolveDirectRecipientAlias(core.store, input.recipientSessionName));
          if (aliasResolution.status === "ambiguous") throw recipientAliasError(aliasResolution);
          recipientSessionId = aliasResolution.session?.logicalSessionId ?? null;
        }
        if (recipientSessionId) {
          recipientSessionId = (await resolveChannelRecipientSession(
            sessionCollaborationService,
            sessionMetadata,
            actorAgentId,
            { ...input, recipientSessionId }
          )).sessionId;
        } else if (!input.targetProjectId || !input.sessionAgentId) {
          if (input.recipientSessionName) {
            throw recipientAliasError(aliasResolution);
          }
          throw apiError("SESSION_CREATION_RESOURCES_REQUIRED",
            "Supply an exact recipient Session, or targetProjectId plus sessionAgentId so Corptie can create the target TaskSession.", 400);
        }
        const channelRequest = (await sessionChannelService.requestChannel({
          ...input,
          requestingSessionId: sourceCapabilities.sourceSessionId,
          providerBindingId: sessionMetadata.providerBindingId,
          recipientSessionId
        }));
        if (channelRequest.status === "sent") {
          announceChannelMessage(onChannelMessageCreated, channelRequest);
          return sendJson(response, 201, { request: channelRequest });
        }
        // An idempotent retry can return an already resolved request. It is
        // never a new authorization prompt, nor permission to re-send it.
        if (channelRequest.status !== "pending") return sendJson(response, 201, { request: channelRequest });
        try {
          await onChannelRequestStaged?.(channelRequest);
        } catch (error) {
          (await sessionChannelService.failRequest(channelRequest.requestId, error));
          throw error;
        }
        return sendJson(response, 201, { request: channelRequest });
      }

      throw apiError("NOT_FOUND", "Collaboration endpoint was not found.", 404);
    })
    .catch((error) => {
      logError("collaborationHttpApi.request", error);
      sendJson(response, error.statusCode ?? statusForCode(error.code), {
        error: safeCollaborationErrorMessage(error),
        code: error.code ?? "COLLABORATION_ERROR",
        ...(typeof error.stage === "string" ? { stage: error.stage } : {}),
        ...(safeCollaborationErrorDetails(error) ? { details: safeCollaborationErrorDetails(error) } : {})
      });
    });
  return true;
}

function announceChannelMessage(listener, receipt) {
  if (listener) Promise.resolve().then(() => listener(receipt)).catch(error =>
    console.error("Channel message committed; recipient wake failed", receipt.message?.messageId, error));
}

export async function resolveChannelRecipientSession(service, metadata, actorId, input = {}) {
  const recipientSessionId = typeof input.recipientSessionId === "string"
    ? input.recipientSessionId.trim()
    : "";
  if (!recipientSessionId) {
    throw apiError("RECIPIENT_SESSION_ID_REQUIRED", "recipientSessionId is required.", 400);
  }
  const recipient = (await service.getSession(metadata, actorId, recipientSessionId));
  const mismatches = [];
  if (input.targetProjectId && recipient.projectId !== input.targetProjectId) mismatches.push("target_project_id");
  if (input.sessionAgentId && recipient.agentId !== input.sessionAgentId) mismatches.push("session_agent_id");
  if (input.workerSessionId && recipient.workerSessionId !== input.workerSessionId) mismatches.push("worker_session_id");
  if (mismatches.length > 0) {
    throw apiError(
      "CHANNEL_TARGET_RESOURCE_MISMATCH",
      `The exact Channel recipient Session does not match: ${mismatches.join(", ")}.`,
      409
    );
  }
  return recipient;
}

function safeCollaborationErrorMessage(error) {
  if (String(error?.code ?? "").startsWith("START_") && error?.stage && error.stage !== "validation") {
    return `Project Session startup failed during ${error.stage}.`;
  }
  return String(error?.message ?? "Collaboration operation failed.")
    .replace(/(token|secret|password|authorization)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 1000);
}

async function resolveDirectRecipientAlias(store, input) {
  const requestedName = String(input ?? "").trim();
  const normalizedName = requestedName.replace(/^[@＠]\s*/, "");
  const matches = (await store.query("readCoordinationRecipientAlias",[normalizedName]));
  if (matches.length === 1) {
    return { status: "resolved", requestedName, normalizedName, session: matches[0], candidates: [] };
  }
  return {
    status: matches.length > 1 ? "ambiguous" : "not_found",
    requestedName,
    normalizedName,
    session: null,
    candidates: matches.map((session) => ({
      sessionId: session.logicalSessionId,
      sessionName: session.sessionName,
      archived: session.archived === true
    }))
  };
}

function recipientAliasError(resolution) {
  const ambiguous = resolution.status === "ambiguous";
  const error = apiError(
    ambiguous ? "RECIPIENT_SESSION_ALIAS_AMBIGUOUS" : "RECIPIENT_SESSION_NOT_FOUND",
    ambiguous
      ? `More than one Session matches ${resolution.requestedName}; discover Sessions and retry with recipient_session_id.`
      : `No active Session is named ${resolution.requestedName}; discover Sessions before retrying.`,
    ambiguous ? 409 : 404
  );
  error.details = {
    resolution: resolution.status,
    requestedSessionName: resolution.requestedName,
    normalizedSessionName: resolution.normalizedName,
    candidates: resolution.candidates,
    nextAction: "corptie_sessions_discover"
  };
  return error;
}

function safeCollaborationErrorDetails(error) {
  if (error?.creationRecovery && typeof error.creationRecovery.workerSessionId === "string") {
    const value = error.creationRecovery;
    return { workerSessionId: value.workerSessionId, parentWorkerSessionId: value.parentWorkerSessionId, startupOperationId: value.startupOperationId,
      phase: value.phase, retryable: value.retryable === true, nextAction: "read_task_then_retry_same_request" };
  }
  if (!["RECIPIENT_SESSION_ALIAS_AMBIGUOUS", "RECIPIENT_SESSION_NOT_FOUND"].includes(error?.code)) return null;
  return error.details && typeof error.details === "object" ? error.details : null;
}

function dispatchMetadata(request, metadata) {
  const providerBindingId = headerText(request, "x-corptie-provider-binding-id");
  if (!providerBindingId) throw apiError("STALE_SESSION_ROUTE", "Dispatch requires the current Session binding.", 409);
  return { ...metadata, providerBindingId };
}

function memoryMetadata(request) {
  return {
    sessionId: headerText(request, "x-corptie-session-id"),
    providerBindingId: headerText(request, "x-corptie-provider-binding-id"),
    projectId: headerText(request, "x-corptie-project-id") || headerText(request, "x-corptie-work-id"),
    workerSessionId: headerText(request, "x-corptie-worker-session-id")
  };
}

function withAuthoritativeBinding(agent, capabilities) {
  return {
    ...agent,
    sessionId: capabilities.sourceSessionId,
    providerSessionId: capabilities.providerSessionId,
    currentSessionId: capabilities.sourceSessionId,
    currentProjectId: capabilities.projectId,
    currentWorkerSessionId: capabilities.workerSessionId,
    runtimeBinding: {
      authoritative: true,
      sessionId: capabilities.sourceSessionId,
      providerSessionId: capabilities.providerSessionId,
      sessionKind: capabilities.sessionKind,
      projectId: capabilities.projectId,
      workerSessionId: capabilities.workerSessionId
    }
  };
}

function headerText(request, name) {
  const value = request.headers?.[name];
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}

async function handleProductRequest({ request, response, url, core, sessionChannelService,
  onChannelRequestResolved, onChannelMessageCreated }) {
  if (request.method === "GET" && url.pathname === "/collaboration/overview") {
    return sendJson(response,200,await core.store.query('readCollaborationOverview',[Boolean(sessionChannelService)]));
  }

  const channelRequestMatch = url.pathname.match(/^\/collaboration\/channel-requests\/([^/]+)\/(confirm|reject)$/);
  if (request.method === "POST" && channelRequestMatch) {
    if (!onChannelRequestResolved) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Channel confirmation is unavailable.", 503);
    const resolved = await onChannelRequestResolved(
      decodeURIComponent(channelRequestMatch[1]), channelRequestMatch[2] === "confirm", { type: "desktop" }
    );
    return sendJson(response, 200, { request: resolved });
  }

  const compatibilityConfirmationMatch = url.pathname.match(/^\/collaboration\/confirmations\/([^/]+)\/(confirm|reject)$/);
  if (request.method === "POST" && compatibilityConfirmationMatch && sessionChannelService) {
    const requestId = decodeURIComponent(compatibilityConfirmationMatch[1]);
    if (sessionChannelService.hasPendingRequestRoute?.(requestId) || await sessionChannelService.getRequest(requestId)) {
      if (!onChannelRequestResolved) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Channel confirmation is unavailable.", 503);
      const resolved = await onChannelRequestResolved(
        requestId, compatibilityConfirmationMatch[2] === "confirm", { type: "desktop" }
      );
      return sendJson(response, 200, { request: resolved });
    }
  }

  const productChannelMatch = url.pathname.match(/^\/collaboration\/channels\/([^/]+)$/);
  if (request.method === "GET" && productChannelMatch) {
    if (!sessionChannelService) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channels are unavailable.", 503);
    const channelId = decodeURIComponent(productChannelMatch[1]);
    const channel = (await sessionChannelService.getChannel(channelId));
    if (!channel) throw apiError("CHANNEL_NOT_FOUND", "Channel was not found.", 404);
    return sendJson(response, 200, {
      channel,
      ...(await sessionChannelService.listMessagePage(channelId, channel.sessionAId, {
        limit: url.searchParams.get("limit") ?? 100,
        beforeCursor: url.searchParams.get("beforeCursor"), afterCursor: url.searchParams.get("afterCursor")
      }))
    });
  }

  const productChannelMessageMatch = url.pathname.match(/^\/collaboration\/channels\/([^/]+)\/messages$/);
  if (request.method === "POST" && productChannelMessageMatch) {
    if (!sessionChannelService) throw apiError("SESSION_CHANNEL_UNAVAILABLE", "Session Channels are unavailable.", 503);
    const input = await readJson(request);
    const result = (await sessionChannelService.sendMessage({
      channelId: decodeURIComponent(productChannelMessageMatch[1]), ...input
    }));
    announceChannelMessage(onChannelMessageCreated, result);
    return sendJson(response, 201, result);
  }

  if (request.method === "POST" && url.pathname === "/collaboration/services") {
    desktopUserIdentity(request);
    const input = await readJson(request);
    return sendJson(response, 201, { service: (await core.registerService(input)) });
  }

  const serviceMatch = url.pathname.match(/^\/collaboration\/services\/([^/]+)$/);
  if (request.method === "PATCH" && serviceMatch) {
    desktopUserIdentity(request);
    const input = await readJson(request);
    const serviceId = decodeURIComponent(serviceMatch[1]);
    return sendJson(response, 200, {
      service: (await core.updateService(serviceId, input))
    });
  }

  throw apiError("NOT_FOUND", "Collaboration product endpoint was not found.", 404);
}

async function requiredActor(request, core) {
  const actorAgentId = requestRoleId(request);
  if (!actorAgentId) throw apiError("ROLE_ID_REQUIRED", "A role resource reference is required.", 401);
  if (!(await core.getAgent(actorAgentId))) throw apiError("AGENT_NOT_FOUND", `Agent ${actorAgentId} was not found.`, 403);
  return actorAgentId;
}

function statusForCode(code) {
  if (["AGENT_NOT_FOUND", "SERVICE_NOT_FOUND", "TASK_NOT_FOUND", "DELIVERY_NOT_FOUND", "PROJECT_NOT_FOUND", "TASK_NOT_FOUND"].includes(code)) return 404;
  if (["ACTOR_NOT_AUTHORIZED", "SERVICE_OWNER_REQUIRED", "RECIPIENT_NOT_SERVICE_OWNER", "PROJECT_AGENT_NOT_AUTHORIZED", "MEMORY_SESSION_SCOPE_REQUIRED", "MEMORY_SCOPE_FORBIDDEN"].includes(code)) return 403;
  if (["INVALID_TASK_TRANSITION", "TASK_TERMINAL", "IDEMPOTENCY_CONFLICT", "MEMORY_IDEMPOTENCY_CONFLICT", "QUESTION_FOLLOWUP_REQUIRES_NEW_TASK", "PROJECT_BOUNDARY_REQUIRED", "TASK_PROJECT_MISMATCH", "TASK_AGENT_MISMATCH", "TASK_TERMINAL", "RESOURCE_VERSION_CONFLICT"].includes(code)) return 409;
  if (["MEMORY_PERSISTENCE_FAILED", "MEMORY_IDEMPOTENCY_RECORD_INVALID"].includes(code)) return 500;
  return 400;
}

function apiError(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw apiError("INVALID_JSON", "Request body must be valid JSON.", 400);
  }
}

function sendJson(response, status, payload) {
  if (response.headersSent) return;
  logHttpFailure("collaborationHttpApi.response", response, status, payload);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}
