import type { RootAction, RootState } from './dataRoot'
import type { CompletionSound, SoundChoice } from './sounds'
import type { Account, AccountAction, LogoutImpact } from './account'
import type { Directory, Selection as DeviceSelection } from './devices'
import type { AbilityChange, PreferenceAction, PreferenceReply } from '../main/preferences'
import type { Management } from './management'
export type Theme = 'system' | 'light' | 'dark'
export type Host = {
  desktopSsh?: boolean; localDelivery?: boolean; resourceNameSort?: boolean; localCollaboration?: boolean; localWorkspaceRecovery?: boolean; automationOptions?: boolean; projectDiscussion?: boolean; projectManagement?: boolean; projectCreation?: boolean
  projectDeletion?: boolean; sessionCleanup?: boolean; inspectorWrite?: boolean; controlWrite?: boolean; operationNotifications?: boolean
  local?: boolean; demo: boolean; name: string; scope: string; deviceIcon?: string; online: boolean; chat: boolean; tasks: boolean; search?: boolean; readOnly?: boolean; controls?: boolean; messages?: boolean; automationDetails?: boolean; automationCreation?: boolean; resources?: boolean; worktrees?: boolean }
export type Boot = { assistant?:boolean; compact?:boolean; pinned?:boolean; runtime?: { baseline?: boolean; buildId?:string; version: string; mode: 'windows-host' | 'preview' | 'paired' }; host: Host; floating: string | null; platform: string; label?: { title: string; project: Project } }
export type TitleDevice = { id: string; name: string; icon?: string }
export type Project = { id: string; name: string; device?: TitleDevice; canCreate?: boolean; maintenanceBranch?: string; maintenanceBranchIsMain?: boolean; icon?: string; updatedAt?: string }
export type Session = {
  pinned?: boolean
  sortAt?: string
  id: string; title: string; projectId?: string | null; workerSessionId?: string | null
  roleId?: string
  unreadThrough?: number; unread?: boolean; scheduled?: number; paused?: boolean; device?: TitleDevice; summary?: string; summaryOnly?: boolean; deletionStatus?: string; executionStatus?: string; updatedAt?: string; sessionKind?: string; branch?: string
  logicalSessionId?: string; parentLogicalSessionId?: string; sessionPurpose?: string; shadowOwnerSessionId?: string
}
export type SessionChange = { action: 'rename'; title: string } | { action: 'archive'; archived: boolean }
export type FolderRequest = { path: string; binding?: string; cursor?: string }
export type FolderPage = { binding: string; entries: { name: string; directory: boolean }[]; nextCursor: string | null }
export type SessionFile = { source: 'workspace'; binding: string; path: string } | { source: 'message'; itemId: string; path: string }
export type FileResult = { status: 'opened' | 'saved' | 'openFailed' | 'canceled' } | { status: 'text'; content: string }
export type Files = { items: { title: string; version?: number; pin?: import('./management').Pin }[]; next?: number }
export type Details = {
  summary?: string; directory?: string; branch?: string; role?: string; projectDescription?: string
  task?: { title: string; revision?: number; lifecycleState?: string; coordinationEnabled?: boolean }
  abilities?: Ability[]; abilityVersion?: number; files?: Files; schedules?: { name: string; next?: string }[]
  focus?: string[]; missing: string[]
}
export type Control = { avatarReference?:string; id: string; name: string; description?: string; status?: string; nextRunAt?: string; sessionId?: string; worktreeCount?: number; availability?: string; logicalSessionId?: string; scheduleType?: string; expiresAt?: string; lastRunStatus?: string; updatedAt?: string; sourceType?: string; installationMode?: string }
export type Category = 'automations' | 'repositories' | 'agents' | 'skills'
export type Hit = { id: string; title: string; snippet: string; sessionId?: string | null; projectId?: string | null; resourceId: string; kind: string }
export type Choice = { avatarReference?:string; id: string; name: string; available?: boolean; supportsPermissions?: boolean }
export type Catalog = { taskHierarchyCapabilities?: {version:1;maxDepth:number;createChild:boolean}; defaultRoleId: string | null; providers: Choice[]; agents: Choice[]; models: Choice[]; defaultProviderId?: string }
export type Draft = { parentLogicalSessionId?:string; discussion?: true; projectId: string | null; title: string; agentId: string; providerId: string; model?: string; sandbox?: Sandbox; requestId: string }
export type Option = { id: string; label: string; selected?: boolean }
export type Question = {
  id: string; header?: string; question: string; isOther?: boolean; isSecret?: boolean
  selectionMode?: 'multiple' | 'single'; required?: boolean
  options?: { label: string; description?: string }[] | null
}
export type Answers = Record<string, string[]>
export type Interaction = { questions: Question[]; canCancel?: boolean; selectedOptions?: Answers }
export type Mention = { targetType: 'project' | 'session' | 'skill' | 'mcp'; targetId: string; displayName: string }
import type { Card, RecordReply, RecordRequest, RecordState } from './interaction'
export type Message = {
  interaction?: Card
  id: string; type: string; text: string; turnId?: string; status?: string; createdAt?: string;
  presentationRole?: string; userMessageStatus?: string; options?: Option[];
  steps?: { text: string; status: string; reason?: string; condition?: string }[]
  plan?: { explanation?: string; stopReason?: string; revision?: number }
  turnStatus?: string
  durationMs?: number
  executionTurn?: { turnId: string; status: string; startedAt?: string; endedAt?: string }
  tool?: { name: string; status: string; input?: string; result?: string; durationMs?: number; exitCode?: number }
  question?: Interaction; attachments?: string[]; audio?: { sampleCount: number }[]
  collaborationConfirmationStatus?: string; withdrawn?: boolean; withdrawalAvailable?: boolean; deletionAvailable?: boolean; queuedMessageOperationId?: string; queuePosition?: number
}
const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
  'workspaceWrite', 'toolCall', 'toolExecution', 'toolResult'])
export function isActivity(row: Message) {
  if (row.withdrawn || row.question || row.options?.length || row.steps || row.attachments?.length || row.audio?.length
      || row.interaction || row.presentationRole === 'final_answer' || row.presentationRole === 'collaboration_confirmation') return false
  if (row.type === 'agentMessage') return row.presentationRole === 'commentary'
  return toolTypes.has(row.type) || row.type === 'reasoning' || row.type === 'contextCompaction'
}

export function isStreamingStatus(status: Message['status']) {
  return status === 'inProgress' || status === 'streaming' || status === 'running'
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
  permissions?: boolean; workspaceHistory?: boolean; withdraw?: boolean; deleteUnreceived?: boolean; changeRoute?: number
  send: boolean; stop: boolean; images: boolean; provider?: string; reason?: string
  composer?: boolean; configuring?: boolean
  mentions?: boolean; schedule?: boolean; audio?: boolean; cancelQueued?: boolean; collaboration?: boolean
}
export type Feed = Page & { sessionId: string; actions: Actions; active: string | null; error?: string; live: boolean }
export type Update = { interactionState?: RecordState; sessionId: string; reset?: boolean; items: Message[]; removed: string[]; before?: string | null; actions: Actions; active: string | null; error?: string; live: boolean }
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
export type WindowAction = 'close' | 'minimize' | 'maximize' | 'pin' | 'dock' | 'compact' | 'expand'
export type Event =
  | { kind:'navigate'; tab:'console'|'settings'|'worktrees'; session?:string; collaboration?:true }
  | { kind: 'cloudSharingChanged' }
  | { kind: 'feed'; value: Update; scope: string }
  | { kind: 'directoryChanged' }
  | { kind:'authorizationRemoved'; scope:string }
  | { kind: 'floatingChanged'; id: string; open: boolean }
  | { kind: 'inventoryChanged'; scope: string; changes?: 'roles' | 'both' }
  | { kind: 'compact'; active:boolean; pinned:boolean }
  | { kind: 'availability'; online: boolean }
  | { kind: 'renamed'; id: string; title: string }
  | { kind: 'host'; host: Host }
  | { kind: 'theme'; theme: Theme }
export type LoginState = { enabled: boolean; pending: boolean; canImport:boolean; canRename:boolean; revision:string; accounts: {
  alias:string; canDelete:boolean; listingOnly:boolean; sessions:number; loginRequired:boolean
  id: string; name: string; ready: boolean; current: boolean; canLogin: boolean
}[] }
export type ShareScope = 'workspace' | 'directory'
export type Sharing = { update?: 'client' | 'cloud'; connected?: boolean; enabled: boolean; roots: string[]; unavailable?: boolean }

// Client calls must supply the grant before raw identifiers. The resolved
// management client already belongs to a single authenticated transport.
type ManagementRead = 'automation' | 'inventory' | 'resources' | 'resource' | 'readVersion' | 'health'
type ScopedManagement = Omit<Management, ManagementRead> & {
  [K in ManagementRead]: (scope: string, ...args: Parameters<Management[K]>) => ReturnType<Management[K]>
}
export interface Desktop extends ScopedManagement {
  engineSetup(input:import('./engineSetup').EngineSetup):Promise<import('./engineSetup').SetupOutcome>
  codex(action: 'account' | 'login' | 'select' | 'cancelLogin', accountId?: string): Promise<LoginState>
  sharing(scope: ShareScope | 'cloud', action: 'status' | 'enable' | 'disable'): Promise<Sharing | null>
  invitation(scope: 'directory'): Promise<{ code: string; expires: number }>
  windowsUpdate(input:import('../main/windowsUpdate').UpdateInput):Promise<import('../main/windowsUpdate').UpdateState>
  language(value?:import('./locale').UiLanguage):Promise<import('./locale').UiLanguage>
  ssh(scope:string,input:import('../main/desktopSsh').SshRequest):Promise<import('../main/desktopSsh').SshReply>
  preferences(scope: string, input: PreferenceAction): Promise<PreferenceReply>
  changeAbility(key: string, input: AbilityChange): Promise<{ resourceVersion: number; abilities: Ability[] }>
  localProject(name: string,requestId:string,scope:string): Promise<import('../main/projectActions').DirectoryResult | null>
  projectDirectory(input:import('../main/projectActions').DirectoryOperation,scope:string):Promise<import('../main/projectActions').DirectoryResult>
  resourceImage(scope:string, pin:import('./management').Pin): Promise<string>
  exportVersion(scope: string, id: string, version: number, revision: number, intent: 'save' | 'open', pin?: import('./management').Pin):
    Promise<'canceled' | 'saved' | 'opened' | 'openFailed'>
  dataRoot(input:RootAction):Promise<RootState>
  openAssistant(): Promise<void>
  snip(): Promise<void>
  copy(text: string): Promise<void>
  mute(id:string, next?:boolean):Promise<boolean>
  completionSound(id:string,change?:{sound:CompletionSound;preview:boolean}):Promise<SoundChoice>
  behavior(value?:import('../main/desktopEvents').Behavior): Promise<{ value:import('../main/desktopEvents').Behavior; tray:boolean; supported:boolean; shortcutRegistered:boolean }>
  boot(): Promise<Boot>
  baseline(): Promise<import('../main/windowsBaseline').BaselineSnapshot>
  accountPicture(revision: string): Promise<string>
  account(action: AccountAction): Promise<Account>
  logoutImpact(): Promise<LogoutImpact>
  directory(scope: string, refresh: boolean): Promise<Directory>
  selectDevices(scope: string, selection: DeviceSelection): Promise<Directory>
  projectAction(project:string,input:import('../main/projectActions').ProjectOperation,scope:string):Promise<import('../main/projectActions').ProjectResult>
  projects(cursor: string | null, scope?: string): Promise<Listing<Project>>
  sessions(cursor: string | null, archived?: boolean, scope?: string): Promise<Listing<Session>>
  search(q: string, cursor: string | null, scope: string): Promise<Listing<Hit>>
  control(scope: string, category: Category, cursor: string | null): Promise<Listing<Control>>
  cancelPair(): Promise<void>
  discussionCatalog(project: string, scope: string): Promise<Catalog>
  catalog(project: string | null, provider: string | undefined, scope: string): Promise<Catalog>
  create(input: Draft, scope: string): Promise<{ sessionId: string; created: boolean }>
  acknowledge(id: string, through: number): Promise<void>
  subscribe(id: string): Promise<Feed>
  draftState(id: string, present: boolean): Promise<void>
  unsubscribe(id: string): Promise<void>
  history(id: string, anchor: string, around: boolean): Promise<Page>
  composer(id: string, change: ModelChange | null): Promise<ModelSettings>
  recordInteraction(id:string, request:RecordRequest): Promise<RecordReply>
  command(id: string, command: Command): Promise<void>
  repository(scope:string, repository:string, operation:import('../main/repository').RepositoryOperation): Promise<import('../main/repository').RepositoryResult>
  collaboration(input:import('../main/collaboration').CollaborationOperation,scope:string):Promise<import('../main/collaboration').CollaborationResult>
  messageAction(id:string,input:import('../main/messageActions').MessageOperation):Promise<import('../main/messageActions').MessageResult>
  contextAction(id:string,input:import('../main/contextActions').ContextOperation):Promise<import('../main/contextActions').ContextResult>
  sessionAction(id: string, action: import('../main/sessionOperations').SessionOperation): Promise<import('../main/sessionOperations').SessionResult>
  changeSession(id: string, change: SessionChange): Promise<void>
  inspect(id: string): Promise<Details>
  folder(id: string, input: FolderRequest): Promise<FolderPage>
  sessionFile(id: string, input: SessionFile): Promise<FileResult>
  files(id: string, offset: number): Promise<Files>
  usage(id: string): Promise<Usage>
  abilities(id: string): Promise<Ability[]>
  prepareVoice(id: string): Promise<string>
  media(id: string, itemId: string, kind: MediaKind, index: number): Promise<Media>
  receipt(id: string, requestId: string): Promise<string>
  quick(id: string): Promise<string[]>
  floatingState(id: string, action: 'read' | 'close'): Promise<boolean>
  float(id: string, title: string, project: Pick<Project, 'id' | 'name' | 'maintenanceBranch' | 'maintenanceBranchIsMain'>): Promise<void>
  windowAction(action: WindowAction): Promise<boolean>
  pair(): Promise<string | null>
  connect(): Promise<void>
  disconnect(): Promise<void>
  disconnectDevice(scope:string): Promise<void>
  theme(value: Theme): Promise<void>
  onEvent(callback: (event: Event) => void): () => void
}
declare global { interface Window { desktop: Desktop } }
