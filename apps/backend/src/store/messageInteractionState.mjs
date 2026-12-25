import { interactionError as fail, normalizeInteractionValues, formatInteractionSummary, onlyKeys } from "../domain/messageInteraction.mjs";
import { publicClientMessage } from "../application/publicClientMessage.mjs";

function validateCard(card, write) {
  const keys = ["messageId","definitionKey"];
  if (write) keys.push("expectedRevision","values");
  if (!onlyKeys(card,keys) || typeof card.messageId !== "string" || !card.messageId || card.messageId.length > 512
    || typeof card.definitionKey !== "string" || !/^[0-9a-f]{64}$/.test(card.definitionKey)
    || (write && (typeof card.expectedRevision !== "string" || !/^(0|[1-9]\d{0,17})$/.test(card.expectedRevision)
       || !card.values || Buffer.byteLength(JSON.stringify(card.values)) > 8192))) fail("INVALID_VALUES");
}

function sources(store, sessionId, cards) {
  const session = store.getSession(sessionId);
  if (!session || session.archived || session.deleting || session.deletedAt ||
      ["coordinationShadow","temporaryProcessing"].includes(session.sessionPurpose)) fail("SESSION_NOT_AVAILABLE");
  const items = store.timelineReadRepository.getSessionItems(sessionId, cards.map(c => c.messageId));
  return new Map(items.map(item => [item.id, publicClientMessage(item).interaction]));
}

function state(card, row) {
  const {messageId, definitionKey} = card;
  return {messageId,definitionKey,revision:String(row?.revision ?? 0),
    values:row ? JSON.parse(row.values_json) : {items:{},extras:{}},
    submittedMessageId:row?.submitted_message_id ?? null};
}

export function readMessageInteractions(store, sessionId, cards) {
  if (!Array.isArray(cards) || !cards.length || cards.length > 8) fail("INVALID_VALUES");
  for (const card of cards) validateCard(card,false);
  const definitions = sources(store,sessionId,cards);
  const rows = store.selectAll(`SELECT message_id,definition_key,values_json,revision,submitted_message_id
    FROM message_interaction_states WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))`,
    [sessionId,JSON.stringify(cards.map(c => c.messageId))]);
  const byId = new Map(rows.map(r => [r.message_id,r]));
  return cards.map(card => {
    const row = byId.get(card.messageId);
    const source = definitions.get(card.messageId);
    if (!source || source.definitionKey !== card.definitionKey || row && row.definition_key !== card.definitionKey)
      return {...card,error:source ? "SOURCE_CHANGED" : "SOURCE_REMOVED"};
    return state(card,row);
  });
}

function resolve(store, sessionId, card, submit) {
  validateCard(card,true);
  const source = sources(store,sessionId,[card]).get(card.messageId);
  if (!source) fail("SOURCE_REMOVED");
  if (source.definitionKey !== card.definitionKey) fail("SOURCE_CHANGED");
  const values = normalizeInteractionValues(source.spec,card.values,submit);
  return {spec:source.spec, values};
}

export function prepareInteractionSubmission(store, sessionId, card) {
  const {spec,values} = resolve(store, sessionId, card, true);
  return {text:formatInteractionSummary(spec,values), card:{...card,values}};
}

function writeState(store, sessionId, card, submittedId, text) {
  const {spec,values} = resolve(store, sessionId, card, Boolean(submittedId));
  if (submittedId && text !== formatInteractionSummary(spec,values)) fail("SOURCE_CHANGED");
  const {messageId,definitionKey,expectedRevision} = card;
  const row = store.selectOne(`SELECT definition_key,values_json,revision,submitted_message_id
    FROM message_interaction_states WHERE session_id=? AND message_id=?`,[sessionId,messageId]);
  if (row && row.definition_key !== definitionKey) fail("SOURCE_CHANGED");
  if (row?.submitted_message_id) fail("ALREADY_SUBMITTED");
  const json = JSON.stringify(values);
  if (!submittedId && (row?.values_json === json || (!row && json === '{"items":{},"extras":{}}'))) return state(card,row);
  if (String(row?.revision ?? 0) !== expectedRevision) fail("REVISION_CONFLICT");
  const now = new Date().toISOString();
  if (row) {
    store.db.run(`UPDATE message_interaction_states SET values_json=?,revision=revision+1,updated_at=?,submitted_message_id=?
      WHERE session_id=? AND message_id=? AND definition_key=? AND revision=? AND submitted_message_id IS NULL`,
      [json,now,submittedId,sessionId,messageId,definitionKey,expectedRevision]);
  } else {
    store.db.run(`INSERT INTO message_interaction_states
      (session_id,message_id,definition_key,schema_version,definition_json,values_json,revision,submitted_message_id,created_at,updated_at)
      VALUES (?,?,?,1,?,?,1,?,?,?)`,[sessionId,messageId,definitionKey,JSON.stringify(spec),json,submittedId,now,now]);
  }
  if (store.db.getRowsModified() !== 1) fail("REVISION_CONFLICT");
  return {messageId,definitionKey,values,revision:String(BigInt(expectedRevision)+1n),submittedMessageId:submittedId};
}

export function saveMessageInteraction(store, sessionId, card) {
  return store.runInTransaction(() => writeState(store,sessionId,card,null));
}

// Always called inside createUserMessageDelivery's transaction, never as a standalone Store command.
export function commitInteractionSubmission(store, sessionId, card, messageId, text) {
  writeState(store,sessionId,card,messageId,text);
}
