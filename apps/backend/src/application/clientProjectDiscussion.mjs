import { createHash } from "node:crypto";
import { deviceError } from "./clientDeviceAuthority.mjs";

async function project(api, id) {
  if (typeof id !== "string" || !id.trim() || id.length > 512) throw deviceError("INVALID_PROJECT_ID", 400);
  const value = await api.store.getProject(id);
  if (!value) throw deviceError("PROJECT_NOT_FOUND", 404);
  return value;
}

export async function clientDiscussionOptions(api, identity, projectId) {
  await project(api, projectId);
  if (!api.projectDiscussion) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  const catalog = await api.projectDiscussion.options();
  const current = await project(api, projectId);
  const providers = (catalog.providers ?? []).filter(row => typeof row.id === "string").map(row => ({
    id: row.id, name: typeof row.name === "string" ? row.name : row.id,
    available: row.available === true, reason: row.available === true ? null : "PROVIDER_CAPABILITY_UNAVAILABLE"
  }));
  const result = { schemaVersion: 1, project: { id: current.id, name: current.name },
    agents: (await Promise.all((current.contributorAgentIds ?? []).map(id => api.store.getAgent(id)))).filter(Boolean)
      .map(agent => ({ id: agent.agentId, name: agent.name })), providers,
    defaultProviderId: providers.some(row => row.id === catalog.defaultProviderId && row.available) ? catalog.defaultProviderId : null };
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) throw deviceError("CATALOG_TOO_LARGE", 413);
  return result;
}

/** Device-only boundary; creation and concurrent Project deduplication use the Mac service.
 * No source Session exists yet. Receipts therefore use an empty source sessionId;
 * only discussionResult identifies the resulting Session. No initial turn is sent.
 */
export async function openClientDiscussion(api, identity, projectId, input, revalidateIdentity) {
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["requestId", "agentId", "providerId"].includes(key))
      || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId)
      || ["agentId", "providerId"].some(key => typeof input[key] !== "string" || !input[key].trim() || input[key].length > 512)
      || typeof projectId !== "string" || !projectId.trim() || projectId.length > 512) {
    throw deviceError("INVALID_DISCUSSION_CREATION", 400);
  }
  const fingerprint = createHash("sha256").update(JSON.stringify(["open_project_discussion", projectId, input.requestId, input.agentId, input.providerId])).digest("hex");
  const existing = await api.messageStore.readClientCommandReceipt(identity.deviceId, input.requestId);
  if (existing) {
    if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    return api.receipt(identity, input.requestId);
  }
  const options = await clientDiscussionOptions(api, identity, projectId);
  if (revalidateIdentity) {
    const current = revalidateIdentity();
    if (current.deviceId !== identity.deviceId) throw deviceError("INVALID_CREDENTIAL", 401);
    identity = current;
  }
  if (!options.providers.some(row => row.id === input.providerId && row.available)) throw deviceError("PROVIDER_CAPABILITY_UNAVAILABLE", 409);
  if (!((await project(api, projectId)).contributorAgentIds ?? []).includes(input.agentId)) throw deviceError("AGENT_OUTSIDE_PROJECT", 403);
  if (!(await api.store.getAgent(input.agentId))) throw deviceError("AGENT_NOT_FOUND", 404);
  const claim = await api.messageStore.claimClientCommandReceipt({ principal: identity.deviceId, requestId: input.requestId,
    sessionId: "", kind: "open_project_discussion", fingerprint });
  if (!claim.inserted) return api.receipt(identity, input.requestId);
  const key = `${identity.deviceId}:${input.requestId}`;
  api.inFlight.add(key);
  try {
    const result = await api.projectDiscussion.open({ projectId, agentId: input.agentId, providerId: input.providerId });
    if (typeof result?.session?.id !== "string" || !result.session.id || result.session.projectId !== projectId
        || result.session.sessionKind !== "projectChat" || typeof result.created !== "boolean") throw new Error("Invalid discussion result");
    await api.update(identity.deviceId, input.requestId, "completed", null,
      { projectId, sessionId: result.session.id, created: result.created });
  } catch {
    // Provider failure may follow a partial creation; never automatically dispatch again.
    await api.update(identity.deviceId, input.requestId, "unknown", "DISCUSSION_CREATION_OUTCOME_UNCERTAIN");
  } finally { api.inFlight.delete(key); }
  return api.receipt(identity, input.requestId);
}
