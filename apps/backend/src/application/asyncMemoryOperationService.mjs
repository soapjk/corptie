import { presentMemory } from "./memoryOperationService.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

export class AsyncMemoryOperationService {
  constructor({ store, hubService, recallService }) {
    this.store = requireKnowledgeStore(store); this.hubService = hubService; this.recallService = recallService;
  }
  async execute({ tool, actorId, agentId, metadata, arguments: args = {} } = {}) {
    // Host callbacks stay in this process. Only memory operation data crosses the Worker boundary.
    const input = {
      tool, actorId: actorId ?? agentId, arguments: args,
      metadata: { sessionId: metadata?.sessionId, logicalSessionId: metadata?.logicalSessionId,
        projectId: metadata?.projectId, workerSessionId: metadata?.workerSessionId }
    };
    if (["corptie_memory_search", "corptie.memory.search"].includes(input.tool)) {
      const { scopes } = await this.store.readMemoryToolContext(input);
      const recall = this.recallService ? await this.recallService.explicitSearch(String(args.intent ?? ""), scopes,
        { deepRecall: args.deep_recall === true }) : null;
      const memories = recall?.memories ?? await this.hubService.retrieveMemory(String(args.intent ?? ""), scopes,
        { allowEmbedding: args.deep_recall === true });
      const result = { scopes, count: memories.length, memories: memories.map(presentMemory) };
      if (recall) { const { memories: _memories, ...metadata } = recall; result.recall = metadata; }
      return result;
    }
    if (["corptie_memory_get", "corptie_memory_list"].includes(input.tool)) return this.store.readMemoryToolOperation(input);
    const result = await knowledgeCommand(this.store, "executeMemoryToolOperation", [input]);
    if (result?.rejected) throw Object.assign(new Error(result.error.message), result.error);
    return result;
  }
}
