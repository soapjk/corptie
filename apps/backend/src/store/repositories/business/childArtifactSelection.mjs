import { workerProjection } from "./artifact.mjs";
import { isSessionDelivery } from "../../../domain/childDeliveryActor.mjs";
import { parseJson } from "../../storedJson.mjs";

const eligibleResult = `i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning')
  AND COALESCE(i.status,'completed') NOT IN ('failed','cancelled','running','inProgress')`;
export const reviewedChildMessageSql = `SELECT i.session_id,i.id,i.text,i.presentation_text,i.raw_metadata_json
  FROM json_each(?) evidence CROSS JOIN session_items i
  ON i.session_id=? AND i.id=evidence.value WHERE ${eligibleResult}`;

export function createChildArtifactSelectionRecords(store) {
  return {
    transferReceipt({ actor, operationId }, artifact) {
      const owner = isSessionDelivery(actor) ? actor.id : `local-actor:${actor.id}`;
      const key = `child-delivery:${operationId}:${artifact.artifactId}`;
      const saved = store.records.artifact.ownershipReceipt(owner, key);
      const receipt = saved && parseJson(saved.receipt_json, null);
      return receipt?.artifactId === artifact.artifactId && receipt.scope === "session"
        && receipt.projectId === artifact.projectId && receipt.sessionId === artifact.boundSessionId ? receipt : null;
    },

    ownedArtifacts(workerSessionId, sessionIds, outputIds) {
      return store.selectAll(`SELECT a.artifact_id AS artifactId,a.title,a.status,a.resource_version AS resourceVersion,
      a.current_version AS currentVersion,a.approved_version AS approvedVersion,
      a.bound_session_id AS boundSessionId,l.source_class AS sourceClass FROM artifacts a
      LEFT JOIN child_artifact_lifecycle l ON l.artifact_id=a.artifact_id
      WHERE a.scope='session' AND a.visibility='session_private'
        AND a.bound_session_id=(${workerProjection} AND l.project_id=a.project_id)
        AND a.bound_session_id IN (SELECT value FROM json_each(?))
        ${outputIds ? "AND (l.artifact_id IS NULL OR a.artifact_id IN (SELECT value FROM json_each(?)))" : ""}
      ORDER BY a.artifact_id`, [workerSessionId, JSON.stringify(sessionIds), ...(outputIds ? [JSON.stringify(outputIds)] : [])]);
    },

    lastResult(sessionId) {
      return store.selectAll(`SELECT i.session_id,i.id,i.text,i.presentation_text,i.raw_metadata_json FROM session_items i
      WHERE i.session_id=? AND ${eligibleResult} ORDER BY i.created_at DESC,i.rowid DESC LIMIT 1`, [sessionId]);
    },

    reviewedMessages(ids, sessionId) {
      return store.selectAll(reviewedChildMessageSql,
          [JSON.stringify(ids), sessionId]);
    },

    reviewRecovery(id) {
      return store.selectOne("SELECT recovery_json FROM coordination_shadow_reclamation WHERE worker_session_id=?", [id]);
    },

    workerSessions(id) {
      return store.selectAll(`SELECT id FROM sessions WHERE id=(${workerProjection})`, [id]);
    }
  };
}
