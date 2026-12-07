export function migrateArtifactTaxonomy({ ensureColumn, runDataMigrationOnce, db }) {
    ensureColumn("artifacts", "scope", "TEXT NOT NULL DEFAULT 'project'");
    ensureColumn("artifacts", "kind", "TEXT NOT NULL DEFAULT 'other'");
    ensureColumn("artifacts", "category_path", "TEXT NOT NULL DEFAULT ''");
    ensureColumn("artifacts", "tags_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn("artifacts", "aliases_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn("artifacts", "keywords_json", "TEXT NOT NULL DEFAULT '[]'");
    runDataMigrationOnce("artifact-scope-taxonomy-v1", () => {
      db.run(`UPDATE artifacts SET scope=CASE
        WHEN visibility='task_private' THEN 'task'
        WHEN visibility='session_private' THEN 'session'
        ELSE 'project' END`);
    });
    db.run(`CREATE INDEX IF NOT EXISTS idx_artifacts_project_taxonomy
      ON artifacts(project_id, scope, kind, category_path, status, updated_at DESC)`);
    db.run(createMetadataIndex);
    db.run(`CREATE TABLE IF NOT EXISTS artifact_search_rows (
      artifact_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL UNIQUE
    )`);
    runDataMigrationOnce("artifact-search-row-locator-v1", () => {
      // Migration worker only: scan legacy metadata once, never on a user request.
      // Preserve every existing FTS rowid; duplicates retain the newest document.
      db.run(`INSERT INTO artifact_search_rows(artifact_id,fts_rowid)
        SELECT artifact_id,MAX(rowid) FROM artifact_search_fts GROUP BY artifact_id`);
      db.run(`DELETE FROM artifact_search_fts WHERE rowid NOT IN
        (SELECT fts_rowid FROM artifact_search_rows)`);
    });
    db.run(`CREATE TABLE IF NOT EXISTS artifact_index_jobs (
      artifact_id TEXT PRIMARY KEY, input_json TEXT NOT NULL, body TEXT
    )`);
    migrateArtifactMetadataIndex(db);
}

const createMetadataIndex = `CREATE VIRTUAL TABLE IF NOT EXISTS artifact_search_fts USING fts5(
  artifact_id UNINDEXED, project_id UNINDEXED, title, summary, kind, category_path,
  tags, aliases, keywords, body UNINDEXED, tokenize='unicode61 remove_diacritics 2')`;

// Keep the empty body column readable by older local clients. Copy only metadata,
// retaining the exact rowids addressed by artifact_search_rows.
export function migrateArtifactMetadataIndex(db) {
  db.run("SAVEPOINT artifact_metadata_index");
  try {
    // A live-store cleanup may have installed guards for the previous writer.
    db.run("DROP TRIGGER IF EXISTS compact_legacy_terminal_item_references");
    db.run("DROP TRIGGER IF EXISTS omit_legacy_artifact_body_insert");
    db.run("DROP TRIGGER IF EXISTS omit_legacy_artifact_body_update");
    const definition = db.get("SELECT sql FROM sqlite_schema WHERE name='artifact_search_fts'");
    if (definition && !/\bbody\s+UNINDEXED\b/i.test(definition.sql)) {
      db.run("ALTER TABLE artifact_search_fts RENAME TO previous_artifact_search_fts");
      db.run(createMetadataIndex);
      const fields = "rowid,artifact_id,project_id,title,summary,kind,category_path,tags,aliases,keywords";
      db.run(`INSERT INTO artifact_search_fts(${fields},body) SELECT ${fields},'' FROM previous_artifact_search_fts`);
      db.run("DROP TABLE previous_artifact_search_fts");
    }
    db.run("UPDATE artifact_index_jobs SET body=NULL WHERE body IS NOT NULL");
    for (const table of ["artifact_search_body_requests","artifact_search_body_assembly"]) {
      if (db.get("SELECT 1 FROM sqlite_schema WHERE name=?", [table])) db.run(`DELETE FROM ${table}`);
    }
    db.run("RELEASE artifact_metadata_index");
  } catch (error) {
    db.run("ROLLBACK TO artifact_metadata_index");
    db.run("RELEASE artifact_metadata_index");
    throw error;
  }
}
