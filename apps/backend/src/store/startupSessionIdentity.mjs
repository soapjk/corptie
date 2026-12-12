import { defaultSessionTitleForTask, resolveAvailableSessionTitle } from '../utils/sessionTitles.mjs';

// Allocate the product identity in the same writer transaction as its startup.
// Provider creation later supplies a thread and working directory for this row.
export function reserveStartupSession(store, { task, projectId, agentId, providerId, title }) {
  const prior = store.selectOne(`SELECT s.id FROM task_start_sessions r
    JOIN sessions s ON s.id=r.session_id AND s.task_id=r.task_id
    WHERE r.task_id=? AND s.deleted_at IS NULL AND json_extract(s.raw_json,'$.awaitingStartupBinding')=1`, [task.id]);
  if (prior) {
    store.db.run("UPDATE sessions SET status='blocked',summary='',raw_json=json_set(raw_json,'$.sendUnavailableReason',?) WHERE id=?",
      ['Session 正在准备工作环境。',prior.id]);
    return prior.id;
  }
  const agent = store.getAgent(agentId);
  const name = resolveAvailableSessionTitle(store.listSessionTitleIdentities(),
    title || defaultSessionTitleForTask(task.title, agent?.name));
  const session = store.createSession({ title: name, agentName: agent?.name, agentId, provider: providerId,
    taskId: task.id, projectId, sessionKind: 'worker', status: 'blocked', deferTaskProjection: true,
    raw: { awaitingStartupBinding: true, sendUnavailableReason: 'Session 正在准备工作环境。' }
  });
  store.db.run("INSERT INTO task_start_sessions VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET session_id=excluded.session_id",
    [task.id,session.id]);
  store.db.run("DELETE FROM task_start_title_inputs WHERE task_id=?", [task.id]);
  return session.id;
}

export function failReservedSession(store, id, reason) {
  if (id) store.db.run(`UPDATE sessions SET status='failed',summary=?,
    raw_json=json_set(raw_json,'$.sendUnavailableReason',?) WHERE id=? AND deleted_at IS NULL
    AND json_extract(raw_json,'$.awaitingStartupBinding')=1`, [reason,reason,id]);
}
