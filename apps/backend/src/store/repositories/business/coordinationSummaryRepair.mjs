export function createCoordinationSummaryRepairRecords(store) {
  return {
    reportPage(after) {
      return store.selectAll(`SELECT report_id,main_session_id,body FROM coordination_shadow_reports
      WHERE report_id>? ORDER BY report_id LIMIT 100`, [after]);
    },

    summaryItems(sessionId, pattern) {
      return store.selectAll(`SELECT id,text FROM session_items
        WHERE session_id=? AND id GLOB ? AND type='agentMessage'`, [sessionId, pattern]);
    }
  };
}
