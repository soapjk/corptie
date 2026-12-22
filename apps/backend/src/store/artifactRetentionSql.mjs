// A root can hold a whole document graph. Releasing it must revisit all retired
// descendants, even if the released resource itself belongs to a live owner.
export const queueArtifactDependents = root => `
  INSERT OR IGNORE INTO child_artifact_sweep(artifact_id)
    SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_worker_session_id IS NOT NULL AND artifact_id IN (
      WITH RECURSIVE downstream(id) AS (${root} UNION
        SELECT p.artifact_id FROM artifact_consumer_pins p JOIN downstream d ON p.source_id=d.id WHERE p.kind='document')
      SELECT id FROM downstream);`;

