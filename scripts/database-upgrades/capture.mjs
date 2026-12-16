import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { migrate, withDatabase, withSandbox } from "./sandbox.mjs";
import { schemaObjects } from "./schema.mjs";

// Run against a trusted historical checkout. Never open or serialize a supplied
// database. Keep schema and migration IDs, with deterministic seed values only.
const [backend, output] = process.argv.slice(2);
if (!backend || !output || process.argv.length !== 4) {
  throw new Error("Usage: node scripts/database-upgrades/capture.mjs BACKEND NEW_FILE.sql.gz");
}
await withSandbox(async paths => {
  await migrate(resolve(backend), paths);
  const { version, sql } = withDatabase(paths, true, db => {
    const ddl = schemaObjects(db).map(row => row.sql);
    const receipts = db.prepare("SELECT quote(migration_id) AS id FROM data_migrations ORDER BY migration_id").all();
    const history = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migration_history'").get()
      ? db.prepare("SELECT version, quote(migration_id) AS id, quote(sha256) AS digest FROM schema_migration_history ORDER BY version").all()
      : [];
    const statements = [
      ...ddl,
      "INSERT INTO state_sync_clock(singleton, revision) VALUES(1, 0)",
      "INSERT INTO conversation_search_checkpoint_v1(id, last_row, ready) VALUES(1, 0, 0)",
      "INSERT INTO quick_message_build_v1(id, last_row, high_row, ready, common_revision) VALUES(1, 0, 0, 1, 0)",
      "INSERT INTO memory_extraction_metadata(key) VALUES('initial_baseline')",
      ...receipts.map(({ id }) => `INSERT INTO data_migrations(migration_id, applied_at) VALUES(${id}, '2026-01-01T00:00:00.000Z')`),
      ...history.map(({ version, id, digest }) =>
        `INSERT INTO schema_migration_history(version, migration_id, sha256, applied_at) VALUES(${version}, ${id}, ${digest}, '2026-01-01T00:00:00.000Z')`)
    ];
    return {
      version: db.prepare("PRAGMA user_version").get().user_version,
      sql: statements.join(";\n") + ";\n"
    };
  });
  await writeFile(output, gzipSync(sql, { level: 9 }), { flag: "wx" });
  console.log(`v${version}  ${createHash("sha256").update(sql).digest("hex")}  ${output}`);
});
