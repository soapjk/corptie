import type { Management } from './management'
export type Theme = 'system' | 'light' | 'dark'
export type Host = { demo: boolean; name: string; scope: string; online: boolean; chat: boolean; tasks: boolean; automationDetails?: boolean; automationCreation?: boolean; resources?: boolean; worktrees?: boolean }
export type Boot = { host: Host; floating: string | null; platform: string; label?: { title: string; project: Project } }
export type Project = { id: string; name: string; maintenanceBranch?: string; icon?: string; updatedAt?: string }
export type Session = {
  id: string; title: string; projectId?: string | null; taskId?: string | null
  executionStatus?: string; updatedAt?: string; sessionKind?: string; branch?: string
  logicalSessionId?: string; parentLogicalSessionId?: string
}
export type SessionChange = { action: 'rename'; title: string } | { action: 'archive'; archived: boolean }
export type Files = { items: { title: string; version?: number }[]; next?: number }
export type Details = {
  summary?: string; directory?: string; branch?: string; role?: string; projectDescription?: string
  task?: { title: string; revision?: number; priority?: string; lifecycleState?: string; coordinationEnabled?: boolean }
  abilities?: Ability[]; files?: Files; schedules?: { name: string; next?: string }[]
  focus?: string[]; missing: string[]
}
export type Control = { id: string; name: string; description?: string; status?: string; nextRunAt?: string; sessionId?: string; worktreeCount?: number; availability?: string; logicalSessionId?: string; scheduleType?: string; expiresAt?: string; lastRunStatus?: string; updatedAt?: string; sourceType?: string; installationMode?: string }
export type Category = 'automations' | 'repositories' | 'agents' | 'skills'
export type Hit = { id: string; title: string; snippet: string; sessionId?: string | null; projectId?: string | null; resourceId: string; kind: string }
export type Choice = { id: string; name: string; available?: boolean }
export type Catalog = { providers: Choice[]; agents: Choice[]; models: Choice[]; defaultProviderId?: string; priorities: string[] }
export type Draft = { projectId: string | null; title: string; agentId: string; providerId: string; model?: string; priority?: string; requestId: string }
export type Option = { id: string; label: string; selected?: boolean }
export type Question = {
  id: string; header?: string; question: string; isOther?: boolean; isSecret?: boolean
  selectionMode?: 'multiple' | 'single'; required?: boolean
  options?: { label: string; description?: string }[] | null
}
export type Answers = Record<string, string[]>
export type Interaction = { questions: Question[]; canCancel?: boolean; selectedOptions?: Answers }
export type Mention = { targetType: 'project' | 'session' | 'skill' | 'mcp'; targetId: string; displayName: string }
export type Message = {
  id: string; type: string; text: string; turnId?: string; status?: string; createdAt?: string;
  presentationRole?: string; userMessageStatus?: string; options?: Option[];
  steps?: { text: string; status: string; reason?: string; condition?: string }[]
  plan?: { explanation?: string; stopReason?: string; revision?: number }
  tool?: { name: string; status: string; input?: string; result?: string }
  question?: Interaction; attachments?: string[]; audio?: { sampleCount: number }[]
  collaborationConfirmationStatus?: string; withdrawn?: boolean; queuedMessageTaskId?: string; queuePosition?: number
}
export type Page = { items: Message[]; before: string | null }
export type ModelField = 'model' | 'reasoningLevel' | 'serviceTier'
export type Selection = Partial<Record<ModelField, string>>
export type ModelChange = { field: ModelField; value: string; revision: string }
export type ModelSettings = {
  audioInput?: boolean
  revision: string
  current: Selection
  models: Choice[]
  levels: string[]
  tiers: Choice[]
  blocked: Partial<Record<ModelField, string>>
}
export type Actions = Selection & {
  send: boolean; stop: boolean; images: boolean; provider?: string; reason?: string
  composer?: boolean; configuring?: boolean
  mentions?: boolean; schedule?: boolean; audio?: boolean; cancelQueued?: boolean; collaboration?: boolean
}
export type Feed = Page & { sessionId: string; actions: Actions; active: string | null; error?: string; live: boolean }
export type Update = { sessionId: string; reset?: boolean; items: Message[]; removed: string[]; before?: string | null; actions: Actions; active: string | null; error?: string; live: boolean }
export type Ability = { id: string; name: string; kind: 'skill' | 'mcp'; disabled: boolean; available: boolean }
export type Usage = { context?: { usedTokens?: number; contextWindow?: number; usedPercent?: number }
  windows: { usedPercent: number; minutes?: number }[] }
export type Sandbox = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ImageDraft = { fileName: string; dataBase64: string }
export type MediaKind = 'preview' | 'image' | 'audio'
export type Media = { dataBase64: string; mime: string }
export type Command =
  | { op: 'send'; requestId: string; text: string; images: ImageDraft[]; mentions?: Mention[]
      schedule?: { runAt: string }; voice?: { model: string; dataBase64: string } }
  | { op: 'answer'; itemId: string; action: 'submit' | 'cancel'; answers: Answers }
  | { op: 'cancelQueued'; itemId: string }
  | { op: 'stop'; requestId: string; turnId: string }
  | { op: 'collaboration'; itemId: string; decision: 'confirm' | 'reject' }
  | { op: 'approval'; itemId: string; optionId: string }
export type Listing<T> = { items: T[]; nextCursor: string | null }
export type WindowAction = 'close' | 'minimize' | 'maximize' | 'pin'
export type Event =
  | { kind: 'feed'; value: Update; scope: string }
  | { kind: 'refresh' }
  | { kind: 'renamed'; id: string; title: string }
  | { kind: 'host'; host: Host }
  | { kind: 'theme'; theme: Theme }
export interface Desktop extends Management {
  copy(text: string): Promise<void>
  boot(): Promise<Boot>
  projects(cursor: string | null): Promise<Listing<Project>>
  sessions(cursor: string | null, archived?: boolean): Promise<Listing<Session>>
  search(q: string, cursor: string | null): Promise<Listing<Hit>>
  control(category: Category, cursor: string | null): Promise<Listing<Control>>
  cancelPair(): Promise<void>
  catalog(project: string | null, provider?: string): Promise<Catalog>
  create(input: Draft): Promise<string>
  subscribe(id: string): Promise<Feed>
  unsubscribe(id: string): Promise<void>
  history(id: string, anchor: string, around: boolean): Promise<Page>
  composer(id: string, change: ModelChange | null): Promise<ModelSettings>
  command(id: string, command: Command): Promise<void>
  changeSession(id: string, change: SessionChange): Promise<void>
  inspect(id: string): Promise<Details>
  files(id: string, offset: number): Promise<Files>
  usage(id: string): Promise<Usage>
  abilities(id: string): Promise<Ability[]>
  prepareVoice(id: string): Promise<string>
  initialPermissions(id: string, sandbox: Sandbox): Promise<void>
  media(id: string, itemId: string, kind: MediaKind, index: number): Promise<Media>
  receipt(id: string, requestId: string): Promise<string>
  quick(id: string): Promise<string[]>
  float(id: string, title: string, projectName: string, project: string): Promise<void>
  windowAction(action: WindowAction): Promise<boolean>
  pair(code: string): Promise<string>
  connect(): Promise<void>
  disconnect(): Promise<void>
  theme(value: Theme): Promise<void>
  onEvent(callback: (event: Event) => void): () => void
}
declare global { interface Window { desktop: Desktop } }
