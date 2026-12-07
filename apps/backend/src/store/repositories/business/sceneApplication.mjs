import { cachedRecord } from "../../queryCache.mjs";

export function createSceneApplicationRecords(store) {
  return {
    record(instanceId, recordId, includeArchived) {
      return store.selectOne(
      `SELECT * FROM scene_records WHERE instance_id=? AND record_id=?
       ${includeArchived ? "" : "AND deleted_at IS NULL"}`,
      [instanceId, recordId]
    );
    },

    records(instanceId, types, limit, offset) {
      const placeholders = types.map(() => "?").join(",");
      return store.selectAll(
      `SELECT * FROM scene_records
       WHERE instance_id=? AND deleted_at IS NULL AND record_type IN (${placeholders})
       ORDER BY updated_at DESC, record_id LIMIT ? OFFSET ?`,
      [instanceId, ...types, limit, offset]
    );
    },

    instances(includeArchived) {
      return store.selectAll(
      `SELECT * FROM scene_instances ${includeArchived ? "" : "WHERE status <> 'archived'"}
       ORDER BY updated_at DESC, instance_id`
    );
    },

    templates() {
      return store.selectAll(`SELECT template_id, version, title, description
       FROM scene_template_versions ORDER BY title, version DESC`);
    },

    template(templateId, version) {
      return cachedRecord(store.db, "sceneApplication.template", [templateId, version], () => store.selectOne(`SELECT definition_json FROM scene_template_versions WHERE template_id=? AND version=?`, [templateId, version]));
    },

    insertInstance({ instanceId, ownerScope, templateId, templateVersion, name, timezone, unitPreferencesJson, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO scene_instances (
           instance_id, owner_scope, template_id, template_version, name, timezone,
           unit_preferences_json, status, instance_revision, resource_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, 1, ?, ?)`, [instanceId, ownerScope, templateId, templateVersion, name, timezone, unitPreferencesJson, createdAt, updatedAt]);
    },

    insertView({ instanceId, viewId, title, kind, definitionJson, sortOrder }) {
      return store.db.run(`INSERT INTO scene_views (instance_id, view_id, title, kind, definition_json, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`, [instanceId, viewId, title, kind, definitionJson, sortOrder]);
    },

    instance(instanceId) {
      return store.selectOne(`SELECT * FROM scene_instances WHERE instance_id=?`, [instanceId]);
    },

    view(instanceId, viewId) {
      return store.selectOne(`SELECT * FROM scene_views WHERE instance_id=? AND view_id=?`, [instanceId, viewId]);
    },

    commandReceipt(instanceId, idempotencyKey) {
      return store.selectOne(`SELECT request_hash, result_json FROM scene_command_receipts
       WHERE instance_id=? AND idempotency_key=?`, [instanceId, idempotencyKey]);
    },

    updateRevision(revision, updatedAt, instanceId, instanceRevision) {
      store.db.run(`UPDATE scene_instances
         SET instance_revision=?, resource_version=resource_version+1, updated_at=?
         WHERE instance_id=? AND instance_revision=?`, [revision, updatedAt, instanceId, instanceRevision]);
      return store.db.getRowsModified();
    },

    insertMutation({ mutationId, instanceId, instanceRevision, sourceSessionId, sourceKind, commandName, summary, changesJson, createdAt }) {
      return store.db.run(`INSERT INTO scene_mutations (
           mutation_id, instance_id, instance_revision, source_session_id, source_kind,
           command_name, summary, changes_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [mutationId, instanceId, instanceRevision, sourceSessionId, sourceKind, commandName, summary, changesJson, createdAt]);
    },

    recordReceipt(instanceId, idempotencyKey, requestHash, resultJson, createdAt) {
      return store.db.run(`INSERT INTO scene_command_receipts (
           instance_id, idempotency_key, request_hash, result_json, created_at
         ) VALUES (?, ?, ?, ?, ?)`, [instanceId, idempotencyKey, requestHash, resultJson, createdAt]);
    },

    mutations(instanceId, instanceRevision, min) {
      return store.selectAll(`SELECT * FROM scene_mutations
       WHERE instance_id=? AND instance_revision>?
       ORDER BY instance_revision LIMIT ?`, [instanceId, instanceRevision, min]);
    },

    resetDefault(instanceId) {
      return store.db.run(`UPDATE scene_session_bindings SET is_default=0 WHERE instance_id=?`, [instanceId]);
    },

    bindSession(instanceId, sessionId, isDefault, createdAt) {
      return store.db.run(`INSERT INTO scene_session_bindings (instance_id, session_id, is_default, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(instance_id, session_id) DO UPDATE SET is_default=excluded.is_default`, [instanceId, sessionId, isDefault, createdAt]);
    },

    binding(instanceId, sessionId) {
      return store.selectOne(`SELECT 1 FROM scene_session_bindings WHERE instance_id=? AND session_id=?`, [instanceId, sessionId]);
    },

    sessionScenes(sessionId) {
      return store.selectAll(`SELECT s.* FROM scene_session_bindings b
      JOIN scene_instances s ON s.instance_id=b.instance_id WHERE b.session_id=? AND s.status<>'archived'
      ORDER BY s.updated_at DESC,s.instance_id`, [sessionId]);
    },

    beginPreview() {
      return store.db.run("SAVEPOINT scene_preview_simulation");
    },

    rollbackPreview() {
      return store.db.run("ROLLBACK TO scene_preview_simulation");
    },

    releasePreview() {
      return store.db.run("RELEASE scene_preview_simulation");
    },

    savePreview({ previewToken, instanceId, sessionId, commandJson, commandHash, expectedInstanceRevision, previewJson, expiresAt, createdAt }) {
      return store.db.run(`INSERT INTO scene_command_previews (
         preview_token, instance_id, session_id, command_json, command_hash,
         expected_instance_revision, preview_json, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [previewToken, instanceId, sessionId, commandJson, commandHash, expectedInstanceRevision, previewJson, expiresAt, createdAt]);
    },

    preview(token) {
      return store.selectOne(`SELECT * FROM scene_command_previews WHERE preview_token=?`, [token]);
    },

    consumePreview(consumedAt, token) {
      return store.db.run(`UPDATE scene_command_previews SET consumed_at=? WHERE preview_token=? AND consumed_at IS NULL`, [consumedAt, token]);
    },

    activeRecord(instanceId, recordId) {
      return store.selectOne(`SELECT * FROM scene_records WHERE instance_id=? AND record_id=? AND deleted_at IS NULL`, [instanceId, recordId]);
    },

    deleteRecord(archivedAt, updatedAt, instanceId, recordId, recordVersion) {
      store.db.run(`UPDATE scene_records SET deleted_at=?, record_version=record_version+1, updated_at=?
         WHERE instance_id=? AND record_id=? AND record_version=? AND deleted_at IS NULL`, [archivedAt, updatedAt, instanceId, recordId, recordVersion]);
      return store.db.getRowsModified();
    },

    updateRecord(data, updatedAt, instanceId, recordId, recordVersion) {
      store.db.run(`UPDATE scene_records SET data_json=?, record_version=record_version+1, updated_at=?
       WHERE instance_id=? AND record_id=? AND record_version=? AND deleted_at IS NULL`, [data, updatedAt, instanceId, recordId, recordVersion]);
      return store.db.getRowsModified();
    },

    insertRecord({ instanceId, recordId, recordType, dataJson, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO scene_records (
           instance_id, record_id, record_type, data_json, record_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, ?, ?)`, [instanceId, recordId, recordType, dataJson, createdAt, updatedAt]);
    },

    recordType(instanceId, recordId) {
      return store.selectOne(`SELECT record_type FROM scene_records
         WHERE instance_id=? AND record_id=? AND deleted_at IS NULL`, [instanceId, recordId]);
    }
  };
}
