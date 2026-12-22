import { delegatedWorktreePaths } from "../domain/coordinationDelegation.mjs";
import { shadowCreationDefaults } from "../utils/newSessionDefaults.mjs";
import { createHash } from "node:crypto";
import { coordinationEffectId, enqueueCoordinationEffect, coordinationEffectHandlers } from "./coordinationEffects.mjs";

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
export function createCoordinationShadowLifecycle(store, shadow) {
  const readEffect = id => coordinationEffectHandlers.readCoordinationEffect(store, id);
  const settle = (id, input) => coordinationEffectHandlers.settleCoordinationEffect.call(coordinationEffectHandlers, store, id, input);
  return {
    prepareCoordinationShadowCreation(mainId) {
      const owner = shadow.owner(mainId), row = shadow.reserve(mainId), current = shadow.inspect(mainId);
      if (current.status === "ready") return { ready: true, row };
      if (current.status === "unavailable") fail(current.reason);
      const mode = current.reason === "SHADOW_BINDING_UNAVAILABLE" ? "recover" : "create";
      const legacyIdentity = { mainId, bindingId: owner.logical.activeBinding.bindingId,
        requirementRevision: row.requirement_revision, previousShadowId: row.shadow_session_id ?? null, mode };
      // An already executing/uncertain legacy intent keeps its original key.
      // A later reservation can create a replacement after the old one ended.
      const legacy = readEffect(coordinationEffectId("shadow.create", legacyIdentity));
      const identity = legacy && !(legacy.phase === "completed" && legacy.createdAt < row.created_at)
        ? legacyIdentity : {...legacyIdentity, reservationCreatedAt: row.created_at};
      // The complete external request is fixed by this durable intent. A lost
      // reply is resolved by its receipt, never by generating another Session.
      const cwd = owner.logical.activeBinding.boundCwd ?? owner.session.external?.cwd ?? owner.session.cwd;
      const { providerId, ...settings } = shadowCreationDefaults(store.settings?.().newSessionDefaults,
        owner.logical.activeBinding.providerId, owner.session.external);
      const effect = enqueueCoordinationEffect(store, "shadow.create", { ...identity, providerId,
        sessionInput: { title: `影子会话_${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0,20)}`,
          cwd, runtimeWorkspaceRoots: delegatedWorktreePaths(store, owner.task, cwd), ...settings, sessionKind: "worker" },
        sourceContext: { deferToolHostFinalization: true, source: "coordination-shadow", shadowOwnerSessionId: mainId, expectedOwnerBindingId:identity.bindingId, expectedRequirementRevision:identity.requirementRevision,
          actorId: owner.session.agentId, projectId: owner.task.project_id, workerSessionId: owner.task.id } }, identity);
      if (mode === "create" && effect.phase === "pending") {
        store.db.run("UPDATE coordination_shadow_sessions SET state='pending',last_error=NULL,updated_at=? WHERE main_session_id=?",
          [new Date().toISOString(), mainId]);
        store.scheduleSave();
      }
      return { ready: false, row, effect };
    },
    commitCoordinationShadowCreation(effectId, { claimId, sessionId = null } = {}) {
      const effect = readEffect(effectId);
      if (!effect || effect.kind !== "shadow.create") fail("SHADOW_CREATION_INTENT_NOT_FOUND");
      const input = effect.input;
      if (effect.phase === "completed") return shadow.forMain(input.mainId);
      if (effect.phase !== "executing" || effect.claimId !== claimId) fail("SHADOW_CREATION_CLAIM_CHANGED");
      const owner = shadow.owner(input.mainId), current = shadow.forMain(input.mainId);
      const created = sessionId ? store.getSession(sessionId) : null;
      const logical = input.mode === "recover" ? store.getLogicalSession(input.previousShadowId)
        : created && store.getLogicalSessionByLegacySessionId(created.id);
      const session = logical?.legacySessionId && store.getSession(logical.legacySessionId);
      if (!logical || !session || logical.activeBinding?.state !== "active" || session.deletedAt || session.archived
        || logical.logicalSessionId === input.mainId || session.id === owner.session.id || session.sessionKind !== "worker"
        || session.workerSessionId !== owner.task.id || session.projectId !== owner.task.project_id) fail("SHADOW_BINDING_UNAVAILABLE");
      const ownerChanged = (input.reservationCreatedAt != null && input.reservationCreatedAt !== current?.created_at)
        || owner.logical.activeBinding.bindingId !== input.bindingId
        || current?.requirement_revision !== input.requirementRevision;
      if (!ownerChanged && (current.shadow_session_id === input.previousShadowId || current.shadow_session_id === logical.logicalSessionId)) {
        store.db.run("UPDATE coordination_shadow_sessions SET shadow_session_id=?,state='ready',last_error=NULL,updated_at=? WHERE main_session_id=?",
          [logical.logicalSessionId, new Date().toISOString(), input.mainId]);
        shadow.assertDelegate(logical.logicalSessionId);
      } else if (input.mode === "create") {
        // The host binding hook may have stored the new id before an owner or
        // requirement change. Clear only our own stale reservation, then let
        // the durable deletion intent reclaim the proven orphan.
        if (current?.shadow_session_id === logical.logicalSessionId) {
          store.db.run("UPDATE coordination_shadow_sessions SET shadow_session_id=NULL,state='failed',last_error='SHADOW_OWNER_CHANGED',updated_at=? WHERE main_session_id=? AND shadow_session_id=?",
            [new Date().toISOString(),input.mainId,logical.logicalSessionId]);
        }
        enqueueCoordinationEffect(store, "shadow.delete", { mainId: input.mainId, sessionId: session.id,
          logicalSessionId: logical.logicalSessionId, creationEffectId: effectId }, { effectId, sessionId: session.id });
      }
      settle(effectId, { claimId, outcome: "completed" });
      store.scheduleSave();
      shadow.changed(input.mainId);
      if(!ownerChanged)shadow.recovered?.(input.mainId, input.previousShadowId);
      return shadow.forMain(input.mainId);
    },
    failCoordinationShadowCreation(effectId, { claimId, errorCode, effectNotStarted = false } = {}) {
      const effect = readEffect(effectId);
      if (!effect || effect.kind !== "shadow.create") fail("SHADOW_CREATION_INTENT_NOT_FOUND");
      if (effect.phase === "completed") return shadow.forMain(effect.input.mainId);
      settle(effectId, { claimId, outcome: effectNotStarted ? "rejected" : "unknown", errorCode });
      const current = shadow.forMain(effect.input.mainId);
      if (shadow.inspect(effect.input.mainId).status !== "ready") {
        store.db.run("UPDATE coordination_shadow_sessions SET state='failed',last_error=?,updated_at=? WHERE main_session_id=?",
          [String(errorCode ?? "SHADOW_CREATION_OUTCOME_UNKNOWN").slice(0, 1000), new Date().toISOString(), effect.input.mainId]);
        store.scheduleSave(); shadow.changed(effect.input.mainId);
      }
      return current;
    },
    readCoordinationShadowDeletionAuthority(input) {
      const created = readEffect(input.creationEffectId);
      if (!created || created.kind !== "shadow.create" || created.phase !== "completed") return null;
      const session = store.getSession(input.sessionId), logical = store.getLogicalSession(input.logicalSessionId);
      if (!session || session.deletedAt) return null;
      // After revocation the projection no longer delegates to its owner.
      // Require the exact orphan recorded by the committed creation command.
      const deletion = readEffect(coordinationEffectId("shadow.delete", {
        effectId: input.creationEffectId, sessionId: input.sessionId
      }));
      if (deletion?.kind !== "shadow.delete" || deletion.input.logicalSessionId !== input.logicalSessionId
        || deletion.input.mainId !== created.input.mainId || created.input.mainId !== input.mainId
        || input.logicalSessionId === input.mainId || logical?.legacySessionId !== session.id
        || session.projectId !== created.input.sourceContext.projectId
        || store.records.coordinationDelegation.hasShadow(input.logicalSessionId)
        || store.records.coordinationDelegation.hasRequest(input.logicalSessionId)) return null;
      return { sessionId: session.id, logicalSessionId: logical.logicalSessionId,
        bindingId: logical.activeBinding?.bindingId ?? null, routingVersion: logical.routingVersion };
    }
  };
}
