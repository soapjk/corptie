// These repairs run on the pre-v45 schema. The task, not the logical
// session, owns deletion state here. Never call a current timeline writer.
// Projection-only upgrade: originals, delivery receipts and Turns stay intact.
// The existing delete triggers generate revisions for every connected client.
export function migrateMailboxTimeline({ db, selectAll, selectOne, runDataMigrationOnce }) {
  if (!selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_requests'")) return;
  runDataMigrationOnce("coordination-host-receipts-v1", () => {
    let cursor=0;
    while(true){
      const rows=selectAll(`SELECT i.rowid AS cursor,i.*,r.request_id,r.dispatch_json FROM session_items i
        JOIN coordination_requests r ON r.response_item_id=i.id
        JOIN sessions s ON s.id=i.session_id AND s.deleted_at IS NULL AND s.task_id=r.parent_task_id
        JOIN tasks t ON t.id=s.task_id AND t.deletion_status IS NULL
        JOIN logical_sessions l ON l.logical_session_id=r.main_session_id AND l.legacy_session_id=s.id AND l.deleted_at IS NULL
        WHERE i.rowid>? AND i.type='agentMessage'
        AND NOT EXISTS(SELECT 1 FROM deleted_user_messages d WHERE d.session_id=s.id AND d.message_id=i.id) AND i.id=r.request_id||':reply' AND json_valid(r.dispatch_json)
        AND json_array_length(r.dispatch_json)>0 ORDER BY i.rowid LIMIT 100`,[cursor]);
      if(!rows.length)break;
      for(const row of rows){
        cursor=row.cursor;
        let raw;try{raw=JSON.parse(row.raw_metadata_json??'{}');}catch{continue;}
        if(raw.executionMode!=="coordination-request")continue;
        const dispatches=JSON.parse(row.dispatch_json);
        const ids=dispatches.map(d=>d.dispatchId).filter(Boolean);
        const batches=ids.length ? selectAll(`SELECT DISTINCT progress_batch_id FROM task_coordination_dispatches
          WHERE dispatch_id IN (${ids.map(()=>'?').join(',')}) AND progress_batch_id IS NOT NULL`,ids) : [];
        const batchId=batches.length===1 ? batches[0].progress_batch_id : null;
        if(batchId && selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=?",[row.session_id,`coordination-progress:${batchId}`])) {
          db.run("DELETE FROM session_items WHERE session_id=? AND id=?", [row.session_id,row.id]);
        } else {
          db.run("UPDATE session_items SET text=?, raw_metadata_json=? WHERE session_id=? AND id=?", [
            `已受理 ${dispatches.length} 项指令。`, JSON.stringify({...raw,coordinationEvent:{kind:"receipt",batchId}}),
            row.session_id, row.id
          ]);
        }
      }
    }
  });

}

export function migrateDispatchResponses({ db, selectAll, selectOne, runDataMigrationOnce }) {
  runDataMigrationOnce("request-dispatch-response-v2", () => {
    let cursor = 0;
    for (;;) {
      const rows = selectAll(`SELECT r.rowid AS cursor,r.*,l.legacy_session_id FROM coordination_requests r
        JOIN logical_sessions l ON l.logical_session_id=r.main_session_id AND l.deleted_at IS NULL
        JOIN tasks t ON t.id=r.parent_task_id AND t.deletion_status IS NULL
        JOIN sessions s ON s.id=l.legacy_session_id AND s.task_id=r.parent_task_id AND s.deleted_at IS NULL
        JOIN session_items input ON input.session_id=s.id AND input.id=r.message_id AND input.type='userMessage'
        WHERE r.rowid>? AND NOT EXISTS (SELECT 1 FROM deleted_user_messages d
          WHERE d.session_id=s.id AND d.message_id=r.request_id||':reply')
          AND r.status='completed' AND json_valid(r.dispatch_json) AND json_array_length(r.dispatch_json)>0
          AND (r.response_item_id GLOB 'coordination-progress:*' OR
            (r.response_item_id IS NULL OR r.response_item_id=r.request_id||':reply') AND NOT EXISTS
             (SELECT 1 FROM session_items reply WHERE reply.session_id=s.id AND reply.id=r.request_id||':reply'))
        ORDER BY r.rowid LIMIT 100`, [cursor]);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.cursor;
        const dispatches = JSON.parse(row.dispatch_json);
        const batch = selectOne(`SELECT MIN(d.progress_batch_id) AS id FROM json_each(?) item
          JOIN task_coordination_dispatches d ON d.dispatch_id=json_extract(item.value,'$.dispatchId')
          WHERE d.parent_task_id=? AND d.source_session_id=? HAVING COUNT(DISTINCT d.progress_batch_id)=1`,
        [row.dispatch_json,row.parent_task_id,row.main_session_id]);
        repairLegacyResponse(db, selectOne, row, batch?.id ?? null, dispatches);
      }
    }
  });
}

// Preserve a reply already present at this position, including its metadata.
// Only a request that owns the progress card may use the card as its receipt.
function repairLegacyResponse(db, selectOne, row, batchId, dispatches) {
  const batch = batchId && selectOne(`SELECT b.source_turn_id,p.plan_id,p.instruction_id
    FROM coordination_progress_batches b LEFT JOIN execution_plan_batches link USING(batch_id)
    LEFT JOIN execution_checklist_plans p ON p.plan_id=link.plan_id AND p.task_id=b.parent_task_id
    WHERE b.batch_id=? AND b.source_session_id=? AND b.parent_task_id=?`, [batchId, row.main_session_id, row.parent_task_id]);
  const ownsCard = batch && (batch.plan_id
    ? batch.instruction_id && [row.message_id, row.operation_id].includes(batch.instruction_id)
    : batch.source_turn_id === `coordination:${row.request_id}:${row.attempt}`);
  const replyId = row.request_id + ":reply";
  const sessionId = row.legacy_session_id;
  const card = "coordination-progress:" + (batch?.plan_id ?? batchId);
  const rejected = dispatches.filter(item => item.delivered === false);
  let response = replyId;
  if (!selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=?", [sessionId, replyId])) {
    if (ownsCard && !rejected.length && selectOne(
      "SELECT 1 FROM session_items WHERE session_id=? AND id=? AND type='coordinationProgress'", [sessionId, card])) {
      response = card;
    } else {
      const reused = dispatches.filter(item => item.reused).length;
      const text = rejected.length ? `本次有 ${rejected.length} 项指令未投递。${rejected[0].errorMessage ?? ""}其余受理 ${dispatches.length-rejected.length} 项。`
        : reused ? `本次新增 ${dispatches.length-reused} 项子任务指令，复用 ${reused} 项已有指令。`
        : `本次已受理 ${dispatches.length} 项子任务指令。`;
      const metadata = JSON.stringify({ executionMode: "coordination-request", requestId: row.request_id,
        replyToMessageId: row.message_id, sourceSessionId: row.shadow_session_id,
        coordinationEvent: {kind: "receipt", requestId: row.request_id, sessionId: row.main_session_id, batchId: batch?.plan_id ?? batchId} });
      db.run(`INSERT INTO session_items(id,session_id,turn_id,turn_status,type,title,text,raw_metadata_json,
          presentation_role,status,created_at,logical_session_id)
        VALUES(?,?,?,'completed','agentMessage','Agent',?,?,'final_answer','completed',?,?)`,
        [replyId, sessionId, row.request_id, text, metadata, row.created_at, row.main_session_id]);
    }
  }
  if (row.response_item_id !== response) db.run("UPDATE coordination_requests SET response_item_id=? WHERE request_id=?", [response, row.request_id]);
}
