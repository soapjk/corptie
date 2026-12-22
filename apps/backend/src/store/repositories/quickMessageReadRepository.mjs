import { activeWorkerSessionSQL } from "../workerSessionScope.mjs";
import { QUICK_MESSAGE_COMMON, rankQuickMessages } from "../../application/quickMessageRecommendations.mjs";
import { QueryCache } from "../queryCache.mjs";

const caches = new WeakMap();

export function readQuickMessages(store, sessionId) {
  const session = store.selectOne(`SELECT l.logical_session_id AS workerSessionId, COALESCE(r.revision,0) AS revision
    FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id AND ${activeWorkerSessionSQL}
    LEFT JOIN quick_message_revisions_v1 r ON r.session_id=s.id
    WHERE s.id=? AND s.deleted_at IS NULL`, [sessionId]);
  if (!session) throw Object.assign(new Error("Session unavailable"), { code: "SESSION_NOT_AVAILABLE", status: 404 });
  const scope = sessionId;
  const connection = store.db;
  const cacheable = connection.readOnly || !connection.inTransaction;
  let cache = caches.get(connection);
  if (!cache) caches.set(connection, cache = new QueryCache(128, 512 * 1024));
  const existing = cacheable ? cache.get(scope) : null;
  const build = store.selectOne("SELECT ready,common_revision FROM quick_message_build_v1 WHERE id=1");
  const watermark = JSON.stringify([build.ready, build.common_revision, session.revision, session.workerSessionId]);
  if (existing?.watermark === watermark) return existing.value;
  if (!build.ready) return { ...rankQuickMessages([], [], session.workerSessionId), preparationStatus: "building" };
  const workerSessionRows = store.selectAll(`SELECT text,last_at AS created_at,count
    FROM quick_message_stats_v1 WHERE session_id=? ORDER BY count DESC,last_at DESC,text LIMIT 2000`, [sessionId]);
  const commonTexts = QUICK_MESSAGE_COMMON;
  const commonRows = store.selectAll(`SELECT q.text,MAX(q.last_at) AS created_at,SUM(q.count) AS count,
    COUNT(DISTINCT l.logical_session_id) AS worker_count FROM quick_message_stats_v1 q JOIN sessions s ON s.id=q.session_id
    JOIN logical_sessions l ON l.legacy_session_id=s.id AND ${activeWorkerSessionSQL}
    WHERE trim(q.text) IN (${commonTexts.map(() => "?").join(",")}) AND s.deleted_at IS NULL
    GROUP BY q.text ORDER BY count DESC,created_at DESC LIMIT 2000`, commonTexts);
  const value = rankQuickMessages(workerSessionRows, commonRows, session.workerSessionId);
  for (const item of value.items) Object.freeze(item);
  Object.freeze(value.items);
  Object.freeze(value);
  if (cacheable) cache.set(scope, { watermark, value });
  return value;
}
