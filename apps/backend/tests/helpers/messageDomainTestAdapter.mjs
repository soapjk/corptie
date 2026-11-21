import { messageDomainHandlers } from "../../src/store/messageDomainCommands.mjs";
import { messageDomainOperations } from "../../src/store/messageDomainContract.mjs";

// Explicit in-process adapter for synchronous repository fixtures only. It is
// never imported by production composition and offers no raw SQL/RPC escape.
export function messageDomainTestAdapter(store) {
  return Object.freeze(Object.fromEntries(Object.entries(messageDomainOperations).map(([name, operation]) => [name,
    async (...args) => {
      const execute = () => messageDomainHandlers[name]
        ? messageDomainHandlers[name](store, ...args) : store[name](...args);
      return operation.kind === "write" && store.runInTransaction ? store.runInTransaction(execute) : execute();
    }
  ])));
}
