import { uiText } from '../bridge/locale'
import {runSsh, type SshRequest} from './desktopSsh'
import { soundKey } from './completionSounds'
import { roleAvatar } from '../bridge/roleAvatar'
import { messageAction, type MessageOperation } from './messageActions'
import {contextAction,type ContextOperation} from './contextActions'
import {projectAction,projectDirectory,type DirectoryOperation,type ProjectOperation} from './projectActions'
import { sessionAction, type SessionOperation, type PendingApproval, type PendingDelivery } from './sessionOperations'
import { RemoteManagement, readHealth } from './management'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { id, page } from '../client/session'
import type { FolderRequest, SessionFile, Category, Draft, Host, Update, Usage, Session, SessionChange, Details, Files } from '../bridge/api'
import { Connection, type Grant } from './connection'
import { sessionPath, type Source } from './host'
import { abilityList, changeAbility, preferences, type PreferenceAction, type AbilityChange } from './preferences'
import { Stream } from './stream'

const field = z.string().nullish().transform(s => s ?? undefined)
const name = z.string().nullish().transform(s => s || uiText('未命名', "Untitled"))
const project = z.object({ id, name, maintenanceBranch: field, maintenanceBranchIsMain: z.boolean().optional(), hasAvatar: z.boolean().optional(), updatedAt: field })
const session = z.object({ id, pinned: z.boolean().optional(), title: name, projectId: field, workerSessionId: field, sessionKind: field, logicalSessionId: field,
  parentLogicalSessionId: field, parentWorkerSessionId: field, roleId: field,
  lastAgentMessageSequence: z.int().nullish(), lastReadMessageSequence: z.int().nullish(),
  activeScheduledTaskCount: z.int().nullish(), verificationPause: z.object({}).nullish(),
  executionStatus: field, updatedAt: field, lastMessageAt: field, sortAt: field, sessionPurpose: field, shadowOwnerSessionId: field, summary: field, branch: field })
const hit = z.object({ id: z.string(), title: name, resourceId: id, kind: z.string(), snippet: field,
  sessionId: id.nullish(), projectId: id.nullish(), archived: z.boolean().optional() }).transform(row => ({ ...row, snippet: row.snippet ?? '' }))
const avatarReference = z.string().refine(value=>!!roleAvatar(value)).optional().catch(undefined)
const control = z.object({ id, name, avatarReference, description: field, status: field, sessionId: field, nextRunAt: field,
  availability: field, logicalSessionId: field, scheduleType: field, expiresAt: field, lastRunStatus: field,
  updatedAt: field, sourceType: field, installationMode: field, worktreeCount: z.number().nullish().transform(n => n ?? undefined) })
const choice = z.object({ id: z.string(), name, avatarReference, available: z.boolean().optional(), supportsPermissions: z.boolean().optional() })
const catalog = z.object({ taskHierarchyCapabilities:z.object({version:z.literal(1),maxDepth:z.int().positive(),createChild:z.boolean()}).optional().catch(undefined),agents: z.array(choice), providers: z.array(choice), models: z.array(choice).default([]),
  defaultProviderId: field, defaultRoleId: id.nullable() })
  .refine(c => c.defaultRoleId === null || c.agents.some(role => role.id === c.defaultRoleId))
const created = z.object({ parentLogicalSessionId:id.nullish(),sessionId: id, logicalSessionId: id.nullish(), workerSessionId: id.nullish(), projectId: id.nullish() })
const receipt = z.object({ status: z.string(), requestId: field, sessionId: field, workerSessionResult: created.nullish(), entityResult: created.nullish() })
const number = z.number().nonnegative().nullish().transform(n => n ?? undefined)
const windowLimit = z.object({ usedPercent: number, windowDurationMins: number }).nullish()
const usage = z.object({ schemaVersion: z.literal(1), sessionId: z.string(),
  context: z.object({ usedTokens: number, contextWindow: number, usedPercent: number }).nullish(),
  account: z.object({ available: z.boolean(), rateLimits: z.object({ primary: windowLimit, secondary: windowLimit }).nullish() }).nullish()
})
const filePage = z.object({
  items: z.array(z.object({ title: name, artifactId: id.nullish(), id: id.nullish(), referenceId: id.nullish(), contentHash: field, hash: field, version: z.int().positive().nullish(), currentVersion: z.int().positive().nullish() })).max(20),
  hasMore: z.boolean(), nextOffset: z.int().positive().nullish()
}).transform((p): Files => ({ items: p.items.map(f => {
    const id = f.artifactId ?? f.id
    const version = f.version ?? f.currentVersion ?? undefined
    return { title: f.title, version, ...(id && version && { pin: { id, version, hash: f.contentHash ?? f.hash, referenceId: f.referenceId ?? undefined } }) }
  }),
  next: p.hasMore ? p.nextOffset ?? undefined : undefined }))
const schedule = z.object({ name: field, title: field, runAt: field, nextRunAt: field })
const schedules = z.union([z.array(schedule), z.object({ items: z.array(schedule) }).transform(v => v.items)])
const overview = z.object({
  schemaVersion: z.literal(1), sessionId: z.string(), summary: field.catch(undefined), projectDescription: field,
  environment: z.object({ cwd: field, agentId: field }).optional(),
  taskDefinition: z.object({ title: name, revision: z.int().optional(), mainAgentId: field,
    lifecycleState: field, coordinationEnabled: z.boolean().optional(), agents: z.array(choice).optional() }).nullish(),
  sections: z.object({ artifacts: filePage.optional().catch(undefined), abilities: abilityList.optional().catch(undefined),
    schedules: schedules.optional().catch(undefined),
    focusTasks: z.array(z.object({ title: name })).optional().catch(undefined) })
})
const management = z.object({ logicalSessionId: id.nullish(),
  workerSession: z.object({ id, logicalSessionId: id.nullish(), archived: z.boolean(), title: name }),
  actions: z.object({ rename: z.object({ available: z.boolean() }), archive: z.object({ available: z.boolean() }),
    unarchive: z.object({ available: z.boolean() }) }) })
const workerSessionURL = (projectId: string) => 'projects/' + encodeURIComponent(projectId) + '/worker-sessions'

export class Remote implements Source {
  readonly management: RemoteManagement
  private constructor(private connection: Connection, readonly host: Host, readonly grant?: Grant) {
    this.management = new RemoteManagement(connection, host, key => {
      const row = this.advertised.get(key)
      if (!row || row.archived || row.sessionPurpose === 'coordinationShadow' || (row.workerSessionId && row.workerSessionId !== row.logicalSessionId)) return undefined
      return row.logicalSessionId || (row.sessionKind === 'worker' ? undefined : row.id)
    })
  }
  static async create(connection: Connection) {
    const caps = await readHealth(connection)
    return new Remote(connection, { scope: randomUUID(), name: connection.local ? uiText('本机', "This PC") : new URL(connection.origin).host, demo: false,
      ...(connection.local && { local: true }),
      online: true, ...caps })
  }
  projectDirectory(input:DirectoryOperation,current:()=>boolean) {
    if (this.grant) throw Error('CAPABILITY_UNSUPPORTED')
    return projectDirectory(this.connection,this.host,input,current)
  }
  projectAction(projectId:string,input:ProjectOperation,current:()=>boolean) {
    if (this.grant || !this.host.projectManagement) throw Error('CAPABILITY_UNSUPPORTED')
    return projectAction(this.connection,this.host,projectId,input,current)
  }
  preferences(scope: string, action: PreferenceAction, pick?:()=>Promise<string|undefined>) {
    return preferences(this.connection, this.host, scope, !!this.grant, action, this.grant?.principalId ? this.grant.hostId : undefined, pick)
  }
  changeAbility(key: string, input: AbilityChange) {
    if (this.host.readOnly || !this.host.online) throw Error('CAPABILITY_UNSUPPORTED')
    return changeAbility(this.connection, key, input)
  }
  get serverID() { return this.connection.serverID }
  completionKey(key:string) {
    const row=this.advertised.get(key)
    if(!this.serverID || !row || row.archived || row.sessionPurpose==='coordinationShadow')return
    return soundKey(this.serverID,this.grant?.hostId,row.logicalSessionId ?? key)
  }
  discover() { return this.connection.discover() }
  ssh(input:SshRequest,confirm:Parameters<typeof runSsh>[3]) {
    if(this.grant || !this.connection.local) throw Error('CAPABILITY_UNAVAILABLE')
    return runSsh(this.connection,this.host,input,confirm)
  }
  shared(grant: Grant) {
    return new Remote(this.connection.workspace(grant), { scope: randomUUID(), name: grant.name, demo: false,
      deviceIcon: grant.deviceIcon,
      online: !grant.principalId, chat: false, tasks: false, search: false, readOnly: true, messages: false }, grant)
  }
  async refreshHealth() {
    if (this.grant && !this.grant.principalId) return
    const health = await readHealth(this.connection)
    // Only a desktop authenticated to its own gateway may use the enrolled
    // owner routes. A forwarded grant never inherits the gateway's rights.
    if (this.grant && !this.connection.local) Object.assign(health, { controls: false, automationDetails: false,
      automationOptions: false, automationCreation: false, worktrees: false, resources: false, controlWrite: false, projectDeletion: false,
      sessionCleanup: false, operationNotifications: false })
    Object.assign(this.host, health, { online: true })
  }
  private async list<T>(schema: z.ZodType<T>, path: string, cursor: string | null, q?: string, archived = false) {
    const params = new URLSearchParams(q ? { q, limit: '30', archived: 'exclude' } : { limit: '50' })
    if (archived) params.set('archived', 'true')
    if (cursor) params.set('cursor', cursor)
    const data = await this.connection.call(path + '?' + params)
    const result = z.object({ items: z.array(schema), nextCursor: z.string().nullish() }).parse(data)
    return { items: result.items, nextCursor: result.nextCursor ?? null }
  }
  private deliveries = new Map<string,PendingDelivery>()
  private approvals = new Map<string,PendingApproval>()
  private advertised = new Map<string, Session & { archived: boolean }>()
  private changes = new Set<string>()
  private icons = new Set<string>()
  icon(key: string) {
    return this.icons.has(key) ? '/avatar/' + this.host.scope + '/' + encodeURIComponent(key) : undefined
  }
  async avatar(key: string) {
    if (!this.icons.has(key)) throw new Error('DENIED')
    return this.connection.avatar(key)
  }
  async projects(cursor: string | null) {
    const page = await this.list(project, 'projects', cursor)
    const items = page.items.map(({ hasAvatar, ...p }) => {
      if (hasAvatar && (!this.grant || this.grant.principalId)) this.icons.add(p.id)
      else this.icons.delete(p.id)
      return { ...p, icon: this.icon(p.id) }
    })
    return { ...page, items }
  }
  async sessions(cursor: string | null, archived = false) {
    const data = await this.list(session, 'sessions', cursor, undefined, archived)
    const items = data.items.map(({ lastAgentMessageSequence, lastReadMessageSequence, activeScheduledTaskCount,
      verificationPause, parentWorkerSessionId, ...s }) => {
      const shadow = s.sessionPurpose === 'coordinationShadow' || !!s.shadowOwnerSessionId
      return {
        ...s, sessionPurpose: shadow ? 'coordinationShadow' : s.sessionPurpose,
        logicalSessionId: shadow ? s.logicalSessionId : s.logicalSessionId ?? s.workerSessionId,
        parentLogicalSessionId: s.parentLogicalSessionId ?? parentWorkerSessionId,
        updatedAt: s.lastMessageAt ?? s.updatedAt, scheduled: activeScheduledTaskCount ?? 0,
        paused: !!verificationPause,
        unreadThrough: !archived && lastAgentMessageSequence && lastAgentMessageSequence > (lastReadMessageSequence ?? 0)
          ? lastAgentMessageSequence : undefined,
        unread: !archived && ['complete','completed','idle'].includes(s.executionStatus ?? '') &&
          (lastAgentMessageSequence ?? 0) > (lastReadMessageSequence ?? 0)
      }
    })
    for (const row of items) this.advertised.set(row.id, { ...row, archived })
    return { ...data, items }
  }
  async acknowledge(key: string, through: number) {
    const row = this.advertised.get(key)
    if (!row || row.archived || row.unreadThrough !== through || this.host.readOnly) throw new Error('TARGET_CHANGED')
    const result = await this.connection.call(sessionPath(key) + 'read-receipt', { throughSequence: through })
    const ack = z.object({ schemaVersion: z.literal(1), sessionId: id, lastReadMessageSequence: z.int() }).parse(result)
    if (ack.sessionId !== key || ack.lastReadMessageSequence < through) throw new Error('INVALID_RESPONSE')
    row.unreadThrough = undefined
    row.unread = false
  }
  async search(q: string, cursor: string | null) {
    if (!this.host.search) throw new Error('CAPABILITY_UNSUPPORTED')
    const result = await this.list(hit, 'search', cursor, q)
    const items = result.items.filter(item => !item.archived)
    // Active search hits are another authorized source of session IDs.
    // Keep no snippets, and never overwrite archive or management metadata.
    if (this.grant) for (const row of items) {
      if (!row.sessionId || this.advertised.has(row.sessionId)) continue
      this.advertised.set(row.sessionId, { id: row.sessionId, title: row.title, projectId: row.projectId, archived: false })
    }
    return { ...result, items }
  }
  control(category: Category, cursor: string | null) { return this.list(control, 'control/' + category, cursor) }
  async catalog(projectId: string | null, provider?: string) {
    if (!(projectId ? this.host.tasks : this.host.chat)) throw new Error('CAPABILITY_UNSUPPORTED')
    const url = projectId ? workerSessionURL(projectId) + (provider ? '?providerId=' + encodeURIComponent(provider) : '') : 'chats/create'
    return catalog.parse(await this.connection.call(url))
  }
  async discussionCatalog(projectId: string) {
    if (!this.host.projectDiscussion || this.host.readOnly) throw Error('CAPABILITY_UNSUPPORTED')
    const raw = await this.connection.call('projects/' + encodeURIComponent(projectId) + '/discussion')
    z.object({ project: z.object({ id: z.literal(projectId) }) }).parse(raw)
    return catalog.parse(raw)
  }
  private async createWithReceipt(path: string, input: { requestId: string } & Record<string, unknown>) {
    try { return await this.connection.call(path, input) }
    catch (error) {
      if (!/CONNECTION_FAILED|TIMEOUT|INVALID_RESPONSE|ECONNRESET|OUTCOME_UNCERTAIN/.test(String(error))) throw error
      try { return await this.connection.call('commands/' + encodeURIComponent(input.requestId)) }
      catch { throw Error('CREATION_UNCERTAIN') }
    }
  }
  async create(draft: Draft) {
    const { projectId, agentId, title, providerId, model, requestId, sandbox } = draft
    const {parentLogicalSessionId:parent} = draft
    if (parent) {
      if (draft.discussion || !projectId || !this.host.online || this.host.readOnly) throw Error('TARGET_CHANGED')
      const source = [...this.advertised.values()].find(row=>row.logicalSessionId===parent && row.workerSessionId===parent &&
        row.projectId===projectId && !row.archived && !row.parentLogicalSessionId && !row.shadowOwnerSessionId)
      if (!source) throw Error('TARGET_CHANGED')
      const options = await this.catalog(projectId,providerId)
      if (!options.taskHierarchyCapabilities?.createChild || !options.agents.some(a=>a.id===agentId) ||
        !options.providers.some(p=>p.id===providerId && p.available!==false)) throw Error('CAPABILITY_UNSUPPORTED')
      const live = this.advertised.get(source.id)
      if (!live || live.archived || !this.host.online || live.logicalSessionId!==parent || live.projectId!==projectId ||
          live.parentLogicalSessionId || live.workerSessionId!==parent) throw Error('TARGET_CHANGED')
    }
    if (draft.discussion) {
      if (!projectId || model || sandbox || !this.host.projectDiscussion || this.host.readOnly) throw Error('CAPABILITY_UNSUPPORTED')
      const reply = await this.createWithReceipt('projects/' + encodeURIComponent(projectId) + '/discussion', { requestId, agentId, providerId })
      const result = z.object({ requestId: z.literal(requestId), kind: z.literal('open_project_discussion'),
        status: z.literal('completed'), discussionResult: z.object({ projectId: z.literal(projectId), sessionId: id }) }).safeParse(reply)
      if (!result.success) throw Error('CREATION_UNCERTAIN')
      const key = result.data.discussionResult.sessionId
      this.advertised.set(key, { id: key, title, projectId, sessionKind: 'projectChat', archived: false })
      return key
    }
    if (!(projectId ? this.host.tasks : this.host.chat)) throw new Error('CAPABILITY_UNSUPPORTED')
    const input = { title, providerId, model, requestId,
      ...(sandbox && { permissions: { sandbox, approvalPolicy: sandbox === 'danger-full-access' ? 'never' : 'on-request' } }) }
    const value = projectId
      ? await this.createWithReceipt(workerSessionURL(projectId), { ...input, projectId, mainAgentId: agentId, ...(parent && {parentLogicalSessionId:parent}) })
      : await this.createWithReceipt('chats/create', { ...input, agentId })
    const result = receipt.parse(value)
    const entity = projectId ? result.workerSessionResult : result.entityResult
    if (result.status !== 'completed' || result.requestId !== requestId || !entity?.sessionId) throw new Error('CREATION_UNCERTAIN')
    const key = entity.sessionId
    const workerSessionId = entity.workerSessionId ?? undefined
    if (projectId && (entity.projectId !== projectId || (entity.parentLogicalSessionId ?? undefined) !== parent ||
      !workerSessionId || !/^(logical|session):.+/.test(workerSessionId) ||
      (entity.logicalSessionId && entity.logicalSessionId !== workerSessionId))) throw new Error('CREATION_UNCERTAIN')
    this.advertised.set(key, { id: key, title, projectId, workerSessionId, roleId: agentId, parentLogicalSessionId:parent,
      logicalSessionId: entity.logicalSessionId ?? workerSessionId, sessionKind: projectId ? 'worker' : 'assistantChat', archived: false })
    return key
  }
  messageAction(key:string,input:MessageOperation,current:()=>boolean) {
    const row = this.advertised.get(key)
    return messageAction(this.connection,key,input,()=>{
      const fresh = this.advertised.get(key)
      return !!row && !!fresh && !fresh.archived && fresh.logicalSessionId === row.logicalSessionId &&
        fresh.workerSessionId === row.workerSessionId && fresh.projectId === row.projectId &&
        !fresh.shadowOwnerSessionId && fresh.sessionPurpose !== 'coordinationShadow' &&
        !!this.host.messages && !this.host.readOnly && this.host.online && current()
    })
  }
  contextAction(key:string,input:ContextOperation,current:()=>boolean,pick:()=>Promise<string|undefined>) {
    if (this.grant || !this.host.messages || !this.host.inspectorWrite) throw Error('CAPABILITY_UNSUPPORTED')
    return contextAction(this.connection,this.host,key,input,()=>current() ? this.advertised.get(key) : undefined,pick)
  }
  sessionAction(key: string, input: SessionOperation, current: () => boolean = () => true) {
    if (!this.host.messages || this.host.readOnly || !this.host.online) throw Error('CAPABILITY_UNSUPPORTED')
    return sessionAction(this.connection, key, input, () => current() && this.host.online && this.host.messages && !this.host.readOnly ? this.advertised.get(key) : undefined, this.approvals,
      !!this.host.local && !this.grant && !!this.host.localCollaboration, this.deliveries,
      !!this.host.local && !this.grant && !!this.host.localWorkspaceRecovery)
  }
  async changeSession(key: string, change: SessionChange) {
    if (this.host.readOnly || (this.grant && !this.grant.principalId)) throw new Error('CAPABILITY_UNSUPPORTED')
    const row = this.advertised.get(key)
    if (!row || row.sessionPurpose === 'coordinationShadow' || this.changes.has(key)) throw new Error('TARGET_CHANGED')
    this.changes.add(key)
    try {
      if (row.sessionKind === 'assistantChat' && !row.projectId) {
        if (change.action !== 'rename') throw new Error('CAPABILITY_UNSUPPORTED')
        const ack = await this.connection.call('chats/' + encodeURIComponent(key) + '/rename', { title: change.title })
        if (!z.object({ schemaVersion: z.literal(1) }).safeParse(ack).success) throw new Error('COMMAND_OUTCOME_UNCERTAIN')
      } else {
        const owner = row.logicalSessionId
        if (row.workerSessionId && row.workerSessionId !== owner) throw new Error('TARGET_CHANGED')
        if (!this.host.tasks || row.sessionKind === 'projectChat' || !row.projectId || !owner || !/^(logical|session):/.test(owner)) throw new Error('CAPABILITY_UNSUPPORTED')
        const path = sessionPath(id.parse(owner))
        const current = management.parse(await this.connection.call(path + 'management'))
        const intent = change.action === 'rename' ? 'rename' : change.archived ? 'archive' : 'unarchive'
        if (this.advertised.get(key) !== row || current.workerSession.id !== owner ||
          (current.logicalSessionId ?? owner) !== owner || (current.workerSession.logicalSessionId ?? owner) !== owner ||
          current.workerSession.archived !== row.archived || !current.actions[intent].available ||
          (change.action === 'rename' && current.workerSession.title !== row.title)) throw new Error('TARGET_CHANGED')
        const requestId = randomUUID()
        const result = change.action === 'rename'
          ? await this.connection.call(path + 'update', { requestId, title: change.title, titleSessionId: key, autoTitleEnabled: false })
          : await this.connection.call(path + 'archive', { requestId, archived: change.archived })
        const ack = z.object({ requestId: z.literal(requestId), status: z.literal('completed'),
          entityResult: z.object({ workerSessionId: z.literal(owner).nullish(), logicalSessionId: z.literal(owner).nullish(),
            title: field, archived: z.boolean().optional() }).refine(entity => !!(entity.workerSessionId ?? entity.logicalSessionId)) }).safeParse(result)
        if (!ack.success || (change.action === 'archive' ? ack.data.entityResult.archived !== change.archived
          : ack.data.entityResult.title !== change.title)) throw new Error('COMMAND_OUTCOME_UNCERTAIN')
      }
      if (change.action === 'rename') row.title = change.title
      else row.archived = change.archived
    } finally { this.changes.delete(key) }
  }
  async inspect(key: string): Promise<Details> {
    const path = sessionPath(key) + 'inspector'
    if (this.grant) {
      const [result, skills] = await Promise.all([
        this.connection.call(path + '/read', { resource: 'header', parameters: {} }),
        this.abilitySettings(key).catch(e => {
          if (e instanceof Error && ['AUTH_REQUIRED','HOST_ACCESS_DENIED','DEVICE_REVOKED'].includes(e.message)) throw e
          return undefined
        })
      ])
      const header = z.object({ branchName: field, cwd: field }).parse(result)
      return { branch: header.branchName, directory: header.cwd, abilities: skills?.abilities,
        abilityVersion: skills?.resourceVersion, missing: skills ? [uiText('项目详情', "Project details")] : [uiText('项目详情', "Project details"),uiText('会话能力', "Session capabilities")] }
    }
    const [data, header] = await Promise.all([
      this.connection.call(path).then(raw => overview.parse(raw)),
      this.connection.call(path + '/read', { resource: 'header', parameters: {} }).then(raw =>
        z.object({ branchName: field, cwd: field }).parse(raw)).catch(e => {
          if (e instanceof Error && e.message === 'AUTH_REQUIRED') throw e
          return undefined
        })
    ])
    if (data.sessionId !== key) throw new Error('TARGET_CHANGED')
    const { sections, environment, taskDefinition: task } = data
    const missing: string[] = []
    if (!sections.artifacts) missing.push(uiText('交付物', "Deliverables"))
    if (!sections.abilities) missing.push(uiText('会话能力', "Session capabilities"))
    if (!sections.schedules) missing.push(uiText('计划', "Schedules"))
    if (!header) missing.push(uiText('分支', "Branch"))
    const roleId = environment?.agentId ?? task?.mainAgentId
    return { summary: data.summary, projectDescription: data.projectDescription, directory: header?.cwd ?? environment?.cwd,
      role: task?.agents?.find(a => a.id === roleId)?.name, branch: header?.branchName,
      focus: sections.focusTasks?.map(row => row.title), files: sections.artifacts, abilities: sections.abilities?.abilities,
      abilityVersion: sections.abilities?.resourceVersion,
      task: task ? { title: task.title, revision: task.revision,
        lifecycleState: task.lifecycleState, coordinationEnabled: task.coordinationEnabled } : undefined,
      schedules: sections.schedules?.map(s => ({ name: s.name || s.title || uiText('定时任务', "Scheduled task"), next: s.nextRunAt ?? s.runAt })),
      missing }
  }
  async folder(key: string, input: FolderRequest) {
    const raw = await this.connection.call(sessionPath(key) + 'workspace-files', { action: 'list', ...input })
    const result = z.object({ schemaVersion: z.literal(1), binding: z.hash('sha256'),
      entries: z.array(z.object({ name: z.string().regex(/^(?!\.)[^\/\\:\x00-\x1f]+$/), directory: z.boolean() })).max(128),
      nextCursor: z.string().min(1).max(128).nullable() }).parse(raw)
    if ((input.binding && input.binding !== result.binding) || result.nextCursor === input.cursor) throw new Error('TARGET_CHANGED')
    return result
  }
  async sessionFile(key: string, input: SessionFile) {
    if (input.source === 'message') {
      return this.connection.messageFile(sessionPath(key) + 'resources?' +
        new URLSearchParams({ itemId: input.itemId, path: input.path }))
    }
    const raw = await this.connection.call(sessionPath(key) + 'workspace-files',
      { action: 'read', binding: input.binding, path: input.path })
    const file = z.object({ schemaVersion: z.literal(1), binding: z.literal(input.binding),
      mimeType: z.string().max(200), dataBase64: z.base64().max(5592408) }).parse(raw)
    const bytes = Buffer.from(file.dataBase64, 'base64')
    if (bytes.length > 4 * 1024 * 1024) throw new Error('INVALID_RESPONSE')
    return { bytes, mime: file.mimeType }
  }
  async files(key: string, offset: number) {
    const raw = await this.connection.call(sessionPath(key) + 'inspector/read', { resource: 'artifacts', parameters: { offset } })
    const result = filePage.parse(raw)
    if (result.next && result.next <= offset) throw new Error('INVALID_RESPONSE')
    return result
  }
  async usage(key: string): Promise<Usage> {
    const raw = usage.parse(await this.connection.call(sessionPath(key) + 'usage'))
    if (raw.sessionId !== key) throw new Error('TARGET_CHANGED')
    const limits = raw.account?.available ? raw.account.rateLimits : null
    return { context: raw.context ?? undefined, windows: [limits?.primary, limits?.secondary].flatMap(slot =>
      slot?.usedPercent == null ? [] : [{ usedPercent: slot.usedPercent, minutes: slot.windowDurationMins }]) }
  }
  private async abilitySettings(key: string) {
    return abilityList.parse(await this.connection.call(sessionPath(key) + 'inspector/read',
      { resource: 'abilities', parameters: {} }))
  }
  async abilities(key: string) {
    return (await this.abilitySettings(key)).abilities
  }
  async receipt(key: string, requestId: string) {
    const r = receipt.parse(await this.connection.call('commands/' + encodeURIComponent(requestId)))
    if (r.sessionId !== key || r.requestId !== requestId) throw new Error('TARGET_CHANGED')
    return r.status
  }
  async quick(key: string) {
    const result = await this.connection.call(sessionPath(key) + 'quick-messages')
    return z.object({ items: z.array(z.object({ text: z.string() })) }).parse(result).items.slice(0, 8).map(i => i.text)
  }
  async history(key: string, anchor: string, around: boolean) {
    return page(await this.connection.call(sessionPath(key) + 'messages?' +
      new URLSearchParams(around ? { around: anchor } : { limit: '40', before: anchor })))
  }
  open(key: string, emit: (value: Update) => void) {
    if (this.host.messages === false || this.host.readOnly || (this.grant && this.advertised.get(key)?.archived !== false))
      throw new Error('CAPABILITY_UNSUPPORTED')
    return new Stream(this.connection, key, emit)
  }
  async watchInventory(signal: AbortSignal, changed: (changes?: 'roles' | 'both') => void, denied: () => void) {
    let backoff = 1000
    while (!signal.aborted) {
      try {
        await this.connection.inventoryEvents(signal, changes => {
          if (!signal.aborted) { backoff = 1000; changed(changes) }
        })
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof Error && error.message === 'AUTH_REQUIRED') { denied(); return }
      }
      await delay(backoff, undefined, { signal }).catch(() => {})
      backoff = Math.min(60000, backoff * 2)
    }
  }
  close() { this.connection.close() }
}
