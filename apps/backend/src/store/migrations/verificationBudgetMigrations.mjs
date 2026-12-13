export function migrateVerificationBudget(db) {
  // Instruction identities reference existing operation/dispatch records. No
  // command bodies, stdout, test reports or copied conversation are stored.
  db.run(`CREATE TABLE IF NOT EXISTS verification_budgets (
    instruction_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, limit_count INTEGER NOT NULL CHECK(limit_count > 0),
    stopped INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS verification_budget_task ON verification_budgets(task_id,created_at);
  CREATE TABLE IF NOT EXISTS verification_budget_charges (
    instruction_id TEXT NOT NULL REFERENCES verification_budgets(instruction_id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(instruction_id,execution_id)
  );
  CREATE TABLE IF NOT EXISTS verification_budget_extensions (
    instruction_id TEXT NOT NULL REFERENCES verification_budgets(instruction_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY(instruction_id,request_id)
  );
  CREATE TABLE IF NOT EXISTS verification_budget_defaults (
    id INTEGER PRIMARY KEY CHECK(id=1), limit_count INTEGER NOT NULL CHECK(limit_count > 0)
  );`);
  const add = (table, name, type) => {
    if (db.all(`PRAGMA table_info(${table})`).some(row => row.name === name)) return false;
    db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); return true;
  };
  if (add("verification_budget_defaults", "enabled", "INTEGER NOT NULL DEFAULT 0")) {
    // Only explicit old user-default writes created this row.
    db.run("UPDATE verification_budget_defaults SET enabled=1");
  }
  if (add("verification_budgets", "enabled", "INTEGER NOT NULL DEFAULT 0")) {
    db.run("UPDATE verification_budgets SET enabled=1 WHERE EXISTS(SELECT 1 FROM verification_budget_extensions e WHERE e.instruction_id=verification_budgets.instruction_id)");
  }
  for (const [name,type] of Object.entries({policy_source:"TEXT NOT NULL DEFAULT 'legacy_auto'",revision:"INTEGER NOT NULL DEFAULT 0",pause_reason:"TEXT",pause_generation:"INTEGER NOT NULL DEFAULT 0",pause_targets_json:"TEXT NOT NULL DEFAULT '[]'",resume_ids_json:"TEXT NOT NULL DEFAULT '[]'",resume_requested:"INTEGER NOT NULL DEFAULT 0"})) add("verification_budgets",name,type);
  for (const [name,type] of Object.entries({operation_id:"TEXT",executor_session_id:"TEXT",executor_task_id:"TEXT"})) add("verification_budget_charges",name,type);
  db.run("CREATE INDEX IF NOT EXISTS verification_charge_operation ON verification_budget_charges(operation_id,created_at)");
  db.run(`CREATE INDEX IF NOT EXISTS agent_verification_continuation_source ON agent_operations(
    COALESCE(json_extract(source_json,'$.checklistContinuation.sourceOperationId'),
             json_extract(source_json,'$.verificationContinuation.sourceOperationId')))`);
  add("verification_budget_extensions","resume","INTEGER NOT NULL DEFAULT 0");
  db.run("CREATE INDEX IF NOT EXISTS verification_budget_paused ON verification_budgets(session_id,instruction_id) WHERE enabled=1 AND pause_reason='budget'");
  db.run(`CREATE TABLE IF NOT EXISTS verification_budget_policies (
    session_id TEXT PRIMARY KEY REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0, limit_count INTEGER NOT NULL DEFAULT 3,
    revision INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'user');`);

}

// Keep the existing receipt schema and client key. New ledger keys are the
// logical Session ID, which survives Provider rebinding.
export function migrateSessionVerificationBudgets(db) {
  const legacy = db.all(`SELECT b.*, l.logical_session_id AS owner_session_id
    FROM verification_budgets b
    JOIN logical_sessions l ON l.logical_session_id=b.session_id OR l.logical_session_id=b.session_id
    WHERE b.instruction_id<>l.logical_session_id
    ORDER BY b.created_at DESC,b.rowid DESC`);
  for (const budget of legacy) {
    const owner = budget.owner_session_id;
    db.run(`INSERT OR IGNORE INTO verification_budgets
      (instruction_id,task_id,session_id,limit_count,created_at,enabled,policy_source)
      VALUES(?,?,?,?,?,?,?)`,
    [owner,budget.task_id,owner,budget.limit_count,budget.created_at,budget.enabled,budget.policy_source]);
    db.run(`INSERT OR IGNORE INTO verification_budget_extensions
      (instruction_id,request_id,amount,resume)
      SELECT ?,request_id,amount,resume FROM verification_budget_extensions WHERE instruction_id=?`,
    [owner,budget.instruction_id]);

    const charges = db.all(`SELECT c.*, l.logical_session_id AS executor_id
      FROM verification_budget_charges c
      LEFT JOIN logical_sessions l ON l.logical_session_id=c.executor_session_id OR l.logical_session_id=c.executor_session_id
      WHERE c.instruction_id=? ORDER BY c.rowid`, [budget.instruction_id]);
    for (const charge of charges) {
      const sessionId = charge.executor_id ?? owner;
      const sessionOwner = db.get(`SELECT s.task_id FROM logical_sessions l
        JOIN sessions s ON s.id=l.logical_session_id JOIN tasks t ON t.id=s.task_id
        WHERE l.logical_session_id=?`, [sessionId]);
      const ledger = sessionOwner ? sessionId : owner;
      if (ledger !== owner) {
        db.run(`INSERT OR IGNORE INTO verification_budgets
          (instruction_id,task_id,session_id,limit_count,created_at,enabled,policy_source)
          SELECT ?,?,?,COALESCE(p.limit_count,d.limit_count,3),?,
            COALESCE(p.enabled,d.enabled,0),'captured'
          FROM (SELECT 1) LEFT JOIN verification_budget_defaults d ON d.id=1
          LEFT JOIN verification_budget_policies p ON p.session_id=?`,
        [ledger,sessionOwner.task_id,ledger,charge.created_at,ledger]);
      }
      let executionId = charge.execution_id;
      // Historically the same execution ID could exist on multiple messages.
      // Keep every charge and retain the newest receipt at the original key.
      while (db.get("SELECT 1 FROM verification_budget_charges WHERE instruction_id=? AND execution_id=?", [ledger,executionId])) {
        executionId = 'legacy:' + executionId;
      }
      db.run(`INSERT INTO verification_budget_charges
        (instruction_id,execution_id,status,created_at,operation_id,executor_session_id,executor_task_id)
        VALUES(?,?,?,?,?,?,?)`, [ledger,executionId,charge.status,charge.created_at,charge.operation_id,ledger,charge.executor_task_id]);
    }
    db.run("DELETE FROM verification_budget_charges WHERE instruction_id=?", [budget.instruction_id]);
    db.run("DELETE FROM verification_budget_extensions WHERE instruction_id=?", [budget.instruction_id]);
    db.run("DELETE FROM verification_budgets WHERE instruction_id=?", [budget.instruction_id]);
  }
}
