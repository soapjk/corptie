import { generatedEntityTitle, isValidEntityTitle } from '../domain/entityTitlePolicy.mjs';
import { normalizeSessionTitle, resolveAvailableSessionTitle } from '../utils/sessionTitles.mjs';

const pendingTitle = title => /^新(?:对话|任务)(?:_[A-Za-z0-9]+)?$/.test(title ?? '');
const receiptKey = sessionId => `initial-message-title:v1:${sessionId}`;

// These two fixed operations run inside the central Work/Workspace transaction.
// The host only generates text; it never reads or patches the database directly.
export const initialMessageTitleDomainHandlers = {
  readInitialMessageTitleSnapshot: snapshot,
  commitInitialMessageTitle(store, expected, proposedTitle) {
    if (!isValidEntityTitle(proposedTitle) || proposedTitle.length > 32) {
      throw Object.assign(new Error('Invalid generated title.'), { code: 'INITIAL_MESSAGE_TITLE_INVALID', statusCode: 400 });
    }
    if (store.getRuntimeState(receiptKey(expected?.sessionId))) return { applied: false, reason: 'already_applied' };
    const current = snapshot(store, expected);
    if (!current || JSON.stringify(current.expected) !== JSON.stringify(expected)) {
      return { applied: false, reason: 'context_changed' };
    }
    // Include archived names and logical names: the logical namespace remains
    // reserved even when its Session is absent from the resident UI inventory.
    const logicalNames = store.selectAll(`SELECT session_name_key FROM logical_sessions
      WHERE logical_session_id IS NOT ? AND deleted_at IS NULL AND session_name_key IS NOT NULL`,
    [expected.logical?.logical_session_id ?? null]);
    const title = resolveAvailableSessionTitle([
      ...store.listSessions(), ...store.listSessions({ archived: true })
    ], generatedEntityTitle(proposedTitle), expected.sessionId,
    new Set(logicalNames.map(row => row.session_name_key)));
    const task = expected.task ? store.updateTask(expected.task.id, { title }) : null;
    const updatedAt = new Date().toISOString();
    // A worker Session's name is derived from its Task. Both resource title and
    // stored route name change here, after verifying the original association;
    // public renameSession intentionally continues to reject derived titles.
    store.db.run('UPDATE sessions SET title=?,updated_at=? WHERE id=?', [title, updatedAt, expected.sessionId]);
    if (expected.logical) {
      store.db.run('DELETE FROM session_name_aliases WHERE logical_session_id=?', [expected.logical.logical_session_id]);
      store.db.run(`UPDATE logical_sessions SET title=?,session_name=?,session_name_key=?,updated_at=?
        WHERE logical_session_id=?`, [title, title, normalizeSessionTitle(title), updatedAt, expected.logical.logical_session_id]);
    }
    store.setRuntimeState(receiptKey(expected.sessionId), { messageId: expected.messageId, title,
      taskId: task?.id ?? null, committedAt: updatedAt });
    store.scheduleSave();
    return { applied: true, task, session: store.getSession(expected.sessionId) };
  }
};

function snapshot(store, envelope) {
  const { sessionId, messageId } = envelope ?? {};
  if (!sessionId || !messageId || store.getRuntimeState(receiptKey(sessionId))) return null;
  const session = store.getSession(sessionId);
  if (!session || session.deletedAt || session.archived || session.sessionKind === 'workChat' || !pendingTitle(session.title)) return null;
  const row = store.selectOne('SELECT title,session_kind,task_id,work_id,updated_at FROM sessions WHERE id=? AND deleted_at IS NULL', [sessionId]);
  const logical = store.selectOne(`SELECT logical_session_id,title,session_name,updated_at,routing_version,active_thread_id
    FROM logical_sessions WHERE legacy_session_id=? AND deleted_at IS NULL AND archived=0`, [sessionId]);
  const task = session.taskId ? store.getTask(session.taskId) : null;
  if (!row || session.taskId && (!task || task.deletion_status || task.archived || !pendingTitle(task.title)
      || task.auto_title_enabled === 0 || task.current_session_id && task.current_session_id !== sessionId)) return null;
  const event = store.getSessionEvent(`user-message:${messageId}`);
  if (event?.sessionId !== sessionId || event.type !== 'SessionUserMessageCreated') return null;
  const expected = { sessionId, messageId, sessionTitle: session.title,
    storedTitle: row.title, sessionKind: row.session_kind, workId: row.work_id, taskId: row.task_id,
    // Logical names have their own timestamp, unaffected by streamed execution.
    // Legacy Sessions without a logical route use their row timestamp instead.
    sessionUpdatedAt: logical ? null : row.updated_at, logical,
    task: task ? { id: task.id, title: task.title, resourceVersion: task.resource_version,
      autoTitleEnabled: task.auto_title_enabled, currentSessionId: task.current_session_id } : null };
  return { expected, session: { id: sessionId, title: session.title, taskId: session.taskId ?? null },
    messageText: String(event.payload?.message?.text ?? '').trim().slice(0, 4000) };
}
