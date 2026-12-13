import { mailboxFacts } from "../repositories/mailboxFacts.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { formalMessageEventSQL } from "../sessionEventSemantics.mjs";
import { memoryMessagePredicate } from "../memoryMessageSources.mjs";
import { isMailboxTimelineInput } from "../../application/mailboxTimelinePolicy.mjs";
import { migrationPages } from "./rowBatches.mjs";
import { migrateAutomationTimelineV2 } from "./automationTimelineV2.mjs";
import { LEGACY_PROVIDER_NOISE_WHERE, LEGACY_PROVIDER_NOISE_MIGRATION_ID as noise } from "./sessionHistoryMigrations.mjs";
import { TimelineMutationRepository } from "../repositories/timelineMutationRepository.mjs";

const events = "session-event-message-projections-v1";
const mailbox = "mailbox-inputs-outside-conversation-v2";
// const navigation = "navigation-messages-v1";
const decision = "session-item-decision-type-v1";
const bindings = "inbox-owner-bindings-v1";
const tools = "late-tool-turn-owners-v1";

// Session order lets the first screen use exact timestamps as soon as its own
// history is indexed. Archived sessions then continue from the same checkpoints.
function* eventPages(db, scheduled, onResidentReady) {
  db.run("CREATE TABLE IF NOT EXISTS migration_row_progress(id TEXT PRIMARY KEY,last_row INTEGER NOT NULL)");
  db.run("CREATE TEMP TABLE event_page(event_id,session_id,created_at,sequence,formal,memory,scheduled)");
  // The flag follows payload_json in the source record. Read its sparse index
  // once so irrelevant events never have to fetch a large overflow payload to
  // test the flag. Recheck the current flag on every candidate; live mutations
  // between pages are maintained by the projection triggers.
  db.run(`CREATE TEMP TABLE confirmed_event_rows(id INTEGER PRIMARY KEY);
    INSERT INTO confirmed_event_rows SELECT rowid FROM session_events INDEXED BY idx_session_events_agent_message
    WHERE has_agent_message=1`);
  function* sessionPages(sessionId) {
    const key = "history-events-session:" + sessionId;
    let cursor = db.get("SELECT last_row FROM migration_row_progress WHERE id=?",[key])?.last_row;
    if (cursor === -1) return;
    for (;;) {
      const first = db.get(`SELECT sequence FROM session_events WHERE session_id=? AND sequence>?
        ORDER BY sequence LIMIT 1`,[sessionId,cursor ?? Number.MIN_SAFE_INTEGER]);
      const end = first ? first.sequence + 1023 : -1;
      db.run("BEGIN IMMEDIATE");
      try {
        if (first) {
          db.run("DELETE FROM event_page");
          db.run(`INSERT INTO event_page SELECT event_id,session_id,created_at,sequence,${formalMessageEventSQL()},
            ${memoryMessagePredicate()},type LIKE 'ScheduledSession%' FROM session_events
            WHERE session_id=? AND sequence BETWEEN ? AND ?
            AND (type IN ('user/message','SessionUserMessageCreated','user.message.accepted','assistant.message.completed')
              OR type LIKE 'ScheduledSession%' OR rowid IN (SELECT id FROM confirmed_event_rows))`,
          [sessionId,first.sequence,end]);
          db.run("INSERT OR REPLACE INTO session_formal_messages SELECT event_id,session_id,created_at FROM event_page WHERE formal");
          db.run("INSERT OR IGNORE INTO memory_message_sequences SELECT session_id,sequence FROM event_page WHERE memory");
          if (scheduled) db.run("INSERT OR IGNORE INTO scheduled_timeline_backfill SELECT event_id FROM event_page WHERE scheduled");
        }
        db.run("INSERT OR REPLACE INTO migration_row_progress VALUES (?,?)",[key,end]);
        db.run("COMMIT");
      } catch (error) {
        db.run("ROLLBACK");
        throw error;
      }
      yield;
      if (!first) return;
      cursor = end;
    }
  }
  const resident = new Set(db.all("SELECT id FROM sessions WHERE deleted_at IS NULL AND archived=0").map(r=>r.id));
  for (const id of resident) yield* sessionPages(id);
  onResidentReady?.();
  // Seek to each distinct owner using the (session_id,sequence) index. This
  // includes orphaned historical events without rereading all resident rows.
  let next = db.get("SELECT session_id FROM session_events ORDER BY session_id LIMIT 1");
  while (next) {
    const id = next.session_id;
    if (!resident.has(id)) yield* sessionPages(id);
    next = db.get("SELECT session_id FROM session_events WHERE session_id>? ORDER BY session_id LIMIT 1",[id]);
  }
  db.run("BEGIN IMMEDIATE");
  try {
    db.run("INSERT OR IGNORE INTO data_migrations VALUES (?,?)",[events,new Date().toISOString()]);
    db.run("DELETE FROM migration_row_progress WHERE id GLOB 'history-events-session:*' OR id=?",[events]);
    db.run("COMMIT");
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
  yield;
  db.run("DROP TABLE temp.event_page; DROP TABLE temp.confirmed_event_rows");
}

function* backfillPages(db, onResidentReady, onMessageTimesReady) {
  const done = id => db.get("SELECT 1 FROM data_migrations WHERE migration_id=?", [id]);
  const finish = id => db.run("INSERT OR IGNORE INTO data_migrations VALUES (?,?)", [id,new Date().toISOString()]);
  const selectOne = db.get.bind(db), selectAll = db.all.bind(db);
  const scheduled = !done("automation-run-timeline-v2");
  if (!done(events)) yield* eventPages(db, scheduled, onResidentReady);
  else onResidentReady?.();
  onMessageTimesReady?.();
  // Older stores can use this partial index for exact reads until the projection is complete.
  db.run("DROP INDEX IF EXISTS idx_session_events_formal_message");
  if (scheduled) yield* migrateAutomationTimelineV2({db,selectOne,selectAll});

  const fixOwners = !done(tools);
  if (fixOwners) db.run(`CREATE TABLE IF NOT EXISTS history_tool_candidates(
    binding_id TEXT,session_id TEXT,item_id TEXT,old_turn TEXT,started_at TEXT,owner TEXT,ambiguous INTEGER DEFAULT 0,
    UNIQUE(binding_id,session_id,item_id))`);
  const cleanMailbox = !done(mailbox), cleanNoise = !done(noise), fixDecisions = !done(decision);
  // const buildNavigation = !done(navigation);
  if (cleanMailbox || cleanNoise || fixDecisions /* || buildNavigation */ || fixOwners) {
    const timeline = new TimelineMutationRepository({ getDatabase: () => db, selectOne, selectAll,
      scheduleSave() {}, notifyTimelineDirty() {} });
    yield* migrationPages(db,"history-items-merged-v1","session_items",(start,end) => {
      const rows = db.all(`SELECT i.rowid,i.id,i.session_id,i.turn_id,i.binding_id,i.created_at,i.type,(${LEGACY_PROVIDER_NOISE_WHERE}) AS noise,
        CASE WHEN type IN ('userMessage','automationEvent') THEN raw_metadata_json END AS metadata
        /* , CASE WHEN type IN ('agentMessage','userMessage') AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning')
             THEN substr(COALESCE(presentation_text,text,''),1,180) ELSE '' END AS preview */
        , CASE WHEN type IN ('commandExecution','fileChange','mcpToolCall','webSearch') THEN
          (SELECT t.started_at FROM session_turns t WHERE t.session_id=i.session_id
            AND t.turn_id=i.turn_id AND t.binding_id=i.binding_id AND t.started_at>i.created_at) END AS misplaced_start
        FROM session_items i WHERE i.rowid>? AND i.rowid<=?`,[start,end]);
      for (const row of rows) {
        if (cleanNoise && row.noise) {
          const original = db.get("SELECT * FROM session_items WHERE rowid=?",[row.rowid]);
          db.run("INSERT OR REPLACE INTO session_item_archive_v1 VALUES(?,?,?,?,?)",
            [row.session_id,row.id,noise,new Date().toISOString(),JSON.stringify(original)]);
          db.run("DELETE FROM session_items WHERE rowid=?",[row.rowid]);
        } else if (cleanMailbox && isMailboxTimelineInput({type:row.type,id:row.id,sessionId:row.session_id,rawMetadataJSON:row.metadata},mailboxFacts(selectOne))) {
          timeline.removeItem(row.session_id,row.id);
        } else if (fixDecisions && row.type === "approval") {
          db.run("UPDATE session_items SET type='choice' WHERE rowid=?",[row.rowid]);
//         } else if (buildNavigation && ["userMessage","agentMessage"].includes(row.type)) {
//           db.run("INSERT OR REPLACE INTO navigation_messages VALUES(?,?,?,?,?,?)",
//             [row.session_id,row.id,row.turn_id,row.created_at,row.type,row.preview]);
        } else if (fixOwners && row.misplaced_start) {
          db.run(`INSERT OR IGNORE INTO history_tool_candidates(binding_id,session_id,item_id,old_turn,started_at)
            VALUES(?,?,?,?,?)`,[row.binding_id,row.session_id,row.id,row.turn_id,row.misplaced_start]);
        }
      }
    },256);
    if (cleanMailbox) db.run("DELETE FROM legacy_mailbox_items");
    for (const id of [mailbox,noise,decision /*, navigation */]) {
      db.run("DELETE FROM migration_row_progress WHERE id=?", [id]);
      finish(id);
    }
  }

  const buildBindings = !done(bindings);
  if (buildBindings || fixOwners) {
    db.run("CREATE TEMP TABLE inbox_page(session_id,logical_session_id,binding_id,item_id,turn_id,received_at,tool_start)");
    yield* migrationPages(db,"history-inbox-merged-v1","provider_event_inbox",(start,end) => {
      db.run("DELETE FROM inbox_page");
      db.run(`INSERT INTO inbox_page SELECT session_id,logical_session_id,binding_id,item_id,turn_id,received_at,
        event_type='tool.started' AND status='applied' FROM provider_event_inbox WHERE rowid>? AND rowid<=?`,[start,end]);
      if (buildBindings) db.run(`INSERT OR IGNORE INTO inbox_owner_bindings
        SELECT session_id,binding_id FROM inbox_page WHERE session_id IS NOT NULL UNION ALL
        SELECT logical_session_id,binding_id FROM inbox_page WHERE logical_session_id IS NOT NULL`);
      if (fixOwners) {
        const matches = db.all(`SELECT c.rowid,e.turn_id FROM inbox_page e CROSS JOIN history_tool_candidates c
          ON c.binding_id=e.binding_id AND c.session_id=e.session_id AND c.item_id=e.item_id
          JOIN session_turns t ON t.session_id=e.session_id AND t.binding_id=e.binding_id AND t.turn_id=e.turn_id
          WHERE e.tool_start AND e.received_at<c.started_at`);
        for (const row of matches) db.run(`UPDATE history_tool_candidates SET ambiguous=ambiguous OR
          (owner IS NOT NULL AND owner<>?), owner=? WHERE rowid=?`,[row.turn_id,row.turn_id,row.rowid]);
      }
    });
    db.run("DROP TABLE temp.inbox_page");
    db.run("DELETE FROM migration_row_progress WHERE id=?", [bindings]);
    finish(bindings);
  }
  if (fixOwners) {
    yield* migrationPages(db,tools,"history_tool_candidates",(start,end) => {
      db.run(`UPDATE session_items AS i SET turn_id=c.owner,turn_status=t.execution_status
        FROM history_tool_candidates c JOIN session_turns t ON t.session_id=c.session_id AND t.binding_id=c.binding_id AND t.turn_id=c.owner
        WHERE c.rowid>? AND c.rowid<=? AND NOT c.ambiguous AND c.owner<>c.old_turn AND t.ended_at<=c.started_at
          AND t.execution_status IN ('completed','failed','cancelled')
          AND i.session_id=c.session_id AND i.id=c.item_id AND i.binding_id=c.binding_id AND i.turn_id=c.old_turn`,[start,end]);
    },128);
  }
  db.run("DROP TABLE IF EXISTS history_tool_candidates");
}

export async function backfillStoreHistory(db, { background = false, onResidentReady, onMessageTimesReady } = {}) {
  // Leave time for SQLite busy handlers on other connections to retry.
  for (const _ of backfillPages(db, onResidentReady, onMessageTimesReady)) {
    if (background) await delay(25);
  }
}
