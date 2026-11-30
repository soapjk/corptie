import { SceneApplicationService } from "../scenes/sceneApplicationService.mjs";
import { ContextReadService } from "../application/contextReadService.mjs";
import { MemoryLifecycleService } from "../application/memoryLifecycleService.mjs";
import { sceneDomainMethods, memoryLifecycleDomainMethods } from "./knowledgeDomainContract.mjs";
import { assertWorker, runKnowledgeCommand, readKnowledgeOperationReceipt } from "./knowledgeDomainReceipts.mjs";

export function createKnowledgeDomain(store) {
  assertWorker();
  const scene = new SceneApplicationService({ store });
  const context = new ContextReadService({ store });
  const lifecycle = new MemoryLifecycleService({ store });
  const handlers = {
    readKnowledgeOperationReceipt: id => readKnowledgeOperationReceipt(store, id),
    readPendingKnowledgeEffects: (limit = 100) => store.selectAll(`SELECT outbox_id, payload_json FROM host_effect_outbox
      WHERE topic='knowledge-effects' AND status='pending' AND json_extract(payload_json,'$.owner')='knowledge'
      ORDER BY created_at, outbox_id LIMIT ?`, [Math.max(1, Math.min(100, Number(limit) || 100))])
      .map(row => ({ effectId: row.outbox_id, ...JSON.parse(row.payload_json) })),
    acknowledgeKnowledgeEffect: id => {
      store.db.run("DELETE FROM event_outbox WHERE outbox_id=? AND topic='knowledge-effects' AND json_extract(payload_json,'$.owner')='knowledge'", [id]);
      return true;
    },
    readContextOperation: input => context.execute(input),
    readSessionSceneList: sessionId => scene.listScenes().filter(value => scene.sessionCanAccess(value.instanceId, sessionId)),
    readSessionSceneView: (sessionId, instanceId, viewId, options) => {
      if (!scene.sessionCanAccess(instanceId, sessionId)) throw Object.assign(new Error("Session is not bound to this Scene."), { code: "SCENE_ACCESS_DENIED", statusCode: 403 });
      return scene.readView(instanceId, viewId, options);
    }
  };
  for (const [prefix, service, methods] of [["scene", scene, sceneDomainMethods], ["memoryLifecycle", lifecycle, memoryLifecycleDomainMethods]]) {
    for (const [name, kind] of Object.entries(methods)) {
      const method = `${prefix}${name[0].toUpperCase()}${name.slice(1)}`;
      handlers[method] = kind === "read" ? (...args) => service[name](...args)
        : request => runKnowledgeCommand(store, method, request, (...args) => {
          const input = args[0];
          if (prefix === "scene" && ["previewCommand", "executeCommand"].includes(name)
            && input?.sourceKind === "session" && !scene.sessionCanAccess(input.instanceId, input.sourceSessionId)) {
            throw Object.assign(new Error("Session is not bound to this Scene."), { code: "SCENE_ACCESS_DENIED", statusCode: 403 });
          }
          return service[name](...args);
        });
    }
  }
  return Object.freeze(handlers);
}
