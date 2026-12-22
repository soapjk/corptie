import { isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import { assertChildDeliveryAuthority } from "./childTaskDeliveryDomainCommands.mjs";
import { createArtifactMaintenanceDomain } from "./artifactMaintenanceDomain.mjs";
import { createArtifactBackupDomain } from "./artifactBackupDomain.mjs";
import { createArtifactFileDomain } from "./artifactFileDomain.mjs";
import { createArtifactReadDomain } from "./artifactReadDomain.mjs";
import { createArtifactContentDomain } from "./artifactContentDomain.mjs";
import { checkedArtifactHash } from "../application/artifactAuthorization.mjs";
import { ArtifactService } from "../application/artifactService.mjs";
import { artifactDatabaseMethods } from "./artifactDomainContract.mjs";
import { assertWorker, runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createArtifactDomain(store) {
  assertWorker();
  const service = new ArtifactService({ store });
  const authority = input => {
    if (!input?.childDeliveryOperationId) return input;
    return { ...input, revalidateUser: () => assertChildDeliveryAuthority(store, input.childDeliveryOperationId,
      { requiredPhase: "artifacts" }) };

  };
  const handlers = {};
  const noAuthority = new Set(["indexForSession", "present", "verifyRepositoryPromotion"]);
  for (const [name, kind] of Object.entries(artifactDatabaseMethods)) {
    const method = `artifact${name[0].toUpperCase()}${name.slice(1)}`;
    const execute = (...args) => {
      if (name === "createPreparedWorkerSessionReference") {
        if (!args[0]?.authorizationInput) throw Object.assign(new Error("Prepared Artifact authority is required."), { code: "ARTIFACT_WRITE_FORBIDDEN" });
        args[0] = { ...args[0], authorizationInput: authority(args[0].authorizationInput) };
      } else if (name === "commitWorkerSessionDisposalDatabase" && args[0]?.childDeliveryOperationId) {
        const [context, workerSessionId, disposition] = args;
        const revalidateUser = () => {
          const operation = assertChildDeliveryAuthority(store, context.childDeliveryOperationId, {requiredPhase: "cleanup"});
          if (operation.workerSessionId !== workerSessionId || disposition !== "retain" ||
              !operation.progress.codeDelivered || !operation.progress.artifactsDelivered) {
            throw Object.assign(new Error("清理只能保留当前交付子任务的 Artifact。"), {code: "ARTIFACT_WRITE_FORBIDDEN"});
          }
          return operation;
        };
        revalidateUser();
        args[0] = {...context, revalidateUser};
      } else if (!noAuthority.has(name)) args[0] = authority(args[0]);
      if (name === "indexForSession") args[0] = store.getSession(args[0]?.id);
      if (name === "present") args[0] = store.getArtifact(args[0]?.artifactId);
      const implementation = { search: "searchDatabase", updateMetadata: "updateMetadataDatabase" }[name] ?? name;
      const result = service[implementation](...args);
      if (name === "context") return serializableContext(result);
      if (name === "prepareWorkerSessionCreationReference") return { ...result, context: serializableContext(result.context),
        authorizationInput: serializableContext(result.authorizationInput) };
      return result;
    };
    handlers[method] = kind === "read" ? execute : request => runKnowledgeCommand(store, method, request, execute);
  }
  Object.assign(handlers, createArtifactContentDomain(store, service, authority), createArtifactReadDomain(store, service, authority), createArtifactFileDomain(store, service, authority), createArtifactMaintenanceDomain(store), createArtifactBackupDomain(store, service, authority));
  function childPlan(input) {
    const operation = assertChildDeliveryAuthority(store, input.operationId, { requiredPhase: "artifacts" });
    const pin = operation.snapshot.artifacts.find(value => value.artifactId === input.artifactId);
    if (!pin || operation.snapshot.parentWorkerSessionId !== operation.parentWorkerSessionId) throw Object.assign(new Error("Artifact is outside the accepted delivery."), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    const selected = pin.deliveryVersions ?? [{ version: pin.currentVersion, contentHash: pin.versions?.find(value => value.version === pin.currentVersion)?.contentHash }];
    const versions = selected.map(value => {
      const stored = store.getArtifactVersion(pin.artifactId, value.version);
      if (!stored) throw Object.assign(new Error("Delivery version is unavailable."), { code: "CHILD_ARTIFACT_VERSION_UNAVAILABLE" });
      return { ...stored, contentHash: checkedArtifactHash(value.contentHash, stored.contentHash) };
    });
    const context = { kind: isSessionDelivery(operation.actor) ? "child_delivery" : "local_user",
      actorId: operation.actor.id, projectId: operation.projectId, childDeliveryOperationId: operation.operationId,
      childDeliverySnapshot: operation.snapshot };
    return { operation, pin, versions, context };
  }
  handlers.readArtifactChildDeliveryPlan = childPlan;
  handlers.commitArtifactChildDelivery = request => runKnowledgeCommand(store, "commitArtifactChildDelivery", request, input => {
    const plan = childPlan(input);
    return service.commitChildDeliveryDatabase(plan.operation, plan.pin, authority(plan.context));
  });
  handlers.recordArtifactSearchUsage = request => runKnowledgeCommand(store, "recordArtifactSearchUsage", request,
    (context, matches) => { service.recordSearchUsageDatabase(authority(context), matches); return true; });
  handlers.drainArtifactIndexJobs = () => drainIndex(32);
  function drainIndex(limit) {
    const rows = store.selectAll("SELECT artifact_id,input_json,body FROM artifact_index_jobs ORDER BY rowid LIMIT ?", [limit]);
    for (const row of rows) {
      store.upsertArtifactSearchDocument({ ...JSON.parse(row.input_json), body: row.body });
      store.db.run("DELETE FROM artifact_index_jobs WHERE artifact_id=?", [row.artifact_id]);
    }
    return { processed: rows.length, hasMore: rows.length === limit };
  }
  return Object.freeze({ handlers: Object.freeze(handlers), service, authority });
}
function serializableContext(context) {
  const { revalidateUser, invocationContext, ...value } = context ?? {};
  return value;
}
