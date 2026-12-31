export function createSessionProviderAttachments({
  store, collaborationCore, ensureCollaborationAgentForSession,
  sessionToolMetadata, toolHostService, projectChatContextService
}) {
  async function claudeRuntimeOptionsForSession(providerSessionId) {
    let agent = await collaborationCore.getAgentForSession(providerSessionId);
    if (!agent) {
      agent = await ensureCollaborationAgentForSession(await store.getSession(providerSessionId));
    }
    const session = await store.getSession(providerSessionId);
    const metadata = await sessionToolMetadata(session);
    if (!agent) return {};
    return (await toolHostService.prepareSession("claude-sdk", {
      actorId: agent.agentId,
      ...metadata
    }))?.providerAttachment ?? {};
  }

  async function collaborationThreadOptionsForSession(sessionId, options = {}) {
    if (!sessionId) return {};
    const session = await store.getSession(sessionId);
    const agent = await collaborationCore.getAgentForSession(sessionId)
      ?? await ensureCollaborationAgentForSession(session);
    if (!agent?.agentId) return {};
    const metadata = await sessionToolMetadata(session);
    if (options.candidateBindingId) {
      const current = !toolHostService.usesFixedGateway?.("codex-app-server") && metadata.logicalSessionId && options.sourceBindingId
        ? await store.getSessionToolCatalogMaterialization(
            metadata.logicalSessionId,
            options.sourceBindingId
          )
        : null;
      delete metadata.providerBindingId;
      metadata.purpose = options.purpose ?? "session-recovery";
      if (current) {
        metadata.desiredToolDomains = current.desiredDomains
          .map((domain) => domain?.domainId)
          .filter(Boolean);
      }
    }
    const prepared = await toolHostService.prepareSession("codex-app-server", {
      actorId: agent.agentId,
      ...metadata
    }, { candidateBindingId: options.candidateBindingId });
    return prepared?.providerAttachment ?? {};
  }

  async function projectChatInstructions(metadata) {
    if (metadata?.sessionKind !== "projectChat" || !metadata.projectId) return "";
    const session = metadata.sessionId ? { id: metadata.sessionId } : null;
    const providerSwitch = metadata.purpose === "provider-switch" ? metadata.providerSwitch : null;
    return (await projectChatContextService.build(metadata.projectId, session, providerSwitch)).prompt;
  }

  async function withProjectChatCodexContext(options, metadata) {
    const context = await projectChatInstructions(metadata);
    if (!context) return options;
    return {
      ...options,
      developerInstructions: [options?.developerInstructions, context].filter(Boolean).join("\n\n")
    };
  }

  async function withProjectChatClaudeContext(options, metadata) {
    const context = await projectChatInstructions(metadata);
    if (!context) return options;
    const systemPrompt = options?.systemPrompt ?? { type: "preset", preset: "claude_code", append: "" };
    return {
      ...options,
      systemPrompt: {
        ...systemPrompt,
        append: [systemPrompt.append, context].filter(Boolean).join("\n\n")
      }
    };
  }

  return Object.freeze({
    claudeRuntimeOptionsForSession, collaborationThreadOptionsForSession,
    withProjectChatCodexContext, withProjectChatClaudeContext
  });
}
