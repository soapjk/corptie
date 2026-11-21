import { MemoryExtractor } from "./memoryExtractor.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

// Model and text batching stay on the host. All authoritative reads and the
// source/version/scope revalidation plus commit run in the central DB Worker.
export class AsyncMemoryExtractor extends MemoryExtractor {
  constructor({ store, ...options }) {
    requireKnowledgeStore(store);
    super({ ...options, store, readWindow: input => store.readMemoryExtractionWindow(input),
      readCandidates: input => store.readMemoryExtractionCandidates(input) });
  }
  readLegacyClassificationPage() { return this.store.readLegacyMemoryClassificationPage(); }
  commitLegacyClassifications(value) { return knowledgeCommand(this.store, "commitLegacyMemoryClassification", [value]); }
  extractionProgress(sessionId, backfill = false) { return this.store.readMemoryExtractionProgress(sessionId, backfill); }
  resolveExecutionScope(sessionId, scope) { return this.store.readMemoryExecutionScope(sessionId, scope); }
  commitExtraction(value) { return knowledgeCommand(this.store, "commitMemoryExtraction", [value]); }
}
