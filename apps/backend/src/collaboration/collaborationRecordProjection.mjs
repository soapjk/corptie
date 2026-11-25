export function agentFromRow(row, store, sessionReference = null) {
  const selectedSessionId = typeof sessionReference === "string"
    ? sessionReference
    : sessionReference?.logicalSessionId ?? sessionReference?.legacySessionId ?? row.current_session_id;
  const logical = selectedSessionId
    ? (store.getLogicalSession(selectedSessionId) ?? store.getLogicalSessionByLegacySessionId(selectedSessionId))
    : null;
  const selectedProviderSessionId = logical?.legacySessionId ?? selectedSessionId;
  const selectedSession = selectedProviderSessionId ? store.getSession(selectedProviderSessionId) : null;
  const currentSession = row.current_session_id ? store.getSession(row.current_session_id) : null;
  const workIds = store.listWorks()
    .filter((work) => (work.contributorAgentIds ?? []).includes(row.agent_id))
    .map((work) => work.id);
  return {
    agentId: row.agent_id,
    name: row.name,
    sessionName: logical?.sessionName ?? selectedSession?.title ?? null,
    sessionId: logical?.logicalSessionId ?? selectedSession?.id ?? null,
    providerSessionId: selectedSession?.id ?? null,
    description: row.description,
    role: row.role,
    agentKind: row.agent_kind ?? "user",
    systemPrompt: row.system_prompt ?? "",
    status: "available",
    capabilities: parseJson(row.capabilities_json, []),
    currentSessionId: row.current_session_id || null,
    currentWorkId: currentSession?.workId ?? null,
    currentTaskId: currentSession?.taskId ?? null,
    workIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function serviceFromRow(row) {
  return {
    serviceId: row.service_id,
    name: row.name,
    description: row.description,
    ownerAgentId: row.owner_agent_id,
    currentVersion: row.current_version || null,
    status: row.status,
    endpoint: row.endpoint || null,
    repositoryRoot: row.repository_root || null,
    metadata: parseJson(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}
