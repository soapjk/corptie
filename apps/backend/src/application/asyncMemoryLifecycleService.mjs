import { memoryLifecycleDomainMethods } from "../store/knowledgeDomainContract.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";
export class AsyncMemoryLifecycleService {
  constructor({ store }) { this.store = requireKnowledgeStore(store); }
}
for (const name of Object.keys(memoryLifecycleDomainMethods)) {
  const method = `memoryLifecycle${name[0].toUpperCase()}${name.slice(1)}`;
  Object.defineProperty(AsyncMemoryLifecycleService.prototype, name, { value: function (...args) {
    return knowledgeCommand(this.store, method, args);
  } });
}
