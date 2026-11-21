import { MemoryExtractionScheduler } from "./memoryExtractionScheduler.mjs";
import { memorySchedulerMethods } from "../store/memoryDomainContract.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

export class AsyncMemoryExtractionScheduler extends MemoryExtractionScheduler {
  constructor({ store, ...options }) {
    requireKnowledgeStore(store);
    const port = Object.fromEntries(Object.entries(memorySchedulerMethods).map(([name, kind]) => {
      const method = `memoryScheduler${name[0].toUpperCase()}${name.slice(1)}`;
      return [name, (...args) => kind === "read" ? store.query(method, args) : knowledgeCommand(store, method, args)];
    }));
    super({ ...options, store: Object.freeze(port) });
  }
}
