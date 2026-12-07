import { QUICK_MESSAGE_COMMON, rankQuickMessages } from "../../application/quickMessageRecommendations.mjs";
import { QueryCache } from "../queryCache.mjs";

const caches = new WeakMap();

export function readQuickMessages(store, sessionId) {
  const session = store.selectOne("SELECT task_id AS taskId FROM sessions WHERE id=? AND deleted_at IS NULL", [sessionId]);
  if (!session) throw Object.assign(new Error("Session unavailable"), { code: "SESSION_NOT_AVAILABLE", status: 404 });
  const scopeId = session.taskId ?? sessionId;
  const scope = `${session.taskId ? "task" : "session"}:${scopeId}`;
  const connection = store.db;
  const cacheable = connection.readOnly || !connection.inTransaction;
  let cache = caches.get(connection);
  if (!cache) caches.set(connection, cache = new QueryCache(128, 512 * 1024));
  const existing = cacheable ? cache.get(scope) : null;
  const build = store.selectOne("SELECT ready,common_revision FROM quick_message_build_v1 WHERE id=1");
  const revisions = store.selectAll(`SELECT s.id,COALESCE(r.revision,0) AS revision FROM sessions s
    LEFT JOIN quick_message_revisions_v1 r ON r.session_id=s.id
    WHERE ${session.taskId ? "s.task_id=?" : "s.id=?"} AND s.deleted_at IS NULL ORDER BY s.id`, [scopeId]);
  const watermark = JSON.stringify([1, build.ready, build.common_revision, revisions]);
  if (existing?.watermark === watermark) return existing.value;
  if (!build.ready) return { ...rankQuickMessages([], [], session.taskId), preparationStatus: "building" };
  const taskRows = store.selectAll(`SELECT q.text,MAX(q.last_at) AS created_at,SUM(q.count) AS count,s.task_id
    FROM sessions s JOIN quick_message_stats_v1 q ON q.session_id=s.id
    WHERE ${session.taskId ? "s.task_id=?" : "s.id=?"} AND s.deleted_at IS NULL
    GROUP BY q.text ORDER BY count DESC,created_at DESC,q.text LIMIT 2000`, [scopeId]);
  const commonTexts = QUICK_MESSAGE_COMMON;
  const commonRows = store.selectAll(`SELECT q.text,MAX(q.last_at) AS created_at,SUM(q.count) AS count,
    COUNT(DISTINCT s.task_id) AS task_count FROM quick_message_stats_v1 q JOIN sessions s ON s.id=q.session_id
    WHERE trim(q.text) IN (${commonTexts.map(() => "?").join(",")}) AND s.deleted_at IS NULL
    GROUP BY q.text ORDER BY count DESC,created_at DESC LIMIT 2000`, commonTexts);
  const value = rankQuickMessages(taskRows, commonRows, session.taskId);
  for (const item of value.items) Object.freeze(item);
  Object.freeze(value.items);
  Object.freeze(value);
  if (cacheable) cache.set(scope, { watermark, value });
  return value;
}
