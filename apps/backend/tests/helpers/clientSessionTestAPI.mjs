import { after } from "node:test";
import { AsyncCorptieStore } from "../../src/store/asyncCorptieStore.mjs";
import { ClientImageUploads } from "../../src/application/clientImageUploads.mjs";
import { ClientSessionAPI as ApplicationClientSessionAPI } from "../../src/application/clientSessionAPI.mjs";
import { messageDomainTestAdapter } from "./messageDomainTestAdapter.mjs";

export * from "../../src/application/clientSessionAPI.mjs";

// Legacy synchronous repository fixtures inject an explicit test-only domain
// adapter. Production always supplies the central asynchronous Store port.
export class ClientSessionAPI extends ApplicationClientSessionAPI {
  constructor(options) {
    super({ ...options, messageStore: options.messageStore ?? (options.store?.command ? options.store : messageDomainTestAdapter(options.store)),
      imageUploads: options.imageUploads ?? testImageUploads(options.store) });
  }
}


// Image tests exercise the real asynchronous central Worker without making
// every unrelated client-API fixture start a pool. Test hooks reap all handles.
function testImageUploads(store) {
  let uploads;
  async function instance() {
    if (!uploads) {
      const port = new AsyncCorptieStore({ dbPath: store.dbPath, configPath: store.configPath,
        dataRoot: store.dataRoot, config: store.config, readConcurrency: 1, unrefWhenIdle: true });
      after(() => port.close());
      uploads = (async () => { await port.initialize(); return new ClientImageUploads(port); })();
    }
    return uploads;
  }
  return Object.freeze(Object.fromEntries(["begin", "status", "append", "resolve", "remove", "cleanup"].map(method =>
    [method, async (...args) => (await instance())[method](...args)])));
}
