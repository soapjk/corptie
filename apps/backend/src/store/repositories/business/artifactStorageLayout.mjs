export function createArtifactStorageLayoutRecords(store) {
  return {
    directoryName(kind, id) {
      return store.selectOne("SELECT directory_name FROM artifact_storage_directories WHERE entity_kind=? AND entity_id=?", [kind, id]);
    },

    reservedDirectory(kind, key) {
      return store.selectOne("SELECT 1 FROM artifact_storage_directories WHERE entity_kind=? AND directory_key=?", [kind, key]);
    },

    insertDirectory(entityKind, entityId, directoryKey, directoryName) {
      return store.db.run("INSERT INTO artifact_storage_directories(entity_kind, entity_id, directory_key, directory_name) VALUES (?, ?, ?, ?)", [entityKind, entityId, directoryKey, directoryName]);
    },

    directoriesForEntity(values) {
      return store.selectAll("SELECT * FROM artifact_storage_directories WHERE entity_kind=? AND entity_id=?", values);
    },

    entityHasDirectory(entity_kind, entity_id) {
      return store.selectOne("SELECT 1 FROM artifact_storage_directories WHERE entity_kind=? AND entity_id=?", [entity_kind, entity_id]);
    },

    restoreDirectory(entity_kind, entity_id, directory_key, directory_name) {
      return store.db.run("INSERT INTO artifact_storage_directories VALUES (?, ?, ?, ?)", [entity_kind, entity_id, directory_key, directory_name]);
    }
  };
}
