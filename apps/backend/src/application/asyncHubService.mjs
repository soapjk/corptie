import { HubService } from "./hubService.mjs";
import { isTrustedMemory } from "./memoryRecallService.mjs";
import { memoryVersionStamp } from "./asyncMemoryRecallService.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

export class AsyncHubService extends HubService {
  constructor(options) { super({ ...options, store: requireKnowledgeStore(options.store) }); }
  async retrieveMemory(intent, scope = {}, options = {}) {
    const snapshot = await this.store.readMemoryRecallSnapshot(scope);
    const candidates = snapshot.memories.filter(memory => memory.promotion_status === "active" && isTrustedMemory(memory));
    const ranked = await this.rankMemory(String(intent ?? "").trim(), candidates, { allowEmbedding: options.allowEmbedding !== false });
    const selected = ranked.filter(entry => entry.score > 0).slice(0, Math.max(1, Math.min(100, Number(options.limit) || 20)))
      .map(entry => memoryVersionStamp(entry.memory));
    return knowledgeCommand(this.store, "commitMemorySelection", [{ scope, scopeProof: snapshot.scopeProof, selected,
      touch: options.touch !== false }]);
  }
  readEmbedding(memory) { return this.store.readMemoryEmbeddingSnapshot(memoryVersionStamp(memory)); }
  commitEmbedding(memory, vector) { return knowledgeCommand(this.store, "commitMemoryEmbedding", [memoryVersionStamp(memory), vector]); }
  search(intent, scope = {}, options = {}) { return knowledgeCommand(this.store, "searchMemoryHub", [intent, scope, options]); }
  discover(intent, scope = {}) { return this.store.readHubDiscovery(intent, scope); }
  proposeSkill(draft, options) { return knowledgeCommand(this.store, "proposeMemorySkill", [draft, options]); }
  registerActiveTool(...args) { return knowledgeCommand(this.store, "registerMemoryTool", args); }
  listActiveTools(sessionId) { return this.store.readActiveMemoryTools(sessionId); }
}
