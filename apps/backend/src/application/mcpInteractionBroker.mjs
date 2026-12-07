import { randomUUID } from "node:crypto";
import { elicitationInput, elicitationResponse } from "./structuredInteraction.mjs";

// Downstream MCP requests belong to one live Session invocation, never to a Role.
export class McpInteractionBroker {
  constructor({ store, emitEvent = () => {}, publishSessionItem = () => {}, timeoutMs = 300_000 }) {
    Object.assign(this, { store, emitEvent, publishSessionItem, timeoutMs });
    this.pending = new Map();
    this.sessionGrants = new Map();
  }

  async request({ metadata, request, signal }) {
    const userInput = elicitationInput(request);
    if (!userInput) throw Object.assign(new Error("Unsupported MCP approval envelope."), { code: "INVALID_USER_INPUT_ANSWER" });
    if (signal?.aborted) return { action: "cancel" };
    const { logical, binding, session, turnId } = await this.store.readMcpInteractionRoute(metadata);
    if (!turnId) throw Object.assign(new Error("MCP approval requires an active turn."), { code: "MCP_TURN_REQUIRED" });
    if (signal?.aborted) return { action: "cancel" };
    const grantKey = this.grantKey(metadata, request);
    if (grantKey && this.sessionGrants.has(grantKey)) return { action: "accept", content: {}, _meta: { persist: "session" } };
    const id = `mcp-input:${randomUUID()}`;
    const item = { id, type: "userInput", status: "pending", turnId, bindingId: binding.bindingId,
      title: "MCP 请求授权", userInput, rawMetadataJSON: JSON.stringify({ userInput }), createdAt: new Date().toISOString() };
    const {promise, resolve} = Promise.withResolvers();
    const entry = { metadata, request, sessionId: session.id, bindingId: binding.bindingId,
      logicalSessionId: logical.logicalSessionId, resolve, signal, turnId, grantKey, item };

    this.pending.set(id, entry);
    entry.creation = this.store.createMcpInteractionItem(metadata, item);
    entry.cancel = () => { void this.finish(id, { action: "cancel" }, "cancelled"); };
    entry.timer = setTimeout(entry.cancel, this.timeoutMs);
    entry.timer.unref?.();
    signal?.addEventListener("abort", entry.cancel, {once: true});
    if (signal?.aborted) entry.cancel();
    try {
      if (this.pending.has(id)) this.publishSessionItem(session.id, item);
      await entry.creation;
      if (this.pending.has(id)) this.emitEvent("SessionUserInputRequested", { sessionId: session.id, item }, { sessionId: session.id });
    } catch (error) {
      this.publishSessionItem(session.id, {...item, status:"expired"});
      this.pending.delete(id);
      clearTimeout(entry.timer);
      signal?.removeEventListener("abort", entry.cancel);
      throw error;
    }
    return promise;
  }

  owns(itemId) { return this.pending.has(itemId); }

  async respond(reference, input) {
    const entry = this.pending.get(input.itemId);
    if (!entry || entry.sessionId !== reference.sessionId || entry.bindingId !== reference.bindingId) {
      throw Object.assign(new Error("MCP approval is no longer pending."), { code: "USER_INPUT_NOT_PENDING" });
    }
    const result = elicitationResponse(entry.request, input);
    const status = result.action === "cancel" ? "cancelled" : "submitted";
    if (!await this.finish(input.itemId, result, status)) {
      throw Object.assign(new Error("MCP approval could not be recorded."), { code: "MCP_INTERACTION_PERSISTENCE_FAILED" });
    }
    if (result.action === "accept" && result._meta?.persist === "session" && entry.grantKey) {
      this.sessionGrants.set(entry.grantKey, entry.logicalSessionId);
      if (this.sessionGrants.size > 256) this.sessionGrants.delete(this.sessionGrants.keys().next().value);
    }
    return this.store.getSession(entry.sessionId);
  }

  async finish(id, result, status) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort", entry.cancel);
    const command = {sessionId: entry.sessionId, bindingId: entry.bindingId, turnId: entry.turnId, itemId: id, status, metadata: entry.metadata};
    try {
      this.publishSessionItem(entry.sessionId, {...entry.item,status});
      await entry.creation;
      await this.store.settleMcpInteractionItem(command);
      this.emitEvent("SessionUserInputResponded", { sessionId: entry.sessionId, itemId: id, status }, { sessionId: entry.sessionId });
      entry.resolve(result);
      return true;
    } catch (error) {
      entry.resolve({ action: "cancel" });
      if (status === "submitted" && error.code === "MCP_INTERACTION_STALE") {
        await this.store.settleMcpInteractionItem({...command, status:"expired"});
        throw error;
      }
      console.warn("[mcp-interaction] projection failed", error?.code ?? "PERSISTENCE_FAILED");
      return false;
    }
  }

  grantKey(metadata, request) {
    const meta = request._meta ?? request.meta;
    if (!metadata?.mcpServerKey || meta?.connector_id !== "computer-use"
      || typeof meta.tool_params?.app !== "string" || !meta.persist?.includes("session")) return null;
    return JSON.stringify([metadata.logicalSessionId, metadata.providerBindingId, metadata.mcpServerKey,
      meta.tool_params.app, meta.riskLevel ?? null]);
  }

  cancelSession(logicalSessionId, turnId = null, { revokeGrants = false } = {}) {
    if (revokeGrants) for (const [key, session] of this.sessionGrants) if (session === logicalSessionId) this.sessionGrants.delete(key);
    for (const [id, entry] of this.pending) {
      if (entry.logicalSessionId === logicalSessionId && (!turnId || entry.turnId === turnId)) {
        this.finish(id, { action: "cancel" }, "cancelled");
      }
    }
  }
}
