import { uiText } from '../bridge/locale'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { z } from 'zod'
import { actions, imageQuery, initial, overlay, page, project } from '../client/session'
import { composerRoute, modelRequest, settingsFor } from './composer'
import type { Actions, Command, Feed, MediaKind, ModelChange, Update } from '../bridge/api'
import { recordState, type RecordReply, type RecordRequest } from '../bridge/interaction'
import { validAnswers } from '../bridge/answers'
import { stageVoice } from './voice'
import type { Connection } from './connection'
import { type Channel, sessionPath } from './host'

const envelope = z.object({ type: z.string(), sessionId: z.string().optional(),
  subscriptionId: z.string().optional() }).passthrough()
type Envelope = z.infer<typeof envelope>
const denied: Actions = { send: false, stop: false, images: false }
const part = z.object({ batchId: z.string(), partIndex: z.int().nonnegative(),
  partCount: z.int().positive().max(1024), data: z.base64() })
export class Parts {
  private chunks: Buffer[] = []
  private bytes = 0
  private batch?: string
  private size?: number
  push(frame: unknown) {
    const p = part.parse(frame)
    this.batch ??= p.batchId
    this.size ??= p.partCount
    const data = Buffer.from(p.data, 'base64')
    this.bytes += data.length
    if (!data.length || this.bytes > 16 * 1024 * 1024 || this.size !== p.partCount ||
      this.batch !== p.batchId || this.chunks.length !== p.partIndex) throw new Error('SYNC_GAP')
    this.chunks.push(data)
    if (this.chunks.length < p.partCount) return
    const value = envelope.parse(JSON.parse(Buffer.concat(this.chunks).toString('utf8')))
    if (!['delta','snapshot','page'].includes(value.type)) throw new Error('SYNC_GAP')
    return value
  }
}

export class Stream implements Channel {
  private state
  private visible
  private actions = denied
  private live = false
  private stopped = false
  private socket?: Awaited<ReturnType<Connection['socket']>>
  private timer?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private delay = 800
  private subscriptionId?: string
  private records = new Map<string, (value: RecordReply) => void>()
  private disconnectRecords() {
    this.subscriptionId = undefined
    for (const finish of this.records.values()) finish({code:'OFFLINE'})
  }
  async recordInteraction(id: string, {messageId,definitionKey,event}: RecordRequest): Promise<RecordReply> {
    const socket = this.socket
    if (id !== this.id || this.stopped || !this.live || !socket || socket.readyState !== WebSocket.OPEN ||
      !this.subscriptionId) return {code:'OFFLINE',rejected:true}
    if (event.kind === 'receipt') {
      const receipt = z.object({sessionId:z.string(),status:z.string(),messageId:z.string().optional(),errorCode:z.string().nullish()})
        .parse(await this.connection.call('commands/'+encodeURIComponent(event.commandId)+'?protocol=session-sync-v1'))
      if (receipt.sessionId !== id) throw new Error('TARGET_CHANGED')
      return receipt.status === 'accepted' ? {messageId:receipt.messageId} :
        {rejected:receipt.status === 'rejected',message:receipt.errorCode ?? undefined}
    }
    if (event.kind !== 'read' && event.kind !== 'save' && event.kind !== 'submit') throw new Error('INVALID_INPUT')
    const address = {messageId,definitionKey}
    const edit = event.kind === 'read' ? null : {...address,expectedRevision:event.expectedRevision,values:event.values}
    const requestId = event.kind === 'submit' ? event.commandId : randomUUID()
    if (this.records.has(requestId)) throw new Error('DUPLICATE_COMMAND')
    const frame = event.kind === 'submit' ? {
      type:'command',sessionId:id,commandId:requestId,operation:'send',
      params:{clientMessageId:requestId,createdAt:new Date().toISOString(),interaction:edit}
    } : {type:'interaction.'+event.kind,sessionId:id,subscriptionId:this.subscriptionId,requestId,
      ...(event.kind === 'read' ? {cards:[address]} : {card:edit})}
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.records.get(requestId)?.({code:'OFFLINE'})
        socket.terminate()
      }, 15000)
      this.records.set(requestId, reply => {
        clearTimeout(timer)
        this.records.delete(requestId)
        if (reply.definitionKey && (reply.definitionKey !== definitionKey || reply.messageId !== messageId))
          resolve({code:'SOURCE_CHANGED'})
        else {
          resolve(reply)
          if (event.kind === 'save' && reply.definitionKey) {
            const interactionState = recordState.parse(reply)
            this.emit({...this.meta(),items:[],removed:[],interactionState})
          }
        }
      })
      socket.send(JSON.stringify(frame), err => { if (err) socket.terminate() })
    })
  }
  private recordFrame(f: Envelope) {
    if (f.type === 'interaction.updated') {
      const interactionState = recordState.parse(f.state)
      this.emit({...this.meta(),items:[],removed:[],interactionState})
      return true
    }
    const key = f.type === 'receipt' ? f.commandId : f.requestId
    const finish = typeof key === 'string' && this.records.get(key)
    if (!finish) return false
    if (f.type === 'interaction.state') {
      const state = z.array(z.union([recordState,z.object({error:z.string()})])).length(1).parse(f.states)[0]
      const reply = 'error' in state ? {code:state.error} : {...state,canEdit:f.canEdit === true}
      finish(reply)
    } else if (f.type === 'receipt' && f.status === 'accepted' && typeof f.messageId === 'string') {
      finish({messageId:f.messageId})
    } else {
      const failure = z.object({code:z.string(),message:z.string()}).parse(f.error)
      finish({...failure,rejected:!['COMMAND_OUTCOME_UNCERTAIN','STORE_UNAVAILABLE','RECEIPT_PENDING'].includes(failure.code)})
    }
    return true
  }
  private pending?: { id: string; done: (err?: string) => void }
  private base: string
  private readers = 0
  private configuring = false
  private settingsVersion = 0
  private modelRoute?: ReturnType<typeof composerRoute>
  constructor(private connection: Pick<Connection, 'call' | 'socket'> & Partial<Pick<Connection, 'media' | 'uploadChunk'>>, private id: string, private emit: (value: Update) => void) {
    this.state = initial(id)
    this.visible = this.state
    this.base = sessionPath(id)
  }
  async start() {
    const [latest, caps] = await Promise.all([
      this.connection.call(this.base + 'messages?limit=40'), this.connection.call(this.base + 'capabilities')
    ])
    const window = page(latest)
    this.state.before = window.before
    for (const row of window.items) this.state.rows.set(row.id, row)
    this.modelRoute = composerRoute(this.id, caps)
    this.actions = actions(caps)
    void this.open()
    return this.snapshot()
  }
  private meta() {
    return { sessionId: this.id, actions: this.configuring ? { ...this.actions, configuring: true } : this.actions, active: this.visible.active, live: this.live,
      error: this.visible.failure?.message }
  }
  snapshot(): Feed {
    return { ...this.meta(), items: [...this.visible.rows.values()], before: this.state.before }
  }
  private notify(error?: string) {
    this.emit({ ...this.meta(), ...(error && { error }), items: [], removed: [] })
  }
  private async capabilities() {
    const n = ++this.readers
    try {
      const caps = await this.connection.call(this.base + 'capabilities')
      const available = actions(caps)
      if (this.stopped || n !== this.readers) return
      this.modelRoute = composerRoute(this.id, caps)
      this.actions = available
      this.notify()
    } catch (error) {
      if (this.stopped || n !== this.readers) return
      this.actions = denied
      if (error instanceof Error && error.message === 'AUTH_REQUIRED') this.revoke()
      else this.notify(uiText('暂时无法确认操作权限', "Unable to confirm permissions"))
    }
  }
  private revoke() {
    this.close()
    this.state = initial(this.id)
    this.visible = this.state
    this.live = false
    this.actions = denied
    this.emit({ ...this.meta(), reset: true, items: [], removed: [], before: null, error: uiText('连接授权失效或会话不可用', "Access expired or session unavailable") })
  }
  private unsupported() {
    if (this.stopped) return
    this.live = false
    this.actions = denied
    this.notify(uiText('消息同步版本不一致，请检查本机和目标主机的更新。', "Message sync protocol mismatch. Check both devices for updates."))
    this.close()
  }
  private retry() {
    this.disconnectRecords()
    if (this.stopped) return
    this.live = false
    this.pending?.done('COMMAND_OUTCOME_UNCERTAIN')
    this.notify(uiText('连接中断，正在重新连接…', "Disconnected. Reconnecting…"))
    this.timer = setTimeout(() => void this.open(), this.delay)
    this.delay = Math.min(20000, this.delay * 2)
  }
  private async open() {
    if (this.stopped) return
    let ws: Awaited<ReturnType<Connection['socket']>>
    try { ws = await this.connection.socket() }
    catch (e) { return e instanceof Error && e.message === 'AUTH_REQUIRED' ? this.revoke() : this.retry() }
    ws.on('error', () => ws.terminate())
    if (this.stopped) return ws.terminate()
    this.socket = ws
    const subscriptionId = randomUUID()
    let heartbeat = 10000
    let parts: Parts | undefined
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    const resetWatch = () => {
      clearTimeout(this.watchdog)
      this.watchdog = setTimeout(() => ws.terminate(), Math.max(15000, heartbeat * 3))
    }
    const subscribe = (full: boolean) => send({ type: 'subscribe', scope: 'session', subscriptionId,
      sessionId: this.id, messageQueue: true, live: true, afterRevision: full ? undefined : this.state.revision })
    ws.on('open', () => { resetWatch(); send({ type: 'hello', version: 1, interactionVersion: 1 }) })
    ws.on('close', (_: number, reason: Buffer) => {
      clearTimeout(this.watchdog)
      if (reason.toString() === 'PROTOCOL_UNSUPPORTED') return this.unsupported()
      this.retry()
    })
    ws.on('unexpected-response', (_: object, response: import('node:http').IncomingMessage) => {
      response.resume()
      if (response.statusCode === 426) return this.unsupported()
      if ([401, 403].includes(response.statusCode ?? 0)) this.revoke()
      ws.terminate()
    })
    ws.on('message', (bytes: WebSocket.RawData) => {
      if (this.stopped) return
      try {
        let f: Envelope = envelope.parse(JSON.parse(bytes.toString()))
        resetWatch()
        if ((!f.sessionId || f.sessionId === this.id) && (!f.subscriptionId || f.subscriptionId === subscriptionId) &&
            this.recordFrame(f)) return
        if (f.type === 'ready') {
          if (f.version !== 1 || f.interactionVersion !== 1) return this.unsupported()
          this.subscriptionId = subscriptionId
          heartbeat = z.int().positive().parse(f.heartbeatMs)
          return subscribe(false)
        }
        if (f.type === 'receipt') {
          if (f.sessionId === this.id && this.pending && this.pending.id === f.commandId) {
            const code = z.object({ code: z.string() }).safeParse(f.error)
            this.pending.done(f.status === 'accepted' ? undefined : code.data?.code ?? 'COMMAND_OUTCOME_UNCERTAIN')
          }
          return
        }
        if (f.type === 'heartbeat') {
          const heads = z.array(z.object({ subscriptionId: z.string(), revision: z.string() })).parse(f.subscriptions)
          if (heads.some(h => h.subscriptionId === subscriptionId && this.state.revision &&
              BigInt(h.revision) > BigInt(this.state.revision))) send({ type: 'catchUp', subscriptionId })
          return
        }
        if (f.type === 'error') {
          const error = z.object({ code: z.string() }).parse(f.error)
          if (error.code === 'PROTOCOL_UNSUPPORTED' || error.code === 'UPDATE_REQUIRED') return this.unsupported()
          if (/AUTH|REVOKED|FORBIDDEN|NOT_FOUND|DELETED|INVALID_CREDENTIAL/.test(error.code)) return this.revoke()
          return ws.terminate()
        }
        if (f.subscriptionId !== subscriptionId) return
        if (f.type === 'batchPart') {
          parts ??= new Parts()
          const logical = parts.push(f)
          if (!logical) return
          parts = undefined
          f = logical
        }
        if (f.subscriptionId !== subscriptionId || (f.sessionId && f.sessionId !== this.id)) return
        if (f.type === 'resyncRequired') {
          this.live = false
          this.state.revision = undefined
          return subscribe(true)
        }
        if (f.type === 'caughtUp') {
          this.live = true
          this.delay = 800
          this.notify()
          void this.capabilities()
          return
        }
        const old = this.visible
        if (f.type === 'live') {
          if (!this.live) return
          let live
          try { live = overlay(old, f.operation) } catch { return }
          if (live === old) return
          this.visible = live
          const items = [...live.rows.values()].filter(row => old.rows.get(row.id) !== row)
          this.emit({ ...this.meta(), items, removed: [] })
          if (live.active !== old.active) void this.capabilities()
          return
        }
        const durable = project(this.state, { ...f, sessionId: this.id })
        if (durable === this.state) return
        const reset = f.type !== 'delta'
        const next = { ...durable, rows: new Map(durable.rows) }
        if (!reset) {
          for (const [key, row] of old.rows) {
            if (this.state.rows.get(key) === row || durable.rows.get(key) !== this.state.rows.get(key)) continue
            if (row.turnId && ['succeeded','failed','stopped'].includes(durable.turns.get(row.turnId) ?? '')) continue
            next.rows.set(key, row)
          }
        }
        this.state = durable
        this.visible = next
        for (const key of this.decisions) {
          const current = next.rows.get(key)
          if (reset || !current || (!current.queuedMessageOperationId && (current.collaborationConfirmationStatus ?? current.status) !== 'pending'))
            this.decisions.delete(key)
        }
        const items = [...next.rows.values()].filter(m => reset || old.rows.get(m.id) !== m)
        const removed = [...old.rows.keys()].filter(key => !next.rows.has(key))
        this.emit({ ...this.meta(), reset, items, removed, before: next.before })
        if (old.active !== next.active) void this.capabilities()
      } catch {
        this.state.revision = undefined
        ws.terminate()
      }
    })
  }
  async composer(id: string, change: ModelChange | null) {
    if (id !== this.id || this.stopped || !this.live) throw new Error('OFFLINE')
    if (!this.actions.composer) throw new Error('CAPABILITY_UNSUPPORTED')
    if (this.configuring) throw new Error('CONFIGURATION_BUSY')
    const socket = this.socket
    const turn = this.visible.active
    if (change) {
      this.configuring = true
      ++this.settingsVersion
      this.notify()
    }
    const version = this.settingsVersion
    const route = this.modelRoute!
    const request = async (body?: Record<string, string | number>) => {
      const raw = await this.connection.call(sessionPath(route.owner) + 'composer', body)
      if (this.stopped || !this.live || this.socket !== socket || !this.actions.composer ||
          version !== this.settingsVersion || this.modelRoute?.runtime !== route.runtime ||
          this.modelRoute.owner !== route.owner || this.modelRoute.version !== route.version ||
          this.modelRoute.provider !== route.provider) throw new Error('TARGET_CHANGED')
      return raw
    }
    try {
      // Re-read the active model, allowed choices and capabilities before a
      // write. Never retry a write whose reply was lost.
      const initial = await request()
      const settings = settingsFor(route.runtime, change ? await request(modelRequest(route, initial, change)) : initial)
      if (change) {
        // Do not let an earlier capabilities read put the old selection
        // back. Refresh the remaining permissions if a turn just changed.
        ++this.readers
        if (this.visible.active !== turn) void this.capabilities()
      }
      const { model, reasoningLevel, serviceTier } = settings.current
      if (this.actions.model !== model || this.actions.reasoningLevel !== reasoningLevel ||
          this.actions.serviceTier !== serviceTier) {
        this.actions = { ...this.actions, ...settings.current }
        if (!change) this.notify()
      }
      if (change && settings.current[change.field] !== change.value) throw new Error('CONFIGURATION_CHANGED')
      return settings
    } catch (error) {
      if (error instanceof Error && error.message === 'AUTH_REQUIRED') this.revoke()
      else if (change && !this.stopped && this.live) void this.capabilities()
      throw error
    } finally {
      if (change) {
        this.configuring = false
        if (!this.stopped) this.notify()
      }
    }
  }
  async media(id: string, itemId: string, kind: MediaKind, index: number) {
    if (id !== this.id || this.stopped || !this.connection.media) throw new Error('TARGET_CHANGED')
    const current = this.visible.rows.get(itemId)
    const row = current ?? page(await this.connection.call(this.base + 'messages?' +
      new URLSearchParams({ around: itemId }))).items.find(m => m.id === itemId)
    if (this.stopped || !row || row.withdrawn || (kind === 'audio' && !row.audio?.[index])) throw new Error('TARGET_CHANGED')
    const path = kind === 'audio' ? 'audio?' + new URLSearchParams({ itemId, index: String(index) })
      : 'images?' + imageQuery(row, index, kind === 'preview')
    const result = await this.connection.media(this.base + path, kind === 'audio')
    if (this.stopped || (current && this.visible.rows.get(itemId) !== current)) throw new Error('TARGET_CHANGED')
    return result
  }
  private decisions = new Set<string>()
  private async respond(command: Exclude<Command, { op: 'send' | 'stop' }>) {
    const { itemId } = command
    const row = this.visible.rows.get(itemId)
    if (!row || this.decisions.has(itemId)) throw new Error('TARGET_CHANGED')
    let endpoint: string
    let body: object
    if (command.op === 'cancelQueued') {
      if (!this.actions.cancelQueued || !row.queuedMessageOperationId ||
        !['queued', 'paused'].includes(row.userMessageStatus ?? '')) throw new Error('TARGET_CHANGED')
      endpoint = 'cancel-queued-message'
      body = { operationId: row.queuedMessageOperationId }
    } else if (command.op === 'collaboration') {
      if (!this.actions.collaboration || !(row.type === 'collaborationConfirmation' || row.presentationRole === 'collaboration_confirmation') ||
        (row.collaborationConfirmationStatus ?? row.status) !== 'pending') throw new Error('TARGET_CHANGED')
      endpoint = 'collaboration-confirmation'
      body = { itemId, decision: command.decision }
    } else if (command.op === 'answer') {
      if (row.status !== 'pending' || !row.question || (command.action === 'cancel'
        ? !row.question.canCancel : !validAnswers(row.question, command.answers))) throw new Error('TARGET_CHANGED')
      endpoint = 'user-input'
      body = { itemId, action: command.action, answers: command.action === 'submit' ? command.answers : {} }
    } else {
      if (row.status !== 'pending' || row.options?.some(o => o.selected) ||
        !row.options?.some(o => o.id === command.optionId)) throw new Error('TARGET_CHANGED')
      endpoint = 'approval'
      body = { itemId, optionId: command.optionId }
    }
    // Serialize clicks from both windows. Wait for a new authoritative row
    // before offering a second action after an ambiguous acknowledgement.
    this.decisions.add(itemId)
    try {
      const result = z.object({ status: z.string(), itemId: z.string().optional() }).safeParse(await this.connection.call(this.base + endpoint, body))
      const expected = command.op === 'cancelQueued' || (command.op === 'answer' && command.action === 'cancel') ? 'cancelled'
        : command.op === 'collaboration' ? (command.decision === 'confirm' ? 'confirmed' : 'rejected') : 'submitted'
      if (!result.success || result.data.status !== expected || (command.op !== 'cancelQueued' && result.data.itemId !== itemId))
        throw new Error('COMMAND_OUTCOME_UNCERTAIN')
    } catch (e) {
      if (e instanceof Error && /^(CAPABILITY_UNSUPPORTED|INVALID_USER_INPUT_ANSWER|ACCESS_DENIED|REQUEST_DENIED)$/.test(e.message)) {
        this.decisions.delete(itemId)
        throw e
      }
      if (e instanceof Error && e.message === 'AUTH_REQUIRED') throw e
      throw new Error('COMMAND_OUTCOME_UNCERTAIN')
    }
  }
  async command(id: string, command: Command) {
    if (id !== this.id || this.stopped || !this.live) throw new Error('OFFLINE')
    if (command.op === 'stop') {
      const socket = this.socket
      if (!this.actions.stop || !socket || socket.readyState !== WebSocket.OPEN || this.pending ||
        this.visible.active !== command.turnId) throw new Error('TARGET_CHANGED')
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => this.pending?.done('COMMAND_OUTCOME_UNCERTAIN'), 16000)
        this.pending = { id: command.requestId, done: error => {
          clearTimeout(timeout)
          this.pending = undefined
          if (error) reject(new Error(error))
          else resolve()
        }}
        socket.send(JSON.stringify({ type: 'command', commandId: command.requestId, sessionId: id,
          operation: 'interrupt', params: { turnId: command.turnId } }))
      })
    } else if (command.op !== 'send') {
      await this.respond(command)
    } else {
      if (this.configuring) throw new Error('CONFIGURATION_BUSY')
      if (!this.actions.send || (command.images.length && !this.actions.images)) throw new Error('CAPABILITY_UNSUPPORTED')
      const { requestId, text, images, mentions, schedule, voice } = command
      if ((mentions?.length && !this.actions.mentions) || (schedule && (!this.actions.schedule ||
        Date.parse(schedule.runAt) <= Date.now() || images.length || mentions?.length || voice))) throw new Error('CAPABILITY_UNSUPPORTED')
      const payload = { requestId, text, images, ...(mentions?.length && { mentions }) }
      let audioUpload
      if (voice) {
        if (!this.actions.audio || !this.connection.uploadChunk) throw new Error('CAPABILITY_UNSUPPORTED')
        const settings = await this.composer(id, null)
        if (!settings.audioInput || settings.current.model !== voice.model) throw new Error('CONFIGURATION_CHANGED')
        const socket = this.socket
        const check = () => {
          if (this.stopped || !this.live || this.socket !== socket || !this.actions.send || !this.actions.audio ||
            this.actions.model !== voice.model || this.configuring) throw new Error('TARGET_CHANGED')
        }
        try {
          audioUpload = await stageVoice({ call: this.connection.call.bind(this.connection),
            uploadChunk: this.connection.uploadChunk.bind(this.connection) }, this.base, voice, requestId, check)
        } catch (e) {
          if (e instanceof Error && e.message === 'AUTH_REQUIRED') throw e
          throw new Error('VOICE_UPLOAD_FAILED')
        }
      }
      const raw = await (audioUpload
        ? this.connection.call(this.base + 'message-deliveries', { ...payload, schemaVersion: 1, createdAt: new Date().toISOString(), audioUpload })
        : this.connection.call(this.base + 'messages', { ...payload, ...(schedule && { schedule }) }))
      const status = z.object({ status: z.string() }).safeParse(raw).data?.status ?? ''
      if (!['accepted', 'completed'].includes(status)) throw new Error('COMMAND_OUTCOME_UNCERTAIN')
    }
    void this.capabilities()
  }
  close() {
    this.disconnectRecords()
    this.stopped = true
    clearTimeout(this.timer)
    clearTimeout(this.watchdog)
    this.pending?.done('COMMAND_OUTCOME_UNCERTAIN')
    this.socket?.terminate()
  }
}
