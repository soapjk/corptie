import { sceneDomainMethods } from "../store/knowledgeDomainContract.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "../application/knowledgeCommandPort.mjs";

export class AsyncSceneApplicationService {
  constructor({ store }) { this.store = requireKnowledgeStore(store); }
  listForSession(sessionId) { return this.store.readSessionSceneList(sessionId); }
  readViewForSession(sessionId, instanceId, viewId, options) { return this.store.readSessionSceneView(sessionId, instanceId, viewId, options); }
}
for (const [name, kind] of Object.entries(sceneDomainMethods)) {
  const method = `scene${name[0].toUpperCase()}${name.slice(1)}`;
  Object.defineProperty(AsyncSceneApplicationService.prototype, name, { value: function (...args) {
    return kind === "read" ? this.store.query(method, args) : knowledgeCommand(this.store, method, args);
  } });
}
