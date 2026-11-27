export function conflictStepAnswered(store, sessionId, plan, step) {
  const question = step.reason.replace(/^需要用户决定：/u, "").trim();
  return Boolean(store.selectOne(`SELECT 1 FROM session_items WHERE session_id=? AND type='userInput'
    AND status='submitted' AND created_at>=? AND json_extract(raw_metadata_json,'$.conflictStepId')=?
    AND json_extract(raw_metadata_json,'$.userInput.questions[0].question')=? LIMIT 1`,
    [sessionId,plan.createdAt,step.stepId,question]));
}
