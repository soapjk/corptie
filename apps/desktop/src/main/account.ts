import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Account, AccountAction, LogoutImpact, ProfileEdit } from '../bridge/account'
import { scopeOf } from '../bridge/devices'

export const cloudOrigin = 'https://corptie.llmay.cn'

export function cloudUpdateIssue(error: unknown) {
  if (!(error instanceof Error)) return
  if (error.message === 'UPDATE_CLOUD') return 'updateCloud' as const
  if (error.message === 'UPDATE_CLIENT') return 'updateClient' as const
}

export function checkCloudUpdate(status: number, body: unknown) {
  if (![400,409,426].includes(status)) return
  const issue = z.object({ code:z.literal('UPDATE_REQUIRED'), target:z.enum(['client','cloud']) }).safeParse(body)
  if (issue.success) throw Error(issue.data.target === 'cloud' ? 'UPDATE_CLOUD' : 'UPDATE_CLIENT')
}

export function publicPicture(value: string) {
  if (!value || Buffer.byteLength(value) > 2048) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !!url.hostname
  } catch { return false }
}
export function thumbnail(value: string) {
  return value.length <= 60023 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(value) &&
    Buffer.from(value.slice(23), 'base64').subarray(-2).equals(Buffer.from([255,217]))
}
const revision = z.uuid()
export const accountAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.enum(['restore','login']) }),
  z.strictObject({ op: z.literal('recover'), revision }),
  z.strictObject({ op: z.literal('logout'), revision, draftRevision: z.hash('sha256') }),
  z.strictObject({ op: z.literal('revoke'), revision, id: z.uuid() }),
  z.strictObject({ op: z.literal('edit'), revision, edit: z.strictObject({
    name: z.string().trim().min(1).refine(v => [...v].length <= 100 && !/[\p{Cc}\u2028\u2029]/u.test(v)),
    picture: z.string().trim().max(60023).refine(value => !value || publicPicture(value) || thumbnail(value))
  }) })
])
const user = z.object({ id: z.string().trim().min(1), name: z.string().nullish(), email: z.string(),
  emailVerified: z.boolean().optional(), createdAt: z.string().optional(), image: z.string().nullish() })
const session = z.object({ user }).nullable()
export const relayAccess = z.object({ host:z.string().optional(), client:z.array(z.string()).optional() }).optional()
const device = z.object({ id: z.uuid(), kind: z.string(), relay:relayAccess, displayName: z.string(),
  deviceIcon: z.string().max(24).optional().catch(undefined),
  formFactor: z.string().optional(), createdAt: z.string().optional(), lastSeenAt: z.string(), revokedAt: z.string().nullable() })
const directory = z.object({ devices: z.array(device) })
type User = z.infer<typeof user>
function profile(value: User) {
  return { name: value.name ?? '', email: value.email, verified: value.emailVerified, createdAt: value.createdAt,
    picture: value.image && (publicPicture(value.image) || thumbnail(value.image)) ? value.image : '' }
}

// Presence may change while the same account grant remains valid.
export function authorizedAccountHosts<T extends {
  id:string; accountId:string; revokedAt:string | null; relay?:z.infer<typeof relayAccess>
}>(devices: T[], owner: string, id: string) {
  const current = devices.find(d => d.id === id && d.accountId === owner && !d.revokedAt)
  if (!current?.relay?.host) throw Error('ACCOUNT_EXPIRED')
  return devices.filter(d => d.accountId === owner && d.id !== id && !d.revokedAt &&
    d.relay?.host && current.relay?.client?.includes(d.relay.host))
}

// The same session can have unsent content in multiple windows. Include
// suspended and filtered-out Cloud scopes, but never local or LAN drafts.
export function cloudDraftImpact(windows: ReadonlyMap<number, { drafts: ReadonlySet<string> }>,
  isCloud: (scope: string) => boolean): LogoutImpact {
  const keys: string[] = []
  for (const [reader, {drafts}] of windows)
    for (const key of drafts) if (isCloud(scopeOf(key))) keys.push(reader + '/' + key)
  return { affected: keys.length, draftRevision: createHash('sha256').update(JSON.stringify(keys.sort())).digest('hex') }
}

// Only the trusted main process supplies this transport. The device login is
// separate from LAN credentials and is never part of an Account projection.
export interface AccountTransport {
  hasSession(): Promise<boolean>
  signIn(): Promise<void>
  clear(): Promise<void>
  read(): Promise<unknown>
  devices(): Promise<unknown>
  recover?(): Promise<void>
  edit(subject: string, edit: ProfileEdit, changed: boolean): Promise<ProfileEdit | void>
  revoke(id: string): Promise<unknown>
  logoutImpact(): LogoutImpact
  signOut(): Promise<void>
}

export class AccountStore {
  private subject?: string
  private state: Account = { revision: randomUUID(), devices: [] }
  private busy = false
  constructor(private transport: AccountTransport) {}

  get accountID() { return this.subject }
  picture(owner: string) {
    return owner === this.state.revision ? this.state.profile?.picture : undefined
  }
  private reset(issue?: Account['issue']) {
    this.subject = undefined
    return this.state = { revision: randomUUID(), devices: [], issue }
  }
  private async expire() {
    try { await this.transport.clear() } catch { return this.reset('clear') }
    return this.reset('expired')
  }
  private async load(expect?: ProfileEdit, revoked?: string) {
    const result = session.parse(await this.transport.read())
    if (!result) return this.reset('expired')
    const value = result.user
    if (this.subject && this.subject !== value.id) return await this.expire()
    const data = profile(value)
    this.subject = value.id
    this.state = { revision: randomUUID(), profile: data, devices: [] }
    if (expect && (data.name !== expect.name || data.picture !== expect.picture)) this.state.issue = 'unconfirmed'
    try {
      const list = directory.parse(await this.transport.devices())
      this.state.devices = list.devices.filter(row => !row.revokedAt).map(({ revokedAt, ...item }) => item)
      if (revoked && this.state.devices.some(row => row.id === revoked)) this.state.issue = 'unconfirmed'
    } catch (e) {
      if (cloudUpdateIssue(e)) throw e
      if (e instanceof Error && e.message === 'ACCOUNT_EXPIRED') return this.reset('expired')
      this.state.issue ??= revoked ? 'unconfirmed' : 'directory'
    }
    return this.state
  }
  async perform(input: AccountAction): Promise<Account> {
    if (this.busy) throw new Error('ACCOUNT_BUSY')
    if ('revision' in input && input.revision !== this.state.revision) throw new Error('ACCOUNT_CHANGED')
    if (input.op === 'logout' && this.transport.logoutImpact().draftRevision !== input.draftRevision)
      throw new Error('CLOUD_DRAFTS_CHANGED')
    this.busy = true
    try {
      let confirmed: ProfileEdit | undefined
      if (input.op === 'recover') {
        if (!this.state.profile || !this.transport.recover) throw new Error('ACCOUNT_VERIFY')
        await this.transport.recover()
        return this.state
      }
      if (input.op === 'logout') {
        let issue: Account['issue']
        try { await this.transport.signOut() } catch { issue = 'logout' }
        try { await this.transport.clear() } catch { issue = 'clear' }
        return this.reset(issue)
      }
      if (input.op === 'login') {
        if (this.subject) throw new Error('ACCOUNT_CHANGED')
        await this.transport.clear()
        await this.transport.signIn()
      }
      if (input.op === 'restore' && !await this.transport.hasSession()) {
        return this.reset(this.subject ? 'expired' : undefined)
      }
      if (input.op === 'revoke' || input.op === 'edit') {
        if (!this.subject || !this.state.profile || this.state.issue === 'unconfirmed' || this.state.issue === 'offline') throw new Error('ACCOUNT_CHANGED')
        if (session.parse(await this.transport.read())?.user.id !== this.subject) return await this.expire()
        if (input.op === 'edit') {
          const changed = input.edit.picture !== this.state.profile.picture
          if (changed && input.edit.picture && !thumbnail(input.edit.picture)) throw new Error('ACCOUNT_REJECTED')
          confirmed = await this.transport.edit(this.subject, input.edit, changed) || input.edit
        } else {
          const item = this.state.devices.find(row => row.id === input.id)
          if (!item) throw new Error('DEVICE_CHANGED')
          const result = z.object({ device }).safeParse(await this.transport.revoke(item.id))
          if (!result.success || result.data.device.id !== input.id || !result.data.device.revokedAt)
            throw new Error('ACCOUNT_UNCONFIRMED')
        }
      }
      return await this.load(confirmed, input.op === 'revoke' ? input.id : undefined)
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      const issue = cloudUpdateIssue(e)
      if (issue) return this.state = {...this.state, issue}
      if (code === 'ACCOUNT_EXPIRED') return this.reset('expired')
      if (code === 'ACCOUNT_RESTRICTED') return this.reset('restricted')
      if (['ACCOUNT_CHANGED','ACCOUNT_CANCELLED','ACCOUNT_REJECTED','ACCOUNT_VERIFY','DEVICE_CHANGED','ACCOUNT_WRITE_DENIED'].includes(code)) throw e
      if (input.op === 'edit' || input.op === 'revoke')
        return this.state = { ...this.state, issue: 'unconfirmed', devices: [] }
      if (this.subject && this.state.profile && input.op === 'restore' && !(e instanceof z.ZodError)) {
        return this.state = { ...this.state, revision: randomUUID(), issue: 'offline' }
      }
      return this.reset('offline')
    } finally { this.busy = false }
  }
}
