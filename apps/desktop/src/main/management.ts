import { uiText, uiLanguage } from '../bridge/locale'
import { repositoryAction, type RepositoryOperation } from './repository'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Host } from '../bridge/api'
import { previewImage, syncRestriction, type Management, type UsagePeriod, type Schedule, type AutomationRequest, type SyncRequest, type Inventory,
  type ResourceQuery, type ResourceFilter, type ResourceEdit, type Pin, type ResourceDraft } from '../bridge/management'
import { actions, id } from '../client/session'
import type { Connection } from './connection'

type Transport = Pick<Connection, 'call'> & { readonly targetServerID?: string }
const tokenCount = z.int().nonnegative().nullable()
const reading = z.object({ providerId: id, turns: z.int().positive(), measured: z.int().nonnegative(),
  total: tokenCount, input: tokenCount, output: tokenCount, cacheRead: tokenCount, cacheWrite: tokenCount, thought: tokenCount })
  .refine(row => row.measured <= row.turns && (row.measured === 0) === (row.total === null))
const report = z.object({ schemaVersion: z.literal(1), serverId: id, days: z.literal([1, 7, 30]),
  status: z.enum(['ready', 'rangeTooLarge']), asOfMs: z.int(), sinceMs: z.int(), timeZone: z.string().min(1),
  buckets: z.array(z.object({ startMs: z.int(), label: z.string(), engines: z.array(reading) })).max(30) })
const field = z.string().nullish().transform(v => v ?? undefined)
const count = z.int().nonnegative().nullish().transform(v => v ?? undefined)
const flag = z.boolean().nullish().transform(v => v ?? undefined)
const name = z.string().nullish().transform(v => v || uiText('未命名', "Untitled"))
const segment = encodeURIComponent
const resourcePath = (key: string) => 'resources/' + segment(key)
const automationPath = (key: string) => 'control/automations/' + segment(key)
const repositoryPath = (key: string) => 'worktrees/repositories/' + segment(key)

export async function readHealth(connection: Transport, delegated = false) {
  const caps = z.object({ service: z.literal('corptie'), inventoryLists: z.literal(true), messages: flag, readOnly: flag,
    deviceIcon: z.string().max(24).optional().catch(undefined),
    search: z.object({ schemaVersion: z.literal(1) }).nullish().catch(null), workerSessionManagement: flag, chatCreation: flag,
    localCollaboration: flag, localWorkspaceRecovery: flag, automationOptions: flag, automationDetails: flag, controlRead: flag, automationCreation: flag, controlWrite: flag,
    projectDiscussion: flag, projectManagement: flag, projectCreation: flag, projectDeletion: flag, sessionCleanup: flag, inspectorWrite:flag,
    realtime: z.object({ operationNotifications: z.object({ schemaVersion: z.literal(1) }).optional() }).optional().catch(undefined),
    desktopSsh: flag, localDelivery: flag, worktreeSync: flag, resourceNameSort:flag, resourceLibrary: flag }).parse(await connection.call('capabilities'))
  // A delegated workspace may report its upstream host's capabilities. Only
  // expose operations accepted by this route's Remote handlers.
  const writableHost = !delegated && !caps.readOnly
  const projectManagement = writableHost && !!caps.projectManagement
  return { desktopSsh: !!caps.desktopSsh && !caps.readOnly, localDelivery: !!caps.localDelivery && !!caps.worktreeSync && !caps.readOnly, localWorkspaceRecovery: !!caps.localWorkspaceRecovery && !!caps.messages && !caps.readOnly,
    localCollaboration: !!caps.localCollaboration && !caps.readOnly, projectDiscussion: !!caps.projectDiscussion && !caps.readOnly, projectManagement,
    projectCreation: writableHost && !!caps.projectCreation, projectDeletion: projectManagement && !!caps.projectDeletion,
    inspectorWrite: writableHost && !!caps.inspectorWrite && !!caps.messages,
    sessionCleanup: projectManagement && !!caps.sessionCleanup, controlWrite: !!caps.controlWrite && !caps.readOnly,
    operationNotifications: !!caps.realtime?.operationNotifications, readOnly: !!caps.readOnly, search: !!caps.search, messages: !!caps.messages && !caps.readOnly,
    ...(caps.deviceIcon && { deviceIcon: caps.deviceIcon }),
    automationOptions: !!caps.automationOptions && !caps.readOnly, automationCreation: !!caps.automationCreation && !caps.readOnly, controls: !!caps.controlRead, automationDetails: !!caps.automationDetails,
    worktrees: !!caps.controlWrite && !!caps.worktreeSync && !caps.readOnly, resourceNameSort: !!caps.resourceNameSort, resources: !!caps.resourceLibrary,
    chat: !!caps.chatCreation && !caps.readOnly, tasks: !!caps.workerSessionManagement && !caps.readOnly }
}
const run = z.object({ runId: id, status: z.string(), triggerKind: field, scheduledFor: field, startedAt: field, completedAt: field })
const schedule = z.object({ id, name, logicalSessionId: id, resourceVersion: z.int().nonnegative(), sessionId: field,
  status: z.string(), scheduleType: field, runAt: field, intervalSeconds: count, nextRunAt: field, expiresAt: field, updatedAt: field,
  nextRunCursor:field, timezone:field, missedPolicy:field, canEdit:flag, canTakeover:flag,
  actions: z.array(z.enum(['run','resume','cancel'])), runs: z.array(run).max(20), runCount: z.int().nonnegative() })
const receipt = z.object({ requestId: id, kind: z.string(), status: z.string(), errorCode: field,
  commandResult: z.object({ id, status: z.string() }).optional() })
const branch = z.object({ branchName: field, isMain: z.boolean(), availability: z.string(), state: z.string().nullish().transform(v => v || ''),
  dirty: flag, aheadOfMain: count, behindMain: count, pendingIntegration: flag })
const job = z.object({ id, status: z.string() }).nullish()
const snapshot = z.object({ repository: z.object({ id }), worktrees: z.array(branch.extend({ id })), latestJob: job })
const workspace = branch.extend({ worktreeId: id, headOid: field, isProjectMaintenance: flag, workerSessionId: field,
  ownerWorkerSessionId: field, hierarchy: z.unknown().optional(), sessions: z.array(z.unknown()).nullish() }).transform(({ worktreeId, isProjectMaintenance, hierarchy, sessions, workerSessionId, ownerWorkerSessionId, ...row }) =>
  ({ ...row, id: worktreeId, maintenance: isProjectMaintenance, managed: !!(hierarchy || workerSessionId || ownerWorkerSessionId || sessions?.length) }))
const inventory = z.object({ repository: z.object({ id }), inventory: z.object({ worktrees: z.array(workspace) }), latestJob: job })
const syncResult = z.object({ repositoryId: id, workspaceId: id, action: z.literal('synchronize'),
  result: z.object({ sourceWorktreeId: id, sourceBranch: z.string(), synchronized: z.boolean(), alreadySynchronized: z.boolean() }) })
const resource = z.object({ id, title: name, summary: field, projectId: field, projectName: field, sourceSessionId: field,
  sourceTitle: field, updatedAt: field, status: z.string(), revision: z.int().nonnegative(), currentVersion: z.int().positive(),
  capabilities: z.array(z.string()) })
const version = z.object({ version: z.int().positive(), contentHash: z.string().min(1).optional(), byteLength: z.int().nonnegative(),
  mimeType: z.string(), approvalStatus: field, createdAt: field, isKept: z.boolean() })
const detail = z.object({ resource, versions: z.array(version).max(101), versionsTruncated: z.boolean().default(false), nextBeforeVersion:z.int().min(2).optional() })
const referenceList = z.object({ references:z.array(z.object({ id, version:z.int().nullish(), revokedAt:field, hash:field })).max(100) })
const page = z.object({ items: z.array(resource).max(50), capabilities: z.array(z.string()), nextCursor: z.string().nullish() })
const chunk = z.object({ referenceId: field, artifactId: id, version: z.int(), contentHash: z.string().optional(), encoding: z.string(), content: z.string().max(131072),
  complete: z.boolean(), range: z.object({ offset: z.int(), byteLength: z.int().nonnegative().max(65536), nextOffset: count }) })

function same(actual: string, expected: string) {
  if (actual !== expected) throw new Error('TARGET_CHANGED')
}
export class RemoteManagement implements Management {
  constructor(private connection: Transport, private host: Host, private target?: (key: string) => string | undefined) {}
  async tokenUsage(days: UsagePeriod, scope: string) {
    same(scope, this.host.scope)
    const target = this.connection.targetServerID
    if (!target) throw new Error('AUTH_REQUIRED')
    const result = report.parse(await this.connection.call('provider-settings/token-usage/' + days))
    same(result.serverId.toLowerCase(), target.toLowerCase())
    if (result.days !== days || target !== this.connection.targetServerID) throw new Error('TARGET_CHANGED')
    // Check the time zone before handing it to the renderer.
    new Intl.DateTimeFormat(uiLanguage, { timeZone: result.timeZone })
    return result
  }
  async engines() {
    const data = z.object({ defaultProviderId: field, engines: z.array(z.object({ id, name,
      enabled: z.boolean(), controlled: z.boolean(), programs: z.array(z.object({ effective: z.boolean() })) })) })
      .parse(await this.connection.call('provider-settings/engines'))
    return data.engines.map(({ programs, ...row }) => ({ ...row, current: row.id === data.defaultProviderId,
      effective: programs.some(p => p.effective) }))
  }
  health() { return readHealth(this.connection) }
  async schedule(scope: string, input: Schedule) {
    same(scope, this.host.scope)
    const { sessionId, requestId, text, ...schedule } = input
    if ((schedule.name || schedule.timezone || schedule.missedPolicy) && !this.host.automationOptions) throw Error('CAPABILITY_UNAVAILABLE')
    const target = this.target?.(sessionId)
    if (!this.host.automationCreation || !target) throw new Error('CAPABILITY_UNAVAILABLE')
    const path = 'sessions/' + segment(id.parse(target)) + '/'
    const allowed = actions(await this.connection.call(path + 'capabilities'))
    if (!allowed.schedule || !allowed.send) throw new Error('SCHEDULE_UNAVAILABLE')
    if (this.target?.(sessionId) !== target) throw new Error('TARGET_CHANGED')
    if (!(Date.parse(schedule.runAt) > Date.now())) throw new Error('INVALID_SCHEDULE')
    const raw = await this.connection.call(path + 'messages', { requestId, text, schedule }).catch(async e => {
      if (['AUTH_REQUIRED','INVALID_SCHEDULE','INVALID_MESSAGE','CAPABILITY_UNSUPPORTED'].includes(e.message)) throw e
      return this.connection.call('commands/' + requestId).catch(() => { throw new Error('OUTCOME_UNKNOWN') })
    })
    const result = receipt.parse(raw)
    same(result.requestId, requestId)
    same(result.kind, 'send')
    if (result.status !== 'accepted') throw new Error('OUTCOME_UNKNOWN')
  }
  async automation(key: string, beforeRun?:string) {
    if (!this.host.automationDetails) throw new Error('CAPABILITY_UNAVAILABLE')
    const data = schedule.parse(await this.connection.call(automationPath(key) + (beforeRun ? '?' + new URLSearchParams({ beforeRun }) : '')))
    if (beforeRun && (data.nextRunCursor === beforeRun || data.runs.some(r => r.runId === beforeRun))) throw Error('AUTOMATION_CHANGED')
    same(data.id, key)
    return data
  }
  async automationAction(scope: string, input: AutomationRequest) {
    same(scope, this.host.scope)
    if (!this.host.automationDetails) throw new Error('CAPABILITY_UNAVAILABLE')
    const { id, ...command } = input
    const requestId = randomUUID()
    // If the connection drops after dispatch, only read the existing receipt.
    const raw = await this.connection.call(automationPath(id), { ...command, requestId }).catch(async e => {
      if (e.message === 'AUTH_REQUIRED' || e.message === 'CAPABILITY_UNAVAILABLE') throw e
      return this.connection.call('commands/' + requestId).catch(() => { throw new Error('OUTCOME_UNKNOWN') })
    })
    const r = receipt.parse(raw)
    same(r.requestId, requestId)
    same(r.kind, 'automation_' + input.action)
    if (r.status === 'rejected') throw new Error(r.errorCode || 'REQUEST_DENIED')
    if (r.status !== 'completed' || !r.commandResult) throw new Error('OUTCOME_UNKNOWN')
    same(r.commandResult.id, id)
    if (r.commandResult.status === 'failed') throw new Error('RUN_FAILED')
    return r.commandResult.status
  }
  repository(key: string, operation: RepositoryOperation, confirm?:Parameters<typeof repositoryAction>[5]) {
    return repositoryAction(this.connection, this.host, key, operation, () => this.inventory(key), confirm)
  }
  async inventory(key: string): Promise<Inventory> {
    if (!this.host.worktrees) {
      const data = snapshot.parse(await this.connection.call('control/repositories/' + segment(key)))
      same(data.repository.id, key)
      return { trees: data.worktrees, writable: false, latestJob: data.latestJob ?? undefined }
    }
    const data = inventory.parse(await this.connection.call(repositoryPath(key) + '?forceFresh=true'))
    same(data.repository.id, key)
    return { trees: data.inventory.worktrees, writable: true, latestJob: data.latestJob ?? undefined }
  }
  async syncTree(scope: string, input: SyncRequest) {
    same(scope, this.host.scope)
    const { repository, tree, head, branch } = input
    const { trees, writable } = await this.inventory(repository)
    const current = trees.find(t => t.id === tree)
    if (!current || current.headOid !== head || current.branchName !== branch || syncRestriction(current, writable))
      throw new Error('WORKTREE_HEAD_CHANGED')
    const path = repositoryPath(repository) + '/workspaces/' + segment(tree) + '/actions/synchronize'
    const r = syncResult.parse(await this.connection.call(path, { expectedBranchName: branch, expectedHeadOid: head }))
    same(r.repositoryId, repository)
    same(r.workspaceId, tree)
    same(r.result.sourceWorktreeId, tree)
    same(r.result.sourceBranch, branch)
    if (r.result.synchronized === r.result.alreadySynchronized) throw new Error('OUTCOME_UNKNOWN')
    return r.result.synchronized ? 'synced' as const : 'current' as const
  }
  async resources(query: string, status: ResourceFilter, cursor: string | null, filters?: ResourceQuery) {
    const params = new URLSearchParams({ query, status, limit: '50', sort: filters?.sort ?? 'updated' })
    if (filters?.projectId) params.set('projectId', filters.projectId)
    if (cursor) params.set('cursor', cursor)
    const data = page.parse(await this.connection.call('resources?' + params))
    return { items: data.items, nextCursor: data.nextCursor ?? null, canCreate: data.capabilities.includes('create') }
  }
  async resource(key: string, pin?: Pin, beforeVersion?:number) {
    if (beforeVersion != null && (pin || !Number.isSafeInteger(beforeVersion) || beforeVersion < 2)) throw Error('INVALID_INPUT')
    if (pin) same(key, pin.id)
    const query = pin ? '?' + new URLSearchParams({ version: String(pin.version),
      ...(pin.referenceId && { referenceId: pin.referenceId }) }) : beforeVersion ? '?beforeVersion=' + beforeVersion : ''
    const response = await this.connection.call(resourcePath(key) + query)
    const data = detail.parse(response)
    const references = pin?.referenceId ? referenceList.parse(response).references : undefined
    same(data.resource.id, key)
    if (beforeVersion || data.nextBeforeVersion) {
      let ceiling = beforeVersion ?? Infinity
      for (const item of data.versions) {
        if (item.version >= ceiling) throw Error('TARGET_CHANGED')
        ceiling = item.version
      }
      if (data.nextBeforeVersion && (!data.versionsTruncated || data.nextBeforeVersion !== data.versions.at(-1)?.version))
        throw Error('TARGET_CHANGED')
    }
    if (pin) {
      const selected = data.versions.find(row => row.version === pin.version)
      const ref = references?.find(r => r.id === pin.referenceId && r.version === pin.version && !r.revokedAt)
      if (!selected || data.resource.status === 'revoked' || !data.resource.capabilities.includes('read') ||
          (pin.hash && pin.hash !== selected.contentHash) || (pin.referenceId && (!ref || (ref.hash && ref.hash !== selected.contentHash))))
        throw Error('REFERENCE_NOT_FOUND')
      data.versions = [selected]
    }
    return data
  }
  private async readChunk(pin: Pin, offset: number, readId: string) {
    const params = new URLSearchParams({ version: String(pin.version), ...(pin.hash && { hash: pin.hash }), offset: String(offset), readId,
      ...(pin.referenceId && { referenceId: pin.referenceId }) })
    const data = chunk.parse(await this.connection.call(resourcePath(pin.id) + '/read?' + params))
    const { range } = data
    if ((pin.referenceId && data.referenceId !== pin.referenceId) || data.complete !== (range.nextOffset == null) || data.artifactId !== pin.id || data.version !== pin.version || (pin.hash && data.contentHash !== pin.hash) || range.offset !== offset ||
        (!data.complete && (!range.byteLength || range.nextOffset !== offset + range.byteLength))) throw new Error('TARGET_CHANGED')
    return data
  }
  async resourceImage(pin:Pin, current:()=>boolean) {
    const { versions:[v] } = await this.resource(pin.id,pin)
    if (!v || !previewImage(v)) throw Error('RESOURCE_BINARY')
    const readId = randomUUID()
    const digest = createHash('sha256')
    const parts:Buffer[] = []
    let offset = 0
    while (offset < v.byteLength) {
      if (!current()) throw Error('TARGET_CHANGED')
      const data = await this.readChunk({ ...pin, hash:v.contentHash }, offset, readId)
      const part = Buffer.from(data.content,'base64')
      offset += part.length
      if (data.encoding !== 'base64' || !part.length || part.length !== data.range.byteLength ||
          part.toString('base64') !== data.content || offset > v.byteLength || data.complete !== (offset === v.byteLength))
        throw Error('INVALID_RESPONSE')
      digest.update(part)
      parts.push(part)
    }
    if (digest.digest('hex') !== v.contentHash || !current()) throw Error('TARGET_CHANGED')
    return 'data:' + v.mimeType + ';base64,' + Buffer.concat(parts).toString('base64')
  }
  async readVersion(pin: Pin, offset: number, readId: string) {
    const data = await this.readChunk(pin, offset, readId)
    const { range } = data
    if (!/^utf-?8$/i.test(data.encoding)) throw new Error('RESOURCE_BINARY')
    return { text: data.content, next: data.complete ? undefined : range.nextOffset }
  }
  async exportChunk(key: string, expectedRevision: number, version: number, offset: number, hash?: string, referenceId?: string) {
    const data = await this.connection.call(resourcePath(key) + '/commands', {
      action: 'export_chunk', version, offset, expectedRevision, hash, confirmed: true, ...(referenceId && { referenceId })
    })
    return z.object({ schemaVersion: z.literal(2), artifactId: z.literal(key), version: z.literal(version),
      offset: z.literal(offset), totalBytes: z.int().nonnegative(), nextOffset: z.int().positive().nullable(),
      mimeType: z.string(), contentHash: z.string().regex(/^[a-f0-9]{64}$/), dataBase64: z.string().max(1048576) }).parse(data)
  }
  async editResource(scope: string, input: ResourceEdit) {
    same(scope, this.host.scope)
    const { id, ...command } = input
    const data = detail.parse(await this.connection.call(resourcePath(id) + '/commands', command))
    same(data.resource.id, id)
    return data
  }
  async addResource(scope: string, input: ResourceDraft) {
    same(scope, this.host.scope)
    const data = detail.parse(await this.connection.call('resources', { ...input, mimeType: 'text/plain' }))
    same(data.resource.projectId ?? '', input.projectId)
    return data
  }
}
