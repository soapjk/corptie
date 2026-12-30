import { uiText } from './locale'
import type { Control, Listing } from './api'

export type Run = { runId: string; status: string; triggerKind?: string; scheduledFor?: string; startedAt?: string; completedAt?: string }
export type AutomationAction = 'run' | 'resume' | 'cancel'
export type Automation = Control & {
  resourceVersion: number; logicalSessionId: string; actions: AutomationAction[]
  nextRunCursor?: string; timezone?: string; missedPolicy?: string; canEdit?: boolean; canTakeover?: boolean
  runAt?: string; intervalSeconds?: number; runCount: number; runs: Run[]
}
export type TimingChange = { name:string; timezone:string; runAt:string; intervalSeconds?:number; expiresAt:string | null; misfirePolicy:'fireOnce'|'skip'|'catchUp' }
export type AutomationRequest = {
  edit?: TimingChange
  id: string; logicalSessionId: string; expectedResourceVersion: number; action: AutomationAction | 'edit' | 'takeover'; confirmed: true
}
export type Tree = {
  id: string; branchName?: string; headOid?: string; isMain: boolean; maintenance?: boolean; managed?: boolean
  availability: string; state: string; dirty?: boolean; aheadOfMain?: number; behindMain?: number; pendingIntegration?: boolean
}
export type Inventory = { trees: Tree[]; latestJob?: { id: string; status: string }; writable: boolean }
export type SyncRequest = { repository: string; tree: string; branch: string; head: string; confirmed: true }
export type ResourceFilter = 'all' | 'draft' | 'approved' | 'delivered' | 'kept'
export type Resource = {
  id: string; title: string; summary?: string; projectId?: string; projectName?: string; sourceSessionId?: string
  sourceTitle?: string; updatedAt?: string; status: string; revision: number; currentVersion: number; capabilities: string[]
}
export type Version = {
  version: number; contentHash?: string; byteLength: number; mimeType: string; approvalStatus?: string; createdAt?: string; isKept: boolean
}
export type ResourceDetail = { resource: Resource; versions: Version[]; versionsTruncated: boolean; nextBeforeVersion?:number }
export type Pin = { id: string; version: number; hash?: string; referenceId?: string }
export type ResourceQuery = { projectId?: string; sort?: 'updated' | 'created' | 'name' }
export function artifactPin(href: string): Pin | undefined {
  const parts = /^(artifact:[A-Za-z0-9:_-]{1,503})\?([^#\s]+)$/.exec(href)
  if (!parts) return
  const params = new URLSearchParams(parts[2])
  for (const key of params.keys()) {
    if (!['version','hash','referenceId'].includes(key) || params.getAll(key).length !== 1) return
  }
  const value = params.get('version') ?? ''
  const version = Number(value)
  const hash = params.get('hash')
  const referenceId = params.get('referenceId')
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(version) ||
    (hash !== null && !/^[a-f0-9]{64}$/.test(hash)) ||
    (referenceId !== null && !/^[A-Za-z0-9:_-]{1,512}$/.test(referenceId))) return
  return { id: parts[1], version, ...(hash && { hash }), ...(referenceId && { referenceId }) }
}
export type ResourceEdit = { id: string; expectedRevision: number } & (
  { action: 'metadata'; title: string; summary: string } |
  { action: 'keep' | 'unkeep'; version: number; hash?: string } |
  { action: 'publish'; version: number; hash?: string; content: string }
)
export type ResourceDraft = { projectId: string; title: string; summary: string; content: string; requestId: string }
export type Schedule = { name?:string; timezone?:string; missedPolicy?:'skip'|'coalesce_once'; sessionId: string; text: string; requestId: string; runAt: string; intervalSeconds?: number; expiresAt?: string }
export type Health = { localCollaboration?:boolean; localWorkspaceRecovery?:boolean; automationOptions?:boolean; resourceNameSort?:boolean; projectDiscussion?: boolean; projectCreation?: boolean; projectManagement?: boolean; projectDeletion?: boolean; sessionCleanup?: boolean; controlWrite?: boolean; operationNotifications?: boolean;  automationCreation: boolean; controls: boolean; automationDetails: boolean; worktrees: boolean; resources: boolean; chat: boolean; tasks: boolean }
export type Engine = { id: string; name: string; enabled: boolean; current: boolean; effective: boolean; controlled: boolean }
export type UsagePeriod = 1 | 7 | 30
export type UsageReading = {
  providerId: string; turns: number; measured: number; total: number | null; input: number | null; output: number | null
  cacheRead: number | null; cacheWrite: number | null; thought: number | null
}
export type UsageReport = {
  days: UsagePeriod; asOfMs: number; sinceMs: number; timeZone: string; status: 'ready' | 'rangeTooLarge'
  buckets: { startMs: number; label: string; engines: UsageReading[] }[]
}
export interface Management {
  tokenUsage(days: UsagePeriod, scope: string): Promise<UsageReport>
  engines(scope: string): Promise<Engine[]>
  schedule(scope: string, input: Schedule): Promise<void>
  automation(id: string, beforeRun?:string): Promise<Automation>
  automationAction(scope: string, input: AutomationRequest): Promise<string>
  inventory(id: string): Promise<Inventory>
  syncTree(scope: string, input: SyncRequest): Promise<'synced' | 'current'>
  resources(query: string, status: ResourceFilter, cursor: string | null, filters?: ResourceQuery): Promise<Listing<Resource> & { canCreate: boolean }>
  resource(id: string, pin?: Pin, beforeVersion?:number): Promise<ResourceDetail>
  readVersion(pin: Pin, offset: number, readId: string): Promise<{ text: string; next?: number }>
  editResource(scope: string, change: ResourceEdit): Promise<ResourceDetail>
  addResource(scope: string, draft: ResourceDraft): Promise<ResourceDetail>
  health(): Promise<Health>
}

export function usageSummary(rows: UsageReading[]) {
  const turns = rows.reduce((a, row) => a + row.turns, 0)
  const measured = rows.reduce((a, row) => a + row.measured, 0)
  const reported = rows.filter(row => row.measured > 0)
  function sum(key: 'total' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'thought') {
    if (!reported.length || reported.some(row => row[key] === null)) return null
    return reported.reduce((a, row) => a + row[key]!, 0)
  }
  const coverage = !turns ? uiText('无记录', "No records") : !measured ? uiText('未回报逐轮用量 · ', "Per-turn usage missing · ") + turns + uiText(' 轮', " turns")
    : uiText('已统计 ', "Recorded ") + measured + ' / ' + turns + uiText(' 轮', " turns")
  return { total: sum('total'), turns, measured, coverage, partial: measured > 0 && measured < turns, sum }
}

export function syncRestriction(tree: Tree, writable: boolean) {
  if (!writable) return uiText('当前设备仅可查看', "Read only on this device")
  if (tree.isMain || tree.maintenance) return uiText('维护分支', "Maintenance branch")
  if (tree.managed) return uiText('请在所属任务中同步', "Sync in the owning task")
  if (tree.availability !== 'available' || !tree.headOid || !tree.branchName) return uiText('分支状态不可用', "Branch status unavailable")
  if (tree.dirty !== false) return tree.dirty ? uiText('请先提交本地改动', "Commit local changes first") : uiText('工作区状态未知', "Workspace state unknown")
  if (tree.behindMain === 0) return uiText('已是最新', "Up to date")
  return ''
}
export function previewImage(v: Version) {
  return ['image/png','image/jpeg','image/webp','image/gif'].includes(v.mimeType) &&
    v.byteLength > 0 && v.byteLength <= 8 * 1024 * 1024 && !!v.contentHash && /^[0-9a-f]{64}$/.test(v.contentHash)
}
export function isText(mime: string) {
  return /^(text\/|application\/(json|xml|yaml|toml|javascript)\b)/i.test(mime)
}

export const previewURL = 'corptie-ui://preview/'
export const previewByteLimit = 2 * 1024 * 1024
const openableFiles = new Map<string, string[]>([
  ['application/pdf', ['pdf']],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', ['docx']],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ['xlsx']],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', ['pptx']],
  ['text/plain', ['txt', 'md']], ['text/markdown', ['md', 'markdown']], ['text/csv', ['csv']],
  ['application/json', ['json']], ['image/png', ['png']], ['image/jpeg', ['jpg', 'jpeg']],
  ['image/gif', ['gif']], ['image/webp', ['webp']], ['image/heic', ['heic']]
])

export function documentSuffixes(mime: string) {
  return openableFiles.get(mime.split(';', 1)[0]!.trim().toLowerCase())
}

export function isHTML(mime: string) {
  return mime.split(';', 1)[0].trim().toLowerCase() === 'text/html'
}

// Assemble only a complete immutable version. Offsets are UTF-8 bytes.
export async function readHTML(version: Version, read: (offset: number) => ReturnType<Management['readVersion']>,
  isCurrent: () => boolean) {
  if (!isHTML(version.mimeType) || version.byteLength <= 0 || version.byteLength > previewByteLimit) throw new Error('RESOURCE_INPUT_INVALID')
  const bytes = new Uint8Array(version.byteLength)
  const encoder = new TextEncoder()
  let offset = 0
  for (let page = 0; page < 32 && isCurrent(); page++) {
    const { text, next } = await read(offset)
    if (!isCurrent() || !text) break
    const chunk = encoder.encodeInto(text, bytes.subarray(offset))
    offset += chunk.written
    if (chunk.read !== text.length || next !== (offset === bytes.length ? undefined : offset)) break
    if (next !== undefined) continue
    if (version.contentHash) {
      const hash = await crypto.subtle.digest('SHA-256', bytes)
      if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') !== version.contentHash) break
    }
    return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), next: undefined }
  }
  throw new Error('HTML_PREVIEW_INCOMPLETE')
}
