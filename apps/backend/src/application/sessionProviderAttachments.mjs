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
    if (options.prospectiveBinding === true) {
      const logical = metadata.logicalSessionId
        ? await store.getLogicalSession(metadata.logicalSessionId)
        : null;
      const current = logical?.activeBinding?.bindingId
        ? await store.getSessionToolCatalogMaterialization(
            logical.logicalSessionId,
            logical.activeBinding.bindingId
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
    });
    const attachment = prepared?.providerAttachment ?? {};
    const receipt = prepared?.materialization?.record?.providerReceipt ?? null;
    if (!receipt?.providerRevision
      || !receipt?.providerDefinitionsHash
      || !Number.isSafeInteger(receipt?.providerDefinitionsCount)
      || !receipt?.providerObservationKind) return attachment;
    return {
      ...attachment,
      dynamicToolConfirmation: {
        providerRevision: receipt.providerRevision,
        providerDefinitionsHash: receipt.providerDefinitionsHash,
        providerContractHash: receipt.providerContractHash,
        providerDefinitionsCount: receipt.providerDefinitionsCount,
        providerObservationKind: receipt.providerObservationKind
      }
    };
  }

  async function withPersistedCodexToolConfirmation(reference, attachment = {}) {
    const logicalSessionId = reference?.logicalSessionId
      ?? reference?.metadata?.session?.external?.logicalSessionId
      ?? null;
    const providerBindingId = reference?.bindingId ?? reference?.providerBindingId ?? null;
    if (!logicalSessionId || !providerBindingId) return attachment;
    const record = await store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
    const receipt = record?.providerReceipt ?? null;
    if (!receipt?.providerRevision
      || !receipt?.providerDefinitionsHash
      || !Number.isSafeInteger(receipt?.providerDefinitionsCount)
      || !receipt?.providerObservationKind) return attachment;
    return {
      ...attachment,
      dynamicToolConfirmation: {
        providerRevision: receipt.providerRevision,
        providerDefinitionsHash: receipt.providerDefinitionsHash,
        providerContractHash: receipt.providerContractHash,
        providerDefinitionsCount: receipt.providerDefinitionsCount,
        providerObservationKind: receipt.providerObservationKind
      }
    };
  }

  async function projectChatInstructions(metadata) {
    return metadata?.sessionKind === "projectChat" && metadata?.projectId
      ? (await projectChatContextService.build(metadata.projectId,metadata.sessionId?{id:metadata.sessionId}:null)).prompt
      : "";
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
    withPersistedCodexToolConfirmation, withProjectChatCodexContext, withProjectChatClaudeContext
  });
}
