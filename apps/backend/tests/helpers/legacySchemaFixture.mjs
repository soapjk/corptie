// Some legacy migration tests build their input by moving an initialized test
// store back to an earlier schema. Rewind the post-v45 changes as well as the
// version number so the production history check sees a faithful predecessor.
export function prepareLegacySchemaFixture(db) {
  const sql = `UPDATE execution_checklists SET current_plan_id=(
      SELECT body_json FROM execution_checklist_plans WHERE plan_id=current_plan_id);
    ALTER TABLE execution_checklists RENAME COLUMN current_plan_id TO body_json;
    DROP TABLE schema_migration_history;`;
  if (db.run) db.run(sql);
  else db.exec(sql);
}
