import { PreviewManagement } from './previewManagement'
import { randomUUID } from 'node:crypto'
import { checkChange, settingsFor } from './composer'
import type { Category, Command, Control, Draft, Feed, Media, MediaKind, Message, ModelChange, Selection, Session, Update, Sandbox, SessionChange } from '../bridge/api'
import { validAnswers } from '../bridge/answers'
import type { Source } from './host'

const projects = [
  { id: 'corptie', name: 'Corptie', icon: '/icon.png', maintenanceBranch: 'main', maintenanceBranchIsMain: true },
  { id: 'studio', name: '图标设计', maintenanceBranch: 'main', maintenanceBranchIsMain: true },
  { id: 'notes', name: '研究笔记', maintenanceBranch: 'draft', maintenanceBranchIsMain: false },
  { id: 'atlas', name: 'Atlas', maintenanceBranch: 'develop', maintenanceBranchIsMain: false }
]
const titles = [
  ['桌面工作台布局', '长会话滚动性能', '远程设备配对', '输入框交互细节', '整理发布说明', '分支与工作树'],
  ['应用图标方案', '深色外观适配'], ['访谈记录整理', '文献阅读清单'], ['地图标注工具', '离线资源索引']
]
const roles = [{ id: 'engineer', name: '开发工程师' }, { id: 'designer', name: '设计师' }]
const providers = [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude' }]
const demoModels = [
  { id: '演示模型', name: '演示模型', audioInput: true, reasoningLevels: ['low','medium','high'], defaultReasoningLevel: 'medium',
    serviceTiers: [{ id: 'priority', name: 'Fast' }] },
  { id: '轻量演示', name: '轻量演示', reasoningLevels: ['low','medium'], defaultReasoningLevel: 'low' }
]
const controls: Record<Category, Control[]> = {
  automations: [{ id: 'daily', name: '每日工作摘要', sessionId: 'corptie-0', status: 'active', description: '汇总昨天的会话和待办' },
    { id: 'review', name: '每周代码回顾', status: 'error', sessionId: 'corptie-5', description: '整理本周合并的分支' }],
  repositories: projects.map(w => ({ ...w, worktreeCount: 3 })),
  agents: roles.map((r, i) => ({ ...r, description: i ? '界面布局、交互设计和图标' : '项目开发、代码审查和测试' })),
  skills: [{ id: 'review', name: '代码审查', description: '检查改动范围、边界情况和回归风险' },
    { id: 'design', name: '界面检查', description: '核对布局、对比度与键盘交互' }]
}

function examples(s: Session): Message[] {
  if (s.id === 'corptie-1') {
    return Array.from({ length: 10000 }, (_, i) => ({
      id: 'long-' + i, type: i % 25 === 0 ? 'userMessage' : 'agentMessage',
      text: i === 9981 ? '长文本渲染与换行。'.repeat(2222) : '第 ' + (i + 1) + ' 条 · ' +
        (i % 25 === 0 ? '检查这一轮的滚动位置。' : '保持阅读位置，加载更早的历史后继续浏览。'.repeat(i % 4 + 1))
    }))
  }
  if (s.id === 'corptie-2') return [
    { id: 'a1', type: 'userMessage', text: '查看开发设备的工作目录。' },
    { id: 'a2', type: 'approval', text: '允许查看演示目录的文件列表吗？', status: 'pending',
      options: [{ id: 'allow', label: '允许一次' }, { id: 'deny', label: '拒绝' }] }
  ]
  if (s.id === 'corptie-3') return [
    { id: 'ux', type: 'userMessage', text: '中文输入时，按回车选词会直接发消息吗？' },
    { id: 'inspect', type: 'toolCall', text: '检查输入法选词和消息发送的按键顺序', status: 'completed',
      tool: { name: '检查输入事件', status: 'completed', input: 'Enter · 组合输入', result: '选词期间保留草稿' } },
    { id: 'example', type: 'agentMessage', text: '不会。选词时会保留草稿，确认输入后再按回车才发送。\n\n```ts\nif (event.isComposing) return\n```' },
    { id: 'questions', type: 'userInput', text: '', status: 'pending', question: { canCancel: true, questions: [
      { id: 'device', question: '先在哪个平台验证？', options: [{ label: 'macOS' }, { label: 'Windows' }], isOther: true },
      { id: 'scenes', question: '还想检查哪些场景？', selectionMode: 'multiple', required: false,
        options: [{ label: '粘贴图片' }, { label: '多行草稿' }] }
    ] } }
  ]
  if (s.id !== 'corptie-0') return [
    { id: 'sample', type: 'userMessage', text: '一起梳理一下「' + s.title + '」的工作。' },
    { id: 'intro', type: 'agentMessage', text: '先确定目标和完成条件，再列出需要验证的关键场景。你想先看哪一部分？' }
  ]
  return [
    { id: 'intro', type: 'userMessage', text: '切换会话后，怎么回到刚才读到的那条消息？' },
    { id: 'progress', type: 'executionChecklist', text: '整理工作台布局', status: 'completed', steps: [
      { text: '核对项目和会话之间的选择关系', status: 'completed' },
      { text: '为各个会话保留独立的阅读位置', status: 'completed' },
      { text: '检查窄窗口和悬浮窗下的布局', status: 'completed' }] },
    { id: 'tool', type: 'toolCall', text: '检查分栏尺寸和停靠行为', status: 'completed',
      tool: { name: '检查布局', status: 'completed', input: '主窗口与会话悬浮窗', result: '阅读位置按会话保存，两个窗口共用消息流。' } },
    { id: 'summary', type: 'agentMessage', text: '再点一次左侧的会话标题就可以了。每个会话都会单独记住阅读位置。\n\n### 找回之前的消息\n\n- 展开「项目」下的 **Corptie**，选中会话。\n- 还记得消息内容时，可以按 **⌘ K** 或 **Ctrl K** 搜索关键词，直接跳到原文。\n- 想看后续回复时，点击「返回最新会话」。', presentationRole: 'final_answer' }
  ]
}
export class Preview implements Source {
  host = { name: '本地演示', scope: randomUUID(), demo: true, online: true, tasks: true, chat: true, resources: true, automationDetails: true, automationCreation: true, worktrees: true }
  management = new PreviewManagement(projects, controls.automations)
  private all: Session[] = projects.flatMap((w, i) => titles[i].map((title, j) => ({
    id: w.id + '-' + j, title, projectId: w.id, workerSessionId: `session:${w.id}-${j}`, logicalSessionId: `session:${w.id}-${j}`,
    branch: 'task/' + (4493 - i * 20 - j),
    executionStatus: !i && j === 2 ? 'waiting' : 'idle',
    updatedAt: new Date(Date.now() - (j * j * 23 + 2) * 60000).toISOString()
  })))
  private logs = new Map<string, Message[]>()
  private timers = new Map<string, NodeJS.Timeout>()
  private selections = new Map<string, Selection>()
  private archive = new Set<string>()
  private created = new Set<string>()
  private mediaStore = new Map<string, Media>()
  private receipts = new Map<string, string>()
  constructor(private stress = false) {
    this.all.push({ id: 'chat', title: '随手记', projectId: null, roleId: roles[0].id, sessionKind: 'assistantChat' },
      { id: 'discussion', title: '项目讨论', projectId: 'corptie', sessionKind: 'projectChat' })
    if (stress) this.all.push({ id: 'stress', title: '离线性能回放', projectId: 'corptie', parentLogicalSessionId: 'session:corptie-1' })
  }
  private rows(key: string) {
    const session = this.all.find(s => s.id === key)
    if (!session) throw new Error('SESSION_NOT_FOUND')
    if (!this.logs.has(key)) this.logs.set(key, examples(key === 'stress' ? { ...session, id: 'corptie-1' } : session))
    return this.logs.get(key)!
  }
  async projects() { return { items: projects, nextCursor: null } }
  async sessions(_cursor: string | null = null, archived = false) {
    return { items: this.all.filter(s => this.archive.has(s.id) === archived), nextCursor: null }
  }
  async control(category: Category) { return { items: category === 'automations' ? this.management.list() : controls[category], nextCursor: null } }
  async search(q: string) {
    const query = q.toLowerCase()
    const projectMatches = projects.filter(p => p.name.toLowerCase().includes(query))
      .map(p => ({ id: p.id, kind: 'project', projectId: p.id, resourceId: p.id, title: p.name, snippet: '项目' }))
    const matches = this.all.filter(s => !this.archive.has(s.id)).flatMap(s => {
      const message = this.rows(s.id).find(row => row.text.toLowerCase().includes(query))
      return message || s.title.toLowerCase().includes(query) ? [{
        id: s.id, kind: message ? 'message' : 'session', sessionId: s.id, resourceId: message?.id ?? s.id,
        projectId: s.projectId, title: s.title, snippet: message?.text.slice(0, 100) ?? ''
      }] : []
    })
    return { items: [...projectMatches, ...matches], nextCursor: null }
  }
  async catalog() {
    return { agents: roles, providers, models: demoModels.map(({ id, name }) => ({ id, name })), priorities: ['normal','high'] }
  }
  async create(draft: Draft) {
    const key = 'session:' + randomUUID()
    this.all.unshift({ id: key, logicalSessionId: key, workerSessionId: draft.projectId ? key : undefined,
      title: draft.title, roleId: draft.agentId, sessionKind: draft.projectId ? 'worker' : 'assistantChat', updatedAt: new Date().toISOString(), projectId: draft.projectId })
    if (draft.model) this.selections.set(key, { model: draft.model })
    this.created.add(key)
    this.logs.set(key, [])
    return key
  }
  async changeSession(id: string, change: SessionChange) {
    const row = this.all.find(s => s.id === id)
    if (!row || row.sessionKind === 'projectChat') throw new Error('TARGET_CHANGED')
    if (change.action === 'rename') row.title = change.title
    else if (!row.projectId || this.timers.has(id)) throw new Error('CAPABILITY_UNSUPPORTED')
    else if (change.archived) this.archive.add(id)
    else this.archive.delete(id)
  }
  async inspect(id: string) {
    const row = this.all.find(s => s.id === id)
    if (!row) throw new Error('TARGET_CHANGED')
    return { branch: row.branch, role: roles[0].name, abilities: await this.abilities(id), missing: [],
      task: row.workerSessionId ? { title: row.title, revision: 2, priority: 'medium', coordinationEnabled: false } : undefined,
      files: await this.files(id, 0), schedules: this.management.list().filter(a => a.sessionId === id && a.status === 'active').map(a => ({ name: a.name })) }
  }
  async files(id: string, _offset: number) {
    return { items: id === 'corptie-0' ? [{ title: '会话阅读位置与分栏交互', version: 1 }] : [] }
  }
  async initialPermissions(id: string, _sandbox: Sandbox) {
    if (!this.created.delete(id) || this.rows(id).length) throw new Error('TARGET_CHANGED')
  }
  async usage(id: string) {
    const usedTokens = 1200 + this.rows(id).length * 32
    return { context: { usedTokens, contextWindow: 128000, usedPercent: Math.min(100, usedTokens / 1280) },
      windows: [{ usedPercent: 18, minutes: 300 }, { usedPercent: 36, minutes: 10080 }] }
  }
  async abilities(_id: string) {
    return controls.skills.map(s => ({ id: s.id, name: s.name, kind: 'skill' as const, available: true, disabled: false }))
  }
  async receipt(_key: string, request: string) { return this.receipts.get(request) ?? 'unknown' }
  async quick() { return ['继续', '开始开发', '给我一个完整方案'] }
  private window(key: string, anchor?: string, around = false) {
    const rows = this.rows(key)
    const end = anchor ? rows.findIndex(m => m.id === anchor) : rows.length
    if (end < 0) throw new Error('ANCHOR_NOT_FOUND')
    const start = this.stress && key === 'stress' ? 0 : Math.max(0, end - (around ? 15 : 40))
    return { items: rows.slice(start, around ? end + 16 : end), before: start ? rows[start].id : null }
  }
  async history(key: string, anchor: string, around: boolean) { return this.window(key, anchor, around) }
  open(key: string, emit: (update: Update) => void) {
    const rows = this.rows(key)
    let active: string | null = null
    const settings = () => {
      const current = this.selections.get(key)
      const permission = { available: !active, reason: active ? 'SESSION_BUSY' : null }
      return settingsFor(key, { schemaVersion: 1, sessionId: key, currentModel: current?.model ?? demoModels[0].id,
        currentReasoningLevel: current?.reasoningLevel, currentServiceTier: current?.serviceTier, models: demoModels,
        switchModel: permission, switchReasoning: permission, switchServiceTier: permission })
    }
    let choice = settings().current
    const info = () => ({ sessionId: key, active, live: true, actions: { send: !active, stop: !!active, images: true,
      composer: true, mentions: true, audio: true, cancelQueued: true, collaboration: true, provider: '本地演示', ...choice } })
    const snapshot = (): Feed => ({ ...this.window(key), ...info() })
    const change = (...items: Message[]) => emit({ ...info(), items, removed: [] })
    const end = () => { clearInterval(this.timers.get(key)); this.timers.delete(key); active = null }
    return {
      start: async () => snapshot(), snapshot, close: end,
      media: async (id: string, item: string, kind: MediaKind, index: number) => {
        const media = this.mediaStore.get(JSON.stringify([id, item, kind === 'audio', index]))
        if (id !== key || !media) throw new Error('IMAGE_NOT_AVAILABLE')
        return media
      },
      composer: async (id: string, input: ModelChange | null) => {
        if (id !== key) throw new Error('TARGET_CHANGED')
        if (!input) return settings()
        checkChange(settings(), input)
        this.selections.set(key, input.field === 'model' ? { model: input.value } : { ...choice, [input.field]: input.value })
        const next = settings()
        choice = next.current
        change()
        return next
      },
      command: async (_: string, cmd: Command) => {
        if (cmd.op === 'answer') {
          const row = rows.find(m => m.id === cmd.itemId)
          if (row?.status !== 'pending' || !row.question || (cmd.action === 'cancel'
            ? !row.question.canCancel : !validAnswers(row.question, cmd.answers))) throw new Error('TARGET_CHANGED')
          row.status = cmd.action === 'cancel' ? 'cancelled' : 'submitted'
          row.question.selectedOptions = Object.fromEntries(row.question.questions.filter(q => !q.isSecret).map(q =>
            [q.id, q.options?.filter(o => cmd.answers[q.id]?.includes(o.label)).map(o => o.label) ?? []]))
          change(row)
          return
        }
        if (cmd.op === 'cancelQueued' || cmd.op === 'collaboration') throw new Error('TARGET_CHANGED')
        if (cmd.op === 'approval') {
          const m = rows.find(row => row.id === cmd.itemId)
          if (!m || m.status !== 'pending' || !m.options?.some(o => o.id === cmd.optionId)) throw new Error('TARGET_CHANGED')
          m.status = 'submitted'
          m.options = m.options?.map(o => ({ ...o, selected: o.id === cmd.optionId }))
          change(m)
          return
        }
        if (cmd.op === 'stop') {
          if (cmd.turnId !== active) throw new Error('TARGET_CHANGED')
          end()
          const m = rows.at(-1)!
          m.status = 'stopped'
          change(m)
          return
        }
        if (cmd.schedule) throw new Error('CAPABILITY_UNSUPPORTED')
        if (cmd.voice && (!settings().audioInput || cmd.voice.model !== choice.model)) throw new Error('CONFIGURATION_CHANGED')
        if (this.receipts.has(cmd.requestId)) return
        if (active) throw new Error('BUSY')
        this.receipts.set(cmd.requestId, 'accepted')
        active = randomUUID()
        const input: Message = { id: cmd.requestId, type: 'userMessage', text: cmd.text, attachments: cmd.images.map(i => i.fileName) }
        const keep = (audio: boolean, i: number, media: Media) => {
          this.mediaStore.set(JSON.stringify([key, input.id, audio, i]), media)
          while (this.mediaStore.size > 8) this.mediaStore.delete(this.mediaStore.keys().next().value!)
        }
        cmd.images.forEach(({ dataBase64 }, i) => keep(false, i, { dataBase64, mime: dataBase64.startsWith('/9j') ?
          'image/jpeg' : dataBase64.startsWith('R0lG') ? 'image/gif' : dataBase64.startsWith('UklG') ? 'image/webp' : 'image/png' }))
        if (cmd.voice) {
          keep(true, 0, { mime: 'audio/wav', dataBase64: cmd.voice.dataBase64 })
          input.audio = [{ sampleCount: (Buffer.byteLength(cmd.voice.dataBase64, 'base64') - 44) / 2 }]
        }
        const response: Message = { id: active, type: 'agentMessage', text: '', status: 'running' }
        rows.push(input, response)
        change(input, response)
        const content = key === 'stress' ? '增量'.repeat(200) : '这是本地演示回复。你可以尝试停止输出、上翻查看历史，或者打开悬浮窗同步阅读。\n\n要接收真实模型的回复，请在「设置 → 连接设备」中导入 Mac 的配对二维码。'
        this.timers.set(key, setInterval(() => {
          response.text = content.slice(0, response.text.length + 2)
          if (response.text === content) { response.status = 'completed'; end() }
          change(response)
        }, key === 'stress' ? 50 : 55))
      }
    }
  }
  close() { for (const t of this.timers.values()) clearInterval(t); this.timers.clear() }
}
