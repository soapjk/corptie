import { requireKnowledgeStore } from "./knowledgeCommandPort.mjs";
export class AsyncContextReadService {
  constructor({ store }) { this.store = requireKnowledgeStore(store); }
  execute(input = {}) { return this.store.readContextOperation(input); }
}
