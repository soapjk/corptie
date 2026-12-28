// Keep one repository integration and one automatic sync per following
// checkout. A manual retry clears the grant but retains the original scope.
export function apply(db) {
  db.run(`ALTER TABLE worktree_integration_jobs ADD COLUMN auto_follow_source_id TEXT NOT NULL DEFAULT '';
    UPDATE worktree_integration_jobs
       SET auto_follow_source_id=json_extract(details_json,'$.automaticFollow.worktreeId')
     WHERE json_type(details_json,'$.automaticFollow.worktreeId')='text';
    DROP INDEX idx_worktree_integration_jobs_active;
    CREATE UNIQUE INDEX idx_worktree_integration_jobs_active
      ON worktree_integration_jobs(repository_id,auto_follow_source_id)
      WHERE status NOT IN ('completed','canceled');`);
}

export function verify(db) {
  return Boolean(db.get(`SELECT 1 FROM pragma_index_info('idx_worktree_integration_jobs_active')
    WHERE seqno=1 AND name='auto_follow_source_id'`))
    && !db.get(`SELECT 1 FROM worktree_integration_jobs WHERE auto_follow_source_id
      IS NOT COALESCE(json_extract(details_json,'$.automaticFollow.worktreeId'),'') LIMIT 1`);
}
