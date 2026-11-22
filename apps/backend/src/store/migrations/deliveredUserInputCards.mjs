import { validateInteractionAnswers, withSubmittedUserInputAnswers } from "../../application/interactionInput.mjs";

// Older message-mode replies recorded only the rendered question and answers.
// Recover unambiguous choices from the accepted message without dispatching it again.
export function repairDeliveredUserInputCards({ db, selectAll }) {
  const marker = " 中的问题：\n\n";
  const prefix = "回答消息 ";
  // Start with acknowledged deliveries. The timeline is much larger and its
  // primary key can locate each question directly.
  const cards = selectAll(`SELECT i.session_id,i.id,i.raw_metadata_json,a.text
    FROM message_deliveries d
    CROSS JOIN agent_operations a ON a.task_id=d.message_id AND a.session_id=d.session_id
    CROSS JOIN session_items i ON i.session_id=d.session_id
      AND i.id=substr(a.text,length('回答消息 ')+1,instr(a.text,?)-length('回答消息 ')-1)
    WHERE d.provider_turn_id IS NOT NULL AND d.provider_turn_id=a.target_turn_id
      AND a.kind='user' AND substr(a.text,1,length('回答消息 '))=? AND instr(a.text,?)>length('回答消息 ')
      AND i.type='userInput' AND i.status='dispatching' AND i.binding_id=d.binding_id
      AND a.created_at>=i.created_at AND CASE WHEN json_valid(i.raw_metadata_json) THEN
        json_extract(i.raw_metadata_json,'$.userInput.responseMode')='message'
        AND json_type(i.raw_metadata_json,'$.userInputDispatch') IS NULL END
    GROUP BY i.session_id,i.id HAVING count(*)=1`, [marker, prefix, marker]);
  for (const card of cards) {
    const input = JSON.parse(card.raw_metadata_json).userInput;
    if (!Array.isArray(input.questions) || !input.questions.length || input.questions.some(q => q.isSecret)) continue;
    let rest = card.text.slice((prefix + card.id + marker).length);
    const answers = {};
    for (const [index, question] of input.questions.entries()) {
      const label = question.question + "\n";
      if (!rest.startsWith(label)) break;
      rest = rest.slice(label.length);
      const next = input.questions[index + 1];
      const separator = next && "\n\n" + next.question + "\n";
      const end = next ? rest.indexOf(separator) : rest.length;
      if (end < 0 || (next && rest.lastIndexOf(separator) !== end)) break;
      const value = rest.slice(0, end);
      // A free-form semicolon is indistinguishable from a multi-select separator.
      if (value.includes("；") && (question.isOther || !question.options || question.options.some(option => option.label.includes("；")))) break;
      answers[question.id] = value ? value.split("；") : [];
      rest = next ? rest.slice(end + 2) : "";
    }
    if (rest || !validateInteractionAnswers(input, answers)) continue;
    const repaired = withSubmittedUserInputAnswers({ rawMetadataJSON: card.raw_metadata_json }, answers);
    db.run(`UPDATE session_items SET status='submitted',raw_metadata_json=?
      WHERE session_id=? AND id=? AND status='dispatching' AND raw_metadata_json=?`,
    [repaired.rawMetadataJSON, card.session_id, card.id, card.raw_metadata_json]);
  }
}
