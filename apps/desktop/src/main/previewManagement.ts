import { createHash, randomUUID } from 'node:crypto'
import type { Control, Project } from '../bridge/api'
import { syncRestriction, type Automation, type AutomationRequest, type Management, type Pin, type Version,
  type ResourceQuery, type ResourceDetail, type ResourceDraft, type ResourceEdit, type ResourceFilter, type SyncRequest, type Schedule, type Inventory } from '../bridge/management'

const stamp = (delta = 0) => new Date(Date.now() + delta * 60000).toISOString()
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export class PreviewManagement implements Management {
  private schedules: Automation[]
  private synced = new Set<string>()
  private library = new Map<string, ResourceDetail>()
  private texts = new Map<string, string>()
  private drafts = new Map<string, string>()
  constructor(private projects: Project[], rows: Control[], stress = false) {
    this.schedules = rows.map((row, i) => ({ ...row, logicalSessionId: 'logical:' + row.sessionId, resourceVersion: 1,
      actions: i ? ['resume','cancel'] : ['run','cancel'], intervalSeconds: (i ? 7 : 1) * 86400,
      scheduleType: 'interval', nextRunAt: i ? undefined : stamp(180), runCount: 2,
      lastRunStatus: i ? 'failed' : 'completed',
      runs: [0, 1].map(j => ({ runId: randomUUID(), status: i && !j ? 'failed' : 'completed', triggerKind: 'schedule',
        scheduledFor: stamp(-120 - j * 1440), completedAt: stamp(-119 - j * 1440) })) }))
    const v1 = this.version(1, '主窗口与悬浮窗分别保留会话阅读位置。')
    const v2 = this.version(2, '主窗口与悬浮窗分别保留会话阅读位置。\n\n从左侧选择会话，拖动分栏边缘即可调整可用空间。\n打开历史消息时保持当前位置，点击「返回最新会话」回到末尾。')
    v1.isKept = true
    this.library.set('layout', { resource: { id: 'layout', title: '会话阅读位置与分栏交互', summary: '桌面工作台的阅读位置、分栏和历史消息定位。',
      status: 'draft', currentVersion: 2, revision: 2, updatedAt: stamp(-12), projectId: 'corptie', projectName: 'Corptie',
      sourceSessionId: 'corptie-0', sourceTitle: '桌面工作台布局', capabilities: ['read','metadata','keep','publish'] },
      versions: [v2, v1], versionsTruncated: false })
    if (stress) {
      const html = '<!doctype html><style>button{width:123px}</style><button>场景一</button>' +
        '<script>document.querySelector("button").onclick = e => e.target.textContent = "已切换"</script>'
      this.library.set('document', { resource: { id: 'document', title: '交互稿.html', status: 'draft', currentVersion: 2,
        revision: 2, updatedAt: stamp(-20), projectId: 'corptie', capabilities: ['read'] },
        versions: [{ ...this.version(2, html), mimeType: 'text/html' }, this.version(1, '<script>仅文本</script>')],
        versionsTruncated: false })
    }
  }
  async tokenUsage(): Promise<never> { throw new Error('CAPABILITY_UNSUPPORTED') }
  async engines() {
    return [{ id: 'codex', name: 'Codex', enabled: true, current: true, effective: true, controlled: true },
      { id: 'claude', name: 'Claude', enabled: true, current: false, effective: true, controlled: false }]
  }
  async health() { return { controls: true, automationCreation: true, automationDetails: true, worktrees: true, resources: true, chat: true, tasks: true } }
  list() {
    return this.schedules.map(({ runs, actions, ...row }) => row)
  }
  async schedule(_scope: string, input: Schedule) {
    const id = 'scheduled:' + input.requestId
    if (this.schedules.some(row => row.id === id)) return
    this.schedules.unshift({ id, name: input.text.slice(0, 80), sessionId: input.sessionId, logicalSessionId: 'logical:' + input.sessionId,
      resourceVersion: 1, status: 'active', actions: ['run','cancel'], runs: [], runCount: 0, nextRunAt: input.runAt,
      scheduleType: input.intervalSeconds ? 'interval' : 'at', intervalSeconds: input.intervalSeconds, expiresAt: input.expiresAt })
  }
  async automation(key: string) {
    const data = this.schedules.find(row => row.id === key)
    if (!data) throw new Error('AUTOMATION_NOT_FOUND')
    return data
  }
  async automationAction(_scope: string, input: AutomationRequest) {
    const item = await this.automation(input.id)
    if (input.action === 'edit' || input.action === 'takeover') throw Error('CAPABILITY_UNAVAILABLE')
    if (!item.actions.includes(input.action) || item.logicalSessionId !== input.logicalSessionId ||
        item.resourceVersion !== input.expectedResourceVersion) throw new Error('AUTOMATION_CHANGED')
    item.resourceVersion++
    if (input.action === 'run') {
      item.runs.unshift({ runId: randomUUID(), status: 'completed', triggerKind: 'manual', scheduledFor: stamp(), completedAt: stamp() })
      item.runs.length = Math.min(20, item.runs.length)
      item.runCount++
      item.lastRunStatus = 'completed'
      return 'completed'
    }
    const cancel = input.action === 'cancel'
    item.status = cancel ? 'cancelled' : 'active'
    item.actions = cancel ? [] : ['run','cancel']
    item.nextRunAt = cancel ? undefined : stamp(60)
    return item.status
  }
  async inventory(key: string): Promise<Inventory> {
    const project = this.projects.find(p => p.id === key)
    if (!project) throw new Error('REPOSITORY_UNAVAILABLE')
    const synced = this.synced.has(key)
    return { writable: true, latestJob: { id: 'last', status: 'completed' },
      trees: [project.maintenanceBranch || 'main', 'feature/sidebar', 'task/4493'].map((branchName, i) => ({
        branchName, id: key + i, isMain: i === 0, state: 'active', availability: 'available', dirty: i === 2, managed: i === 2,
        headOid: i === 1 && synced ? 'e439a43' : ['a90b12e','889ef01','85211ce'][i], aheadOfMain: i * 2, behindMain: i === 1 && !synced ? 3 : 0
      })) }
  }
  async syncTree(_scope: string, input: SyncRequest) {
    const tree = (await this.inventory(input.repository)).trees.find(t => t.id === input.tree)
    if (!tree || syncRestriction(tree, true) || tree.headOid !== input.head || tree.branchName !== input.branch)
      throw new Error('WORKTREE_HEAD_CHANGED')
    this.synced.add(input.repository)
    return 'synced' as const
  }
  private version(n: number, text: string): Version {
    const contentHash = hash(text)
    this.texts.set(contentHash, text)
    return { version: n, contentHash, mimeType: 'text/plain', byteLength: Buffer.byteLength(text), createdAt: stamp(), isKept: false, approvalStatus: 'draft' }
  }
  async resources(query: string, filter: ResourceFilter, _cursor?: string | null, filters?: ResourceQuery) {
    const items = [...this.library.values()].filter(({ resource: r, versions }) =>
      (!filters?.projectId || r.projectId === filters.projectId) && (filter === 'all' || r.status === filter || (filter === 'kept' && versions.some(v => v.isKept))) &&
      [r.title, r.summary, r.projectName, r.sourceTitle].join(' ').toLowerCase().includes(query.toLowerCase()))
      .map(item => item.resource).sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!))
    return { items, canCreate: true, nextCursor: null }
  }
  async resource(key: string, pin?: Pin) {
    const data = this.library.get(key)
    if (!data) throw new Error('RESOURCE_NOT_FOUND')
    if (pin) {
      const selected = data.versions.find(v => v.version === pin.version)
      if (pin.id !== key || !selected || pin.referenceId || (pin.hash && selected.contentHash !== pin.hash))
        throw Error('REFERENCE_NOT_FOUND')
      return { ...data, versions: [selected] }
    }
    return data
  }
  async readVersion(pin: Pin, offset: number) {
    const data = await this.resource(pin.id)
    if (!pin.hash || offset !== 0 || !data.versions.some(v => v.version === pin.version && v.contentHash === pin.hash)) throw new Error('TARGET_CHANGED')
    return { text: this.texts.get(pin.hash)! }
  }
  async editResource(_scope: string, change: ResourceEdit) {
    const data = await this.resource(change.id)
    const item = data.resource
    if (item.revision !== change.expectedRevision) throw new Error('RESOURCE_REVISION_CONFLICT')
    if (change.action === 'metadata') {
      item.title = change.title
      item.summary = change.summary
    } else {
      const target = data.versions.find(v => v.version === change.version && v.contentHash === change.hash)
      if (!target) throw new Error('TARGET_CHANGED')
      if (change.action === 'publish') data.versions.unshift(this.version(++item.currentVersion, change.content))
      else target.isKept = change.action === 'keep'
    }
    item.revision++
    item.updatedAt = stamp()
    return data
  }
  async addResource(_scope: string, draft: ResourceDraft) {
    const known = this.drafts.get(draft.requestId)
    if (known) return this.resource(known)
    const project = this.projects.find(p => p.id === draft.projectId)
    if (!project) throw new Error('TARGET_CHANGED')
    const id = randomUUID()
    this.library.set(id, { resource: { id, title: draft.title, summary: draft.summary, status: 'draft', currentVersion: 1, revision: 1,
      updatedAt: stamp(), projectId: project.id, projectName: project.name, capabilities: ['read','metadata','keep','publish'] },
      versions: [this.version(1, draft.content)], versionsTruncated: false })
    this.drafts.set(draft.requestId, id)
    return this.resource(id)
  }
}
