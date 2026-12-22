import { coordinationSettingAction } from "./detailNativeBusinessProjection.mjs";
import { withDetailScope } from "./detailRequestScope.mjs";
import { DetailActionService, createDetailActionRegistry } from "./detailActionService.mjs";
import { createDetailBusinessActionPorts } from "./detailBusinessActionPorts.mjs";
import { detailV2CatalogOptions } from "./detailV2Catalog.mjs";
import { detailV2Hash } from "./detailSyncV2.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { DETAIL_NATIVE_BUSINESS_PROFILE } from "./detailNativeBusinessContract.mjs";
import { ClientInspectorAPI } from "./clientInspectorAPI.mjs";

/** Desktop and paired gateways must inject the same Task application operation. */
export function createLocalDetailBusinessActionService({ commandAPI, documentService, projectService, ...inspectorOptions }) {
  if (typeof projectService?.updateWorkerSession !== "function") throw new TypeError("Local Detail actions require ProjectApplicationService.updateWorkerSession.");
  return createDetailBusinessActionService({ commandAPI, documentService,
    inspector: new ClientInspectorAPI({ ...inspectorOptions,
      recoverCoordinationShadow: (...args) => projectService.recoverCoordinationShadow?.(...args),
      controlCoordinationRequest: (...args) => projectService.controlCoordinationRequest?.(...args),
      assertCoordinationCanEnable: task => projectService.assertCoordinationCanEnable?.(task),
      updateWorkerSession: (id, fields, task) => projectService.updateWorkerSession(id, fields, task) }) });
}

/** One host-owned action profile, never inferred from an ActionRequest. A
 * negotiation binding must select a new service instead of mutating this one. */
export function createDetailBusinessActionService({ commandAPI, inspector, documentService,
  catalog = "native-v2", clientCapabilities = [] }) {
  const native = catalog === DETAIL_NATIVE_BUSINESS_PROFILE;
  if (native && clientCapabilities.length) throw deviceError("DETAIL_CAPABILITIES_INVALID", 400);
  const profile = native ? { catalog, clientCapabilities: [] } : detailV2CatalogOptions({ catalog, clientCapabilities });
  const ports = createDetailBusinessActionPorts({ inspector, schedules: inspector.schedules });
  const artifactItem = (scope, target) => scope.nativeDocument?.cards.find(card => card.kind === "artifacts")
    ?.data.items.find(row => row.artifactId === target.id);
  if (native) ports["artifact.content"] = {
    authorize: async (scope, target) => {
      const current = inspector.scope(scope.sessionId, scope.identity);
      // A named grant on the authenticated card can authorize a shared
      // reference. The read itself rechecks this exact audience and pin.
      return Boolean(artifactItem(scope, target)?.referenceId || await inspector.artifact(current, target.id));
    },
    validateQuery: (scope, target, fields) => {
      const action = scope.nativeDocument?.cards.flatMap(card => card.actions).find(action => action.operation === "artifact.content" && action.target.id === target.id);
      const item = artifactItem(scope, target);
      return item?.readAvailable === true && action?.expectedResourceRevision === String(fields.version)
        && (fields.referenceId == null || item?.referenceId === fields.referenceId)
        && (!item?.contentHash || !fields.contentHash || item.contentHash === fields.contentHash);
    },
    read: (scope, target, fields) => {
      const current = inspector.scope(scope.sessionId, scope.identity);
      if (scope.identity.principalId === "local-user" && !scope.identity.deviceId) current.context = { ...current.context, actorId: scope.identity.principalId };
      const item = artifactItem(scope, target);
      return inspector.artifacts.get(inspector.artifactReadContext(current), target.id, { version: fields.version,
        referenceId: item?.referenceId ?? fields.referenceId, contentHash: item?.contentHash ?? fields.contentHash,
        offset: fields.offset, limit: 65536, turnExecutionId: `native-detail:${fields.readId}` });
    }
  };
  ports["detail.collection.page"] = {
    authorize: (scope, target) => target.resourceType === "session" && target.id === scope.sessionId,
    validateQuery: (scope, _target, fields) => {
      documentService[native ? "nativePageContext" : "richPageContext"](scope.sessionId, { authenticate: scope.revalidateSync, ...profile,
        cardId: scope.cardId, ...fields }); return true;
    },
    read: (scope, _target, fields) => documentService[native ? "nativeBusinessPage" : "richBusinessPage"](scope.sessionId, {
      authenticate: scope.revalidateSync, ...profile, cardId: scope.cardId, ...fields })
  };
  const service = new DetailActionService({ commandAPI,
    registry: createDetailActionRegistry(ports),
    authorizeScope: (identity, sessionId) => {
      const current = inspector.scope(sessionId, identity);
      const canonical = current.logicalSessionId ?? current.sessionId;
      if (!native && !documentService.acceptsDeliveryCatalog(profile.catalog)) throw deviceError("DETAIL_CATALOG_UNSUPPORTED", 409);
      return { sessionId: canonical, ...profile, capabilityDigest: detailV2Hash(profile.clientCapabilities) };
    },
    resolveCommand: (scope, input) => {
      if (!native || input.cardId !== "task-information" || input.actionId !== "task-coordination-setting") return null;
      if (documentService.nativeWorkerSessionSettingsEnabled !== true) throw deviceError("DETAIL_ACTION_UNAVAILABLE", 409);
      if (input.documentId !== `detail:${scope.sessionId}`) throw deviceError("DETAIL_DOCUMENT_CHANGED", 409);
      const current = inspector.scope(scope.sessionId, scope.identity);
      if (!current.task || current.session?.sessionKind !== "worker") throw deviceError("DETAIL_RESOURCE_FORBIDDEN", 403);
      return coordinationSettingAction(current.task.id);
    },
    documentFor: async (scope, { refresh = false } = {}) => {
      if (native) {
        const prepared = await documentService[refresh ? "prepareNativeBusiness" : "nativeActionDocument"](scope.sessionId, scope.revalidateSync);
        prepared.revalidate(); scope.readGuard = prepared.revalidate; scope.nativeDocument = prepared.state; return prepared.state;
      }
      if (profile.catalog === "native-v2") {
        const state = documentService.v2Snapshot(scope.sessionId, { identity: scope.identity, ...profile });
        const journal = documentService.v2Journal(scope.sessionId, { identity: scope.identity, ...profile });
        scope.readGuard = () => {
          const current = inspector.scope(scope.sessionId, scope.revalidateSync());
          if ((current.logicalSessionId ?? current.sessionId) !== scope.sessionId || journal.detailRetired) {
            throw deviceError("DETAIL_READ_INVALIDATED", 409);
          }
        };
        return state;
      }
      const prepared = await documentService[refresh ? "prepareRichSnapshot" : "prepareRichActionSnapshot"](scope.sessionId,
        { authenticate: scope.revalidateSync, ...profile });
      prepared.revalidate(); scope.readGuard = prepared.revalidate; return prepared.state;
    }
  });
  service.withScope = (id, perform, { receipt, command } = {}) => withDetailScope(inspector.store, id,
    documentService.coordinationState, perform, Boolean(receipt || (native && command?.cardId === "task-information" && command?.actionId === "task-coordination-setting")));
  service.forProfile = next => createDetailBusinessActionService({ commandAPI, inspector, documentService, ...next });
  return service;
}
