import { randomUUID } from "node:crypto";
import { captureDispatchDecision } from "../store/dispatchMemoryAudit.mjs";
import { MemoryRecallService } from "./memoryRecallService.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

export const memoryVersionStamp = memory => ({ id: memory.id, version: memory.version, updatedAt: memory.updated_at });
export class AsyncMemoryRecallService extends MemoryRecallService {
  constructor(options) { super({ ...options, store: requireKnowledgeStore(options.store) }); }
  forDispatch(records) {
    return new DispatchRecallService({ store: this.store, hubService: this.hubService }, records);
  }
  visibleSnapshot(scope, omitPreferences = false) { return this.store.readMemoryRecallSnapshot(scope, omitPreferences); }
  recordDecision(input) {
    return knowledgeCommand(this.store, "commitMemoryRecall", [{ ...input,
      candidates: input.candidates.map(memoryVersionStamp), selected: input.selected.map(memoryVersionStamp) }]);
  }
  applicablePreferences(scope = {}, profile = {}, intent = "") { return knowledgeCommand(this.store, "commitMemoryApplicablePreferences", [scope, profile, intent]); }
  markInjection(recall, status) { return knowledgeCommand(this.store, "commitMemoryInjection", [{ id: recall?.id, status }]); }
  hasStartupRecall(sessionId) { return this.store.readMemoryStartupRecall(sessionId); }
}

// A dispatch-local collector. Explicit memory searches retain their own lifecycle.
class DispatchRecallService extends AsyncMemoryRecallService {
  constructor(options, records) {
    super(options);
    this.records = records;
  }
  async applicablePreferences(scope, profile, intent = "") {
    const { selected, diagnostics } = await this.store.readDispatchPreferences(scope, profile, intent);
    return selected.length ? this.preferenceDecision(scope, selected, diagnostics) : null;
  }
  recordDecision(input) {
    const id = `memory-recall:${randomUUID()}`;
    this.records.push({ ...captureDispatchDecision(input), id });
    return { id, phase: input.phase, mode: input.mode, reason: input.reason, memories: input.selected };
  }
  markInjection(recall, status) {
    const record = this.records.find(entry => entry.id === recall.id);
    if (record) record.status = status;
  }
}
