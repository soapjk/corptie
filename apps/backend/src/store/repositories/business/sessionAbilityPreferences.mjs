export function createSessionAbilityPreferencesRecords(store) {
  return {
    preferences(logicalSessionId) {
      return store.selectOne("SELECT * FROM session_ability_preferences WHERE logical_session_id = ?", [logicalSessionId]);
    },

    activations(logicalSessionId) {
      return store.selectOne("SELECT * FROM session_ability_activations WHERE logical_session_id = ?", [logicalSessionId]);
    },

    disabledServers(logicalSessionId) {
      return store.selectOne("SELECT disabled_mcps_json FROM session_ability_preferences WHERE logical_session_id = ?", [logicalSessionId]);
    },

    receipt(sessionId, requestId) {
      return store.selectOne("SELECT input_json, receipt_json FROM session_ability_preference_receipts WHERE logical_session_id = ? AND request_id = ?", [sessionId, requestId]);
    },

    saveActivations(logicalSessionId, enabledSkillsJson, enabledMcpsJson) {
      return store.db.run(`INSERT INTO session_ability_activations
        (logical_session_id, enabled_skills_json, enabled_mcps_json) VALUES (?, ?, ?)
        ON CONFLICT(logical_session_id) DO UPDATE SET enabled_skills_json=excluded.enabled_skills_json,
        enabled_mcps_json=excluded.enabled_mcps_json`, [logicalSessionId, enabledSkillsJson, enabledMcpsJson]);
    },

    savePreferences(logicalSessionId, disabledSkillsJson, disabledMcpsJson, resourceVersion, updatedAt) {
      return store.db.run(`INSERT INTO session_ability_preferences
        (logical_session_id, disabled_skills_json, disabled_mcps_json, resource_version, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(logical_session_id) DO UPDATE SET
        disabled_skills_json=excluded.disabled_skills_json, disabled_mcps_json=excluded.disabled_mcps_json,
        resource_version=excluded.resource_version, updated_at=excluded.updated_at`, [logicalSessionId, disabledSkillsJson, disabledMcpsJson, resourceVersion, updatedAt]);
    },

    saveReceipt(logicalSessionId, requestId, inputJson, receiptJson, createdAt) {
      return store.db.run(`INSERT INTO session_ability_preference_receipts
        (logical_session_id, request_id, input_json, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)`, [logicalSessionId, requestId, inputJson, receiptJson, createdAt]);
    }
  };
}
