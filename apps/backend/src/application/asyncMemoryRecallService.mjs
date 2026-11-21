import { MemoryRecallService } from "./memoryRecallService.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

export const memoryVersionStamp = memory => ({ id: memory.id, version: memory.version, updatedAt: memory.updated_at });
export class AsyncMemoryRecallService extends MemoryRecallService {
  constructor(options) { super({ ...options, store: requireKnowledgeStore(options.store) }); }
  visibleSnapshot(scope) { return this.store.readMemoryRecallSnapshot(scope); }
  recordDecision(input) {
    return knowledgeCommand(this.store, "commitMemoryRecall", [{ ...input,
      candidates: input.candidates.map(memoryVersionStamp), selected: input.selected.map(memoryVersionStamp) }]);
  }
  applicablePreferences(scope = {}, profile = {}) { return knowledgeCommand(this.store, "commitMemoryApplicablePreferences", [scope, profile]); }
  markInjection(recall, status) { return knowledgeCommand(this.store, "commitMemoryInjection", [{ id: recall?.id, status }]); }
  hasStartupRecall(sessionId) { return this.store.readMemoryStartupRecall(sessionId); }
}
