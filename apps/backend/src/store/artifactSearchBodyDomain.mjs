import { runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

// Large text is transferred in bounded chunks. Only the completed, current
// version replaces the searchable body; interrupted assembly remains private.
export function createArtifactSearchBodyDomain(store) {
  return {
    readPendingArtifactSearchBodies: () => {
      if (!exists(store)) return [];
      return store.selectAll("SELECT * FROM artifact_search_body_requests ORDER BY artifact_id LIMIT 8")
        .map(row => ({ artifactId: row.artifact_id, requestedVersion: row.version, contentHash: row.content_hash,
          version: store.getArtifactVersion(row.artifact_id, row.version) }));
    },
    appendArtifactSearchBody: request => runKnowledgeCommand(store, "appendArtifactSearchBody", request, input => {
      initialize(store);
      if (typeof input.indexId !== "string" || input.indexId.length > 128 || !Number.isSafeInteger(input.offset)
        || input.offset < 0 || typeof input.text !== "string" || input.text.length > 65536) fail();
      const artifact = store.getArtifact(input.artifactId);
      const version = artifact && store.getArtifactVersion(input.artifactId, artifact.approvedVersion ?? artifact.currentVersion);
      if (!version || version.version !== input.version || version.contentHash !== input.contentHash) {
        store.db.run("DELETE FROM artifact_search_body_requests WHERE artifact_id=? AND version=? AND content_hash=?", [input.artifactId, input.version, input.contentHash]);
        store.db.run("DELETE FROM artifact_search_body_assembly WHERE artifact_id=? AND index_id=?", [input.artifactId, input.indexId]);
        return false;
      }
      if (input.offset + input.text.length > version.byteLength) fail();
      if (input.offset === 0) store.db.run(`INSERT INTO artifact_search_body_assembly VALUES(?,?,0,'')
        ON CONFLICT(artifact_id) DO UPDATE SET index_id=excluded.index_id,character_offset=0,body=''`, [input.artifactId, input.indexId]);
      const previous = store.selectOne("SELECT index_id,character_offset FROM artifact_search_body_assembly WHERE artifact_id=?", [input.artifactId]);
      if (previous?.index_id !== input.indexId || previous.character_offset !== input.offset) fail();
      store.db.run("UPDATE artifact_search_body_assembly SET character_offset=?,body=body||? WHERE artifact_id=?", [input.offset + input.text.length, input.text, input.artifactId]);
      if (input.complete) {
        const body = store.selectOne("SELECT body FROM artifact_search_body_assembly WHERE artifact_id=?", [input.artifactId]).body;
        store.enqueueArtifactSearchDocument({ artifactId: artifact.artifactId, projectId: artifact.projectId,
          title: artifact.title, summary: artifact.summary, kind: artifact.kind, categoryPath: artifact.categoryPath,
          tags: artifact.tags, aliases: artifact.aliases, keywords: artifact.keywords, body });
        store.db.run("DELETE FROM artifact_search_body_requests WHERE artifact_id=? AND version=? AND content_hash=?", [input.artifactId, input.version, input.contentHash]);
        store.db.run("DELETE FROM artifact_search_body_assembly WHERE artifact_id=?", [input.artifactId]);
      }
      return true;
    })
  };
}

export function queueArtifactFullSearchBody(store, artifactId, { force = false } = {}) {
  const artifact = store.getArtifact(artifactId);
  const version = artifact && store.getArtifactVersion(artifactId, artifact.approvedVersion ?? artifact.currentVersion);
  if (!version?.storageKey || !/^(text\/|application\/(markdown|x-markdown))/i.test(version.mimeType)
    || !force && version.byteLength <= 262140) return;
  initialize(store);
  store.db.run(`INSERT INTO artifact_search_body_requests VALUES(?,?,?) ON CONFLICT(artifact_id)
    DO UPDATE SET version=excluded.version,content_hash=excluded.content_hash`, [artifactId, version.version, version.contentHash]);
}
function exists(store) { return Boolean(store.selectOne("SELECT 1 FROM sqlite_master WHERE name='artifact_search_body_requests'")); }
function initialize(store) {
  store.db.run(`CREATE TABLE IF NOT EXISTS artifact_search_body_requests(artifact_id TEXT PRIMARY KEY,version INTEGER NOT NULL,content_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS artifact_search_body_assembly(artifact_id TEXT PRIMARY KEY,index_id TEXT NOT NULL,character_offset INTEGER NOT NULL,body TEXT NOT NULL);`);
}
function fail() { throw Object.assign(new Error("Artifact search body changed during assembly."), { code: "ARTIFACT_INDEX_CONFLICT", statusCode: 409 }); }
