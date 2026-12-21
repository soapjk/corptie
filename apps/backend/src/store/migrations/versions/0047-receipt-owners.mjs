// One result may refer to both the logical and legacy session ID. Index new
// writes only. Older receipts expire under the existing retention policy.
export function apply(db) {
  db.run(`CREATE TABLE IF NOT EXISTS store_write_receipt_owners(
    owner_id TEXT NOT NULL,
    request_id TEXT NOT NULL REFERENCES store_write_receipts(request_id) ON DELETE CASCADE,
    PRIMARY KEY(owner_id, request_id)
  ) WITHOUT ROWID`);
  db.run("CREATE INDEX IF NOT EXISTS idx_receipt_owners_request ON store_write_receipt_owners(request_id)");
}

export function verify(db) {
  return Boolean(db.get(`SELECT 1 FROM pragma_foreign_key_list('store_write_receipt_owners')
    WHERE "table"='store_write_receipts' AND "from"='request_id' AND on_delete='CASCADE'`)
    && db.get(`SELECT 1 FROM pragma_index_info('idx_receipt_owners_request') WHERE name='request_id' AND seqno=0`));
}
