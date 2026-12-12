function unsupported(operation) {
  return Object.assign(new Error(`The ACP agent did not advertise ${operation}.`), {
    code: "CAPABILITY_UNSUPPORTED"
  });
}

export async function openAcpSession(connection, { cwd, sessionId, mcpServers = [], fork = false, systemPrompt, additionalDirectories, metadata, forkMessageId }) {
  const { agent, handshake } = connection;
  const capabilities = handshake.agentCapabilities ?? {};
  const sessionCapabilities = capabilities.sessionCapabilities ?? {};
  const params = { cwd, mcpServers };
  if (systemPrompt) {
    if (!sessionCapabilities.systemPrompt) throw unsupported("systemPrompt");
    params.systemPrompt = systemPrompt;
  }
  if (additionalDirectories?.length) {
    if (!sessionCapabilities.additionalDirectories) throw unsupported("additionalDirectories");
    params.additionalDirectories = additionalDirectories;
  }
  if (metadata) params._meta = metadata;
  if (forkMessageId) {
    if (!fork) throw new Error("A fork point requires a fork request");
    params._meta = { ...metadata, jetbrains: { air: { fork: { version: 1, messageId: forkMessageId } } } };
  }
  let method = "session/new";
  if (fork || sessionId) {
    params.sessionId = sessionId;
    if (fork && sessionId && sessionCapabilities.fork) method = "session/fork";
    else if (fork) throw unsupported("session/fork");
    else if (sessionCapabilities.resume) method = "session/resume";
    else if (capabilities.loadSession) method = "session/load";
    else throw unsupported("session/load");
  }
  for (const server of mcpServers) {
    if (server.type && server.type !== "stdio" && !capabilities.mcpCapabilities?.[server.type]) {
      throw unsupported(`MCP transport ${server.type}`);
    }
  }
  // A resume/load RPC that never answers used to leave every Session queued
  // on the shared Codex execution chain with no error. Bound the RPC so the
  // caller can settle the dispatch instead of waiting forever.
  const setup = await agent.request(method, params, {
    cancellationSignal: AbortSignal.timeout(60_000),
    stopWaitingOnCancel: true
  });
  const id = setup.sessionId ?? sessionId;
  if (!id || (fork && id === sessionId)) throw new Error(`Invalid ${method} session identity`);
  return {
    id, setup,
    prompt: (prompt, metadata) => agent.request("session/prompt", { sessionId: id, prompt, ...(metadata && { _meta: metadata }) }),
    cancel: metadata => agent.notify("session/cancel", { sessionId: id, ...(metadata && { _meta: metadata }) }),
    steer(prompt) {
      if (!handshake._meta?.steering?.supported) throw unsupported("steering");
      return agent.request("_session/steering", {
        sessionId: id, prompt, _meta: { steering: { idleBehavior: "promptRequired" } }
      });
    },
    setConfig(configId, value) {
      const params = { sessionId: id, configId, value };
      if (typeof value === "boolean") params.type = "boolean";
      return agent.request("session/set_config_option", params);
    },
    setModel: modelId => agent.request("session/set_model", { sessionId: id, modelId }),
    setMode: modeId => agent.request("session/set_mode", { sessionId: id, modeId })
  };
}
