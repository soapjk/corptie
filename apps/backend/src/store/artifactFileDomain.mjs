import { runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export const fileDomainKinds = Object.freeze({ Download: "download", Export: "export", Materialize: "materialize", Promotion: "promote", LocalFile: "localFile" });
export function createArtifactFileDomain(store, service, authority) {
  const handlers = {
    admitArtifactFileEffect: request => runKnowledgeCommand(store, "admitArtifactFileEffect", request,
      ({ effectId, context, artifactId, input, kind }) => {
        if (!["materialize", "promote", "export", "backup"].includes(kind)) throw new TypeError("Unsupported Artifact file effect.");
        const plan = kind === "backup" ? service.backupScopeDatabase(authority(context), input)
          : service.fileAccessDatabase(authority(context), artifactId, input, kind);
        const existing = store.selectOne("SELECT payload_json FROM host_effect_outbox WHERE outbox_id=? AND topic='artifact-file-effects'", [effectId]);
        if (existing) throw Object.assign(new Error("Artifact effect is already admitted; inspect its receipt."), { code: "ARTIFACT_EFFECT_OUTCOME_UNKNOWN", outcome: "unknown" });
        store.enqueueEventOutbox({ outboxId: effectId, topic: "artifact-file-effects", eventType: "ArtifactFileEffect",
          sessionId: plan.context.sessionId, createdAt: new Date().toISOString(), payload: { owner: "artifact", kind,
            phase: "executing", artifactId: artifactId ?? null, context, input,
            contentHash: plan.version?.contentHash ?? null, expectedRevision: plan.artifact?.resourceVersion ?? null } });
        return { effectId };
      }),
    completeArtifactBackupEffect: request => runKnowledgeCommand(store, "completeArtifactBackupEffect", request,
      effectId => complete(effectId, "backup")),
    readArtifactExistingPromotionPlan: (context, id, input) => service.existingPromotionPlanDatabase(authority(context), id, input),
    commitArtifactExistingPromotion: request => runKnowledgeCommand(store, "commitArtifactExistingPromotion", request,
      (context, id, input) => service.commitExistingPromotionDatabase(authority(context), id, input)),
    readArtifactPatchPlan: (context, id, input) => service.patchPlanDatabase(authority(context), id, input),
    readArtifactIntegrityVersions: id => {
      if (!store.getArtifact(id)) throw Object.assign(new Error("Artifact not found."), { code: "ARTIFACT_NOT_FOUND" });
      return store.listArtifactVersions(id);
    },
    readArtifactMessageImage: input => service.messageImageDatabase(input)
  };
  for (const [suffix, kind] of Object.entries(fileDomainKinds)) {
    handlers[`readArtifact${suffix}Plan`] = (context, id, input) => service.fileAccessDatabase(authority(context), id, input, kind);
    if (kind === "localFile") continue;
    const method = `commitArtifact${suffix}`;
    handlers[method] = request => runKnowledgeCommand(store, method, request,
      (context, id, input, details) => {
        if (kind !== "download") requireEffect(details.effectId, kind, id, details.contentHash, input);
        const result = service.commitFileAccessDatabase(authority(context), id, input, kind, details);
        if (kind !== "download") complete(details.effectId, kind);
        return result;
      });
  }
  return handlers;
  function requireEffect(id, kind, artifactId, contentHash, input) {
    const row = store.selectOne("SELECT payload_json FROM host_effect_outbox WHERE outbox_id=? AND topic='artifact-file-effects'", [id]);
    const effect = row && JSON.parse(row.payload_json);
    if (!effect || effect.owner !== "artifact" || effect.kind !== kind || effect.artifactId !== artifactId || effect.contentHash !== contentHash
      || JSON.stringify(effect.input) !== JSON.stringify(input) || store.getArtifact(artifactId)?.resourceVersion !== effect.expectedRevision) {
      throw Object.assign(new Error("Artifact file effect identity changed."), { code: "ARTIFACT_EFFECT_INVALID" });
    }
    return effect;
  }
  function complete(id, kind) {
    const row = store.selectOne("SELECT payload_json FROM host_effect_outbox WHERE outbox_id=? AND topic='artifact-file-effects'", [id]);
    if (!row || JSON.parse(row.payload_json).kind !== kind) throw Object.assign(new Error("Artifact file effect is missing."), { code: "ARTIFACT_EFFECT_INVALID" });
    store.db.run("UPDATE host_effect_outbox SET status='published',published_at=?,payload_json=json_set(payload_json,'$.phase','completed') WHERE outbox_id=?", [new Date().toISOString(), id]);
    return true;
  }
}
