import { requireKnowledgeStore } from "./knowledgeCommandPort.mjs";
export class AsyncContextReadService {
  constructor({ store }) { this.store = requireKnowledgeStore(store); }
  execute({ tool, arguments: args = {}, metadata } = {}) {
    // Tool Host callbacks and cancellation state stay outside the database Worker.
    return this.store.readContextOperation({
      tool,
      arguments: args,
      metadata: {
        sessionId: metadata?.sessionId,
        logicalSessionId: metadata?.logicalSessionId
      }
    });
  }
}
