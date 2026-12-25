import { createHash } from "node:crypto";

export const presentations = ["compact", "quickEntry", "grid", "segmented", "stepper", "slider"];
export function interactionError(code) {
  throw Object.assign(new Error(code), { code });
}
const invalid = () => interactionError("INVALID_DEFINITION");
const plain = obj => obj !== null && typeof obj === "object" && !Array.isArray(obj);
export const onlyKeys = (o, keys) => plain(o) && Object.keys(o).every(k => keys.includes(k));
const label = (s, n) => typeof s === "string" && s.trim() && s.length <= n && !/[\u0000-\u001f\u007f]/u.test(s) ? s.trim() : invalid();
const count = n => Number.isInteger(n) && n > 0 && n <= 9999 ? n : invalid();
const milli = n => Math.round(n * 1000);
const decimal = n => Number.isFinite(n) && Math.abs(n) <= 1e6 && milli(n) / 1000 === n;
function normalizeExtra(e, i) {
  if (!plain(e)) invalid();
  const id = "e" + i, name = label(e.name, 40);
  if (e.type === "rating") {
    if (!onlyKeys(e, ["name","type","labels"]) || !Array.isArray(e.labels) || e.labels.length < 2 || e.labels.length > 7) invalid();
    const labels = e.labels.map(s => label(s, 24));
    if (new Set(labels).size !== labels.length) invalid();
    return { id, type:e.type, name, labels };
  }
  const { min, max, step } = e;
  if (e.type !== "number" || !onlyKeys(e, ["name","type","unit","min","max","step"])
    || ![min,max,step].every(decimal) || min >= max || step <= 0 || (milli(max)-milli(min)) % milli(step)) invalid();
  return { id, type:e.type, name, unit:label(e.unit,12), min, max, step };
}

export function normalizeInteractionSpec(data) {
  if (!onlyKeys(data, ["version","type","title","unit","target","items","extras","presentation"])
      || data.version !== 1 || data.type !== "progress" || !Array.isArray(data.items) || !data.items.length || data.items.length > 32
      || (data.extras !== undefined && (!Array.isArray(data.extras) || data.extras.length > 2))
      || (data.presentation !== undefined && !presentations.includes(data.presentation))) invalid();
  const target = count(data.target);
  const items = data.items.map((it, i) => {
    if (!onlyKeys(it, ["name","target","reps","seconds","weightKg"]) || (it.reps !== undefined && it.seconds !== undefined)) invalid();
    if (it.weightKg !== undefined && (!decimal(it.weightKg) || it.weightKg <= 0)) invalid();
    return {id:"i"+i, name:label(it.name,40), target:it.target === undefined ? target : count(it.target),
      ...(it.reps !== undefined && {reps:count(it.reps)}), ...(it.seconds !== undefined && {seconds:count(it.seconds)}),
      ...(it.weightKg !== undefined && {weightKg:it.weightKg})};
  });
  return {version:1, type:"progress", title:label(data.title,60), unit:label(data.unit,12),
    target, items, extras:(data.extras ?? []).map(normalizeExtra), ...(data.presentation && {presentation:data.presentation})};
}

function objectKeys(value) {
  if (Array.isArray(value)) return value.reduce((sum, v) => sum + objectKeys(v), 0);
  return plain(value) ? Object.values(value).reduce((sum,v) => sum + 1 + objectKeys(v), 0) : 0;
}

// Only a single top-level trailing fence can become an editable surface. Other Markdown stays inert.
export function parseInteractionBlock(text) {
  if (!text?.includes("```corptie-ui")) return;
  let fence, start, body, end;
  const lines = /^([ ]{0,3})(`{3,}|~{3,})([^\r\n]*)/gm;
  for (const match of text.matchAll(lines)) {
    const [,indent,mark,info] = match;
    if (fence) {
      if (mark[0] === fence[0] && mark.length >= fence.length && !info.trim()) {
        if (start != null && end == null) end = match.index;
        fence = null;
      }
    } else {
      fence = mark;
      if (!indent && mark === "```" && info.trim() === "corptie-ui") {
        if (start != null) invalid();
        start = match.index;
        body = match.index + match[0].length;
      }
    }
  }
  if (start == null) return;
  if (end == null || text.slice(end).trim() !== "```") invalid();
  const raw = text.slice(body,end);
  if (Buffer.byteLength(raw) > 32768) invalid();
  try {
    const data = JSON.parse(raw);
    // Count keys in the valid token stream before accepting JSON.parse's last-wins objects.
    let keys = 0;
    for (const m of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)) if (m[1]) keys++;
    if (keys !== objectKeys(data)) invalid();
    return { text:text.slice(0,start).trimEnd(), spec:normalizeInteractionSpec(data) };
  } catch { invalid(); }
}

export function projectInteraction(item) {
  if (item.type !== "agentMessage" || item.presentationRole !== "final_answer" || !item.interactionFinal
      || item.withdrawnMessage || item.turnStatus !== "completed" || item.coordinationEvent || item.replyAssociation
      || ["inProgress","streaming","running","failed","cancelled"].includes(item.status)) return;
  const text = item.presentationText || item.text;
  const result = parseInteractionBlock(text);
  if (!result) return;
  if (text !== item.text && parseInteractionBlock(item.text)?.text !== result.text) invalid();
  const {presentation, ...semantic} = result.spec;
  const definitionKey = createHash("sha256").update(JSON.stringify([item.interactionFinal,item.id,item.bindingId,item.turnId,semantic])).digest("hex");
  return {text:result.text, presentationText:result.text, interaction:{definitionKey, spec:result.spec}};
}

export function normalizeInteractionValues(spec, input, submit = false) {
  const bad = () => interactionError("INVALID_VALUES");
  if (!onlyKeys(input, ["items","extras","note"]) || !onlyKeys(input.items,spec.items.map(i => i.id))
    || (input.extras !== undefined && !onlyKeys(input.extras,spec.extras.map(e => e.id)))
    || (input.note !== undefined && (typeof input.note !== "string" || input.note.length > 300))) bad();
  const items = {}, extras = {};
  for (const {id,target} of spec.items) {
    const n = input.items[id];
    if (n === undefined) continue;
    if (!Number.isInteger(n) || n < 0 || n > target) bad();
    items[id] = n;
  }
  if (submit && !Object.keys(items).length) bad();
  for (const field of spec.extras) {
    const n = input.extras?.[field.id];
    if (n === undefined) continue;
    if (field.type === "rating" ? !Number.isInteger(n) || n < 0 || n >= field.labels.length
      : !decimal(n) || n < field.min || n > field.max || (milli(n)-milli(field.min)) % milli(field.step)) bad();
    extras[field.id] = n;
  }
  return {items, extras, ...(input.note?.trim() && {note:input.note.trim()})};
}

const quote = s => s.replace(/[\\`*_{}[\]()<>#|!@~]/g,"\\$&");
export function formatInteractionSummary(spec, {items,extras,note}) {
  let done = 0, total = 0, incomplete = false;
  const rows = spec.items.map(({id,name,target}) => {
    const value = items[id];
    done += value ?? 0;
    total += target;
    incomplete ||= value === undefined;
    return quote(name) + "　" + (value === undefined ? "未记录" : value+"/"+target+" "+quote(spec.unit));
  });
  for (const f of spec.extras) if (extras[f.id] !== undefined)
    rows.push(quote(f.name)+"　"+(f.labels ? quote(f.labels[extras[f.id]]) : extras[f.id]+" "+quote(f.unit)));
  if (note) rows.push("备注　"+quote(note).replace(/\s+/g," "));
  return ["记录 · "+quote(spec.title), (incomplete ? "已记录 " : "已完成 ")+done+"/"+total+" "+quote(spec.unit), ...rows].join("\n");
}
