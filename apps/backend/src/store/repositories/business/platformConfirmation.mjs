export function createPlatformConfirmationRecords(store) {
  return {
    issue(confirmationId, actorSessionId, operationDigest, createdAt) {
      return store.db.run(`INSERT INTO platform_admin_confirmations
       (confirmation_id, actor_session_id, operation_digest, status, created_at)
       VALUES (?, ?, ?, 'pending', ?)`, [confirmationId, actorSessionId, operationDigest, createdAt]);
    },

    byId(confirmationId) {
      return store.selectOne("SELECT * FROM platform_admin_confirmations WHERE confirmation_id=?", [confirmationId]);
    },

    resolve(status, confirmedAt, confirmationId) {
      return store.db.run(`UPDATE platform_admin_confirmations SET status=?, confirmed_at=? WHERE confirmation_id=? AND status='pending'`, [status, confirmedAt, confirmationId]);
    },

    consume(consumedAt, confirmationId) {
      store.db.run(`UPDATE platform_admin_confirmations SET status='consumed', consumed_at=? WHERE confirmation_id=? AND status='confirmed'`, [consumedAt, confirmationId]);
      return store.db.getRowsModified();
    }
  };
}
