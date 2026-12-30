import { uiText } from '../bridge/locale'
import { z } from 'zod'
import { isActivity, isStreamingStatus, type Actions, type Message, type Page, type Interaction } from '../bridge/api'

export const id = z.string().min(1).max(512).refine(s => !/[\x00-\x1f/\\]/.test(s) && s !== '.' && s !== '..')
const optional = z.string().nullish().transform(s => s ?? undefined)
const revision = z.string().regex(/^(0|[1-9]\d{0,39})$/)
const record = z.record(z.string(), z.unknown())
const list = z.array(record)
const image = z.object({ fileName: optional, managedPath: z.string().min(1).max(1024).nullish(),
  artifactId: optional, referenceId: optional, version: z.int().positive().nullish(), contentHash: optional })
const imageRefs = new WeakMap<Message, z.infer<typeof image>[]>()
// A renderer may select an advertised attachment by index, never supply a host path.
export function imageQuery(row: Message, index: number, preview: boolean) {
  const ref = imageRefs.get(row)?.[index]
  if (!ref?.managedPath || row.withdrawn) throw new Error('IMAGE_NOT_AVAILABLE')
  const query = new URLSearchParams({ path: ref.managedPath })
  if (preview) query.set('variant', 'preview')
  const { artifactId, referenceId, version, contentHash } = ref
  if (artifactId || referenceId || version || contentHash) {
    if (!artifactId || !referenceId || !version || !contentHash) throw new Error('IMAGE_NOT_AVAILABLE')
    for (const [k, v] of Object.entries({ artifactId, referenceId, version: String(version), contentHash })) query.set(k, v)
  }
  return query
}
const question = z.object({
  id: z.string().min(1).max(200), header: optional, question: z.string().min(1).max(2000),
  isOther: z.boolean().optional(), isSecret: z.boolean().optional(), required: z.boolean().optional(),
  selectionMode: z.enum(['single', 'multiple']).optional(),
  options: z.array(z.object({ label: z.string().min(1).max(200), description: optional })).min(1).max(12).nullish()
})
const interaction = z.object({ schemaVersion: z.literal(1), questions: z.array(question).min(1).max(10),
  canCancel: z.boolean().optional(), selectedOptions: z.record(z.string(), z.array(z.string())).optional() })
  .transform(({ questions, canCancel, selectedOptions }): Interaction => ({
    questions, canCancel, selectedOptions: Object.fromEntries(questions.filter(q => !q.isSecret).map(q =>
      [q.id, q.options?.filter(o => selectedOptions?.[q.id]?.includes(o.label)).map(o => o.label) ?? []]))
  }))
import { cardSchema } from '../bridge/interaction'

const item = z.object({
  interaction:cardSchema.optional(),
  id, type: z.string(), text: optional, presentationText: optional, turnId: optional,
  status: optional, createdAt: optional, presentationRole: optional, userMessageStatus: optional, turnStatus: optional,
  durationMs: z.int().nonnegative().optional().catch(undefined),
  executionTurn: z.object({ turnId: id, status: z.string(), startedAt: optional, endedAt: optional })
    .nullish().catch(null).transform(turn => turn ?? undefined),
  options: z.array(z.object({ id, label: z.string(), selected: z.boolean().optional() })).nullish(),
  executionPlan: z.object({ steps: z.array(z.object({ text: z.string(), status: z.string(),
    reason: optional, condition: optional })).max(200), explanation: optional, stopReason: optional, revision: z.int().optional() }).nullish(),
  toolExecution: z.object({ schemaVersion: z.literal(1), name: z.string(), status: z.string(), input: optional, result: optional,
    durationMs: z.int().nonnegative().optional().catch(undefined), exitCode: z.int().optional().catch(undefined) }).nullish().catch(null),
  withdrawalAvailable: z.boolean().optional(), deletionAvailable: z.boolean().optional(),
  userInput: interaction.nullish().catch(null), withdrawn: z.boolean().optional(),
  collaborationConfirmationStatus: optional, queuedMessageOperationId: optional, queuePosition: z.int().nullish().transform(v => v ?? undefined),
  audio: z.array(z.object({ sampleCount: z.int().min(6000).max(720000) })).max(8).nullish().catch(null),
  images: z.array(image).max(8).nullish().catch(null)
}).transform(({ text, presentationText, options, executionPlan, images, userInput, toolExecution, audio, ...rest }): Message => {
  if (rest.withdrawn) return { id: rest.id, type: rest.type, text: '', withdrawn: true }
  const row: Message = { ...rest, text: presentationText || text || '', options: options ?? undefined,
    attachments: images?.map(i => i.fileName || uiText('图片', "Images")), audio: audio ?? undefined }
  if (executionPlan) {
    const { steps, ...plan } = executionPlan
    row.steps = steps
    row.plan = plan
  }
  if (toolExecution) {
    const { schemaVersion, ...tool } = toolExecution
    row.tool = tool
  }
  if (userInput && rest.type === 'userInput') row.question = userInput
  if (images?.length) imageRefs.set(row, images)
  return row
})
export function page(value: unknown): Page {
  const data = z.object({ items: z.array(item), nextBefore: id.nullish() }).parse(value)
  return { items: data.items, before: data.nextBefore ?? null }
}
const capability = z.object({ available: z.boolean(), reason: optional })
export function actions(raw: unknown): Actions {
  const c = z.object({ permissionControl:z.object({mode:z.enum(['custom','preset'])}).optional().catch(undefined), workspaceHistory:z.boolean().optional(),withdrawUnreceivedMessage:z.boolean().optional(),deleteUnreceivedMessage:z.boolean().optional(),
    inlineTurnChanges:z.boolean().optional(),routingVersion:z.int().nonnegative().nullish(),send: capability, stop: capability, sendImages: z.boolean().optional(),
    collaborationConfirmation: capability.nullish(), sendMentions: z.boolean().optional(), scheduleMessage: z.boolean().optional(), cancelQueuedMessage: z.boolean().optional(),
    sendAudio: z.boolean().optional(), reliableMessages: z.object({ version: z.number() }).nullish(),
    imageUploads: z.object({ version: z.number(), chunkBytes: z.number() }).nullish(),
    providerId: optional, composer: z.boolean().optional(), currentModel: optional,
    currentReasoningLevel: optional, currentServiceTier: optional }).parse(raw)
  return { ...(c.withdrawUnreceivedMessage && {withdraw:true}), ...(c.deleteUnreceivedMessage && {deleteUnreceived:true}),
    ...(c.permissionControl && {permissions:true}),
    ...(c.workspaceHistory && {workspaceHistory:true}),
    ...(c.inlineTurnChanges && c.routingVersion != null && {changeRoute:c.routingVersion}),
    send: c.send.available, stop: c.stop.available, reason: c.send.reason,
    collaboration: c.collaborationConfirmation?.available === true, mentions: !!c.sendMentions, schedule: !!c.scheduleMessage, cancelQueued: !!c.cancelQueuedMessage,
    audio: !!c.composer && !!c.sendAudio && c.reliableMessages?.version === 1 && c.imageUploads?.version === 1 &&
      c.imageUploads.chunkBytes >= 512 * 1024,
    images: c.sendImages === true, provider: c.providerId, model: c.currentModel,
    composer: c.composer === true, reasoningLevel: c.currentReasoningLevel, serviceTier: c.currentServiceTier }
}
type Failure = { code: string; message: string; retryable: boolean }
export type State = {
  sessionId: string; revision?: string; active: string | null; before: string | null
  rows: Map<string, Message>; turns: Map<string, string>; failure?: Failure
  baseline?: { id: string; revision: string }
}
export function initial(sessionId: string): State {
  return { sessionId, active: null, before: null, rows: new Map(), turns: new Map() }
}
function requireSync(condition: unknown): asserts condition {
  if (!condition) throw new Error('SYNC_GAP')
}
function turn(next: State, op: Record<string, unknown>, status: string) {
  const tid = id.parse(op.turnId)
  if (['running', 'queued', 'waiting'].includes(status)) {
    if (status !== 'waiting' || !next.active || next.active === tid) next.active = tid
    next.failure = undefined
  } else {
    requireSync(['succeeded', 'failed', 'stopped'].includes(status))
    if (next.active === tid) next.active = null
    if (status === 'failed') {
      const failure = z.object({ code: z.string(), message: z.string(), retryable: z.boolean() }).parse(op.error)
      if (!next.active) next.failure = failure
    }
  }
  next.turns.set(tid, status)
}
const roles: Record<string, string> = { user: 'userMessage', assistant: 'agentMessage', system: 'systemEvent', tool: 'toolCall' }
// A finish event can arrive without a final message, e.g. after Stop. Surface
// its outcome on process rows so the renderer can archive that turn as well.
function finishActivity(next: State, turnId?: string) {
  for (const row of next.rows.values()) {
    if (!row.turnId || (turnId && row.turnId !== turnId) || !isActivity(row)) continue
    const status = next.turns.get(row.turnId)
    if (!status || !['succeeded','stopped','failed'].includes(status) || status === row.turnStatus) continue
    next.rows.set(row.id, { ...row, turnStatus: status })
  }
}
function apply(next: State, op: Record<string, unknown>, rev: string) {
  switch (op.op) {
    case 'turn.start': return turn(next, op, 'running')
    case 'turn.wait': return turn(next, op, 'waiting')
    case 'turn.finish': return turn(next, op, z.string().parse(op.outcome))
    case 'timeline.delete':
    case 'queue.update': {
      if (op.op === 'queue.update' && !op.hiddenItemId) return
      const key = id.parse(op.op === 'queue.update' ? op.hiddenItemId : op.itemId)
      next.rows.delete(key)
      if (key === next.before) next.before = next.rows.keys().next().value ?? null
      return
    }
    case 'timeline.upsert': {
      const row = item.parse(op.item)
      requireSync(row.id === op.itemId)
      next.rows.set(row.id, row)
      return
    }
    case 'message.upsert': {
      const data = op.item == null ? {} : record.parse(op.item)
      const role = z.enum(['user', 'assistant', 'system', 'tool']).parse(op.role)
      const phase = z.enum(['partial', 'final']).parse(op.phase)
      const row = item.parse({ ...data, type: data.type ?? roles[role], id: op.messageId,
        turnId: id.parse(op.turnId), text: z.string().parse(op.text), presentationText: undefined,
        createdAt: op.createdAt ?? data.createdAt, images: op.images ?? data.images,
        presentationRole: role === 'assistant' && phase === 'final' ? 'final_answer' : data.presentationRole })
      next.rows.set(row.id, row)
      next.baseline = phase === 'partial' ? { id: row.id, revision: rev } : undefined
      return
    }
    case 'message.append': {
      const row = next.rows.get(id.parse(op.messageId))
      requireSync(row && next.baseline?.id === row.id && op.baseContentRevision === next.baseline.revision
        && op.contentRevision === rev && row.turnId === op.turnId && typeof op.text === 'string')
      const updated = { ...row, text: row.text + op.text }
      const images = imageRefs.get(row)
      if (images) imageRefs.set(updated, images)
      next.rows.set(row.id, updated)
      next.baseline = { id: row.id, revision: rev }
      return
    }
    default: throw new Error('SYNC_UNSUPPORTED')
  }
}

// Live tool messages are transient and must not mutate the durable revision or
// the content baseline used for the next message.append operation.
export function overlay(state: State, raw: unknown): State {
  const op = record.parse(raw)
  if (!['timeline.upsert', 'turn.start', 'turn.wait', 'turn.finish'].includes(String(op.op))) return state
  const value = op.op === 'timeline.upsert' ? item.parse(op.item) : undefined
  if (value?.type === 'userMessage') return state
  const tid = value?.turnId ?? op.turnId
  if (typeof tid === 'string' && ['succeeded','stopped','failed'].includes(state.turns.get(tid) ?? '')) return state
  const existing = value && state.rows.get(value.id)
  if (existing && (existing.turnId !== tid || ['completed','failed','cancelled','submitted'].includes(existing.status ?? '') ||
      (existing.presentationRole === 'final_answer' && !isStreamingStatus(existing.status)))) return state
  const next = { ...state, rows: new Map(state.rows), turns: new Map(state.turns) }
  apply(next, op, '')
  return next
}

// Publish only after all operations and the final cursor validate. Decimal revisions
// are strings on the wire, including values beyond Number.MAX_SAFE_INTEGER.
export function project(state: State, raw: unknown): State {
  const frame = record.parse(raw)
  requireSync(frame.sessionId === state.sessionId)
  const rev = revision.parse(frame.revision)
  if (frame.type === 'page' || frame.type === 'snapshot') {
    requireSync(!state.revision || BigInt(rev) >= BigInt(state.revision))
    const data = record.parse(frame[frame.type])
    const next = initial(state.sessionId)
    const window = page(data)
    next.revision = rev
    next.before = window.before
    for (const row of window.items) next.rows.set(row.id, row)
    const execution = record.parse(data.execution ?? {})
    for (const row of list.parse(execution.turns ?? [])) turn(next, row, String(row.status))
    if (next.turns.size) finishActivity(next)
    next.active = id.nullish().parse(execution.activeTurnId ?? data.activeTurnId) ?? null
    return next
  }
  requireSync(frame.type === 'delta' && state.revision)
  if (BigInt(rev) <= BigInt(state.revision)) return state
  requireSync(frame.baseRevision === state.revision)
  const next = { ...state, rows: new Map(state.rows), turns: new Map(state.turns) }
  let last = BigInt(state.revision)
  for (const change of list.parse(frame.changes)) {
    const current = revision.parse(change.revision)
    requireSync(BigInt(current) === ++last)
    const operations = list.parse(change.ops)
    requireSync(operations.length)
    for (const op of operations) apply(next, op, current)
    for (const op of operations) {
      if (op.op === 'turn.finish') finishActivity(next, id.parse(op.turnId))
      if (op.op === 'turn.finish' && op.outcome === 'succeeded') {
        for (const key of z.array(id).parse(op.finalMessageIds ?? []))
          requireSync(next.rows.has(key) && next.rows.get(key)?.turnId === op.turnId)
      }
    }
  }
  requireSync(String(last) === rev)
  next.revision = rev
  return next
}
