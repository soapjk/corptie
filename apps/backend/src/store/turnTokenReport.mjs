import { liveProjectionSQL, ordinarySessionSQL } from "./storedSessionProjection.mjs";

// The limit applies before grouping, not to the (much smaller) result set.
// Never return a partial sum as the report for the requested period.
const maxTurns = 20_000;

function periods(days, now) {
  const start = new Date(now);
  start.setDate(start.getDate() - days + 1);
  start.setHours(0, 0, 0, 0);
  const pad = value => String(value).padStart(2, "0");
  const buckets = [];
  while (start.getTime() <= now) {
    let label = days === 1 ? pad(start.getHours()) + ":" + pad(start.getMinutes())
      : pad(start.getMonth() + 1) + "/" + pad(start.getDate());
    const previous = buckets.at(-1);
    if (days === 1 && previous?.label === label) {
      // The clocks went back. Distinguish both occurrences for the table.
      const offset = date => {
        const minutes = -date.getTimezoneOffset();
        return " UTC" + (minutes < 0 ? "-" : "+") + pad(Math.floor(Math.abs(minutes) / 60)) + ":" + pad(Math.abs(minutes) % 60);
      };
      previous.label += offset(new Date(previous.startMs));
      label += offset(start);
    }
    buckets.push({ startMs: start.getTime(), label, engines: [] });
    // Elapsed hours cover repeated hours. Calendar days honor local DST.
    if (days === 1) start.setTime(start.getTime() + 3_600_000);
    else start.setHours(24, 0, 0, 0);
  }
  return buckets;
}

export function readTurnTokenReport(store, days, now = Date.now()) {
  if (![1, 7, 30].includes(days)) throw new RangeError("Invalid token usage period");
  const buckets = periods(days, now);
  const ranges = buckets.map((bucket, i) => [i, bucket.startMs, buckets[i + 1]?.startMs ?? now + 1]);
  const rows = store.selectAll(`
    WITH intervals(slot, lo, hi) AS (VALUES ${ranges.map(() => "(?,?,?)").join(",")}),
    readings AS (
      SELECT slot, CASE WHEN sessions.session_kind IN ('assistantChat','projectChat','worker')
          AND ${liveProjectionSQL("l")}
          AND l.deletion_status IS NOT 'deleting' AND l.creation_state IS NOT 'pending'
          AND ${ordinarySessionSQL("l")} THEN u.provider_id END AS provider_id,
        u.total, u.input, u.output, u.cache_read, u.cache_write, u.thought
      FROM intervals CROSS JOIN turn_token_usage u INDEXED BY turn_token_usage_time
      CROSS JOIN sessions ON sessions.id=u.session_id
      LEFT JOIN logical_sessions l ON l.legacy_session_id=sessions.id
      WHERE u.ended_ms>=lo AND u.ended_ms<hi
      LIMIT ?
    ), totals AS (
      SELECT slot, provider_id AS providerId, count(*) AS turns, count(total) AS measured,
        sum(total) AS total,
        CASE WHEN count(input)=count(total) THEN sum(input) END AS input,
        CASE WHEN count(output)=count(total) THEN sum(output) END AS output,
        CASE WHEN count(cache_read)=count(total) THEN sum(cache_read) END AS cacheRead,
        CASE WHEN count(cache_write)=count(total) THEN sum(cache_write) END AS cacheWrite,
        CASE WHEN count(thought)=count(total) THEN sum(thought) END AS thought
      FROM readings GROUP BY slot, provider_id
    )
    SELECT m.applied_at AS collectingSince, t.* FROM data_migrations m
    LEFT JOIN totals t ON 1 WHERE m.migration_id='turn-token-usage'`, [...ranges.flat(), maxTurns + 1]);
  let turns = 0;
  const metadata = { days, asOfMs: now, sinceMs: Date.parse(rows[0].collectingSince),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  for (const { collectingSince, slot, ...entry } of rows) {
    if (slot == null) continue;
    turns += entry.turns;
    if (turns > maxTurns) return { ...metadata, status: "rangeTooLarge", buckets: [] };
    // Hidden rows consume the scan budget, but never contribute to the report.
    if (entry.providerId != null) buckets[slot].engines.push(entry);
  }
  return { ...metadata, status: "ready", buckets };
}
