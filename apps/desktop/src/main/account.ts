import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Account, AccountAction, ProfileEdit } from '../bridge/account'

export const cloudOrigin = 'https://corptie.llmay.cn'

export function publicPicture(value: string) {
  if (!value || Buffer.byteLength(value) > 2048) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !!url.hostname
  } catch { return false }
}
const revision = z.uuid()
export const accountAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.enum(['restore','login']) }),
  z.strictObject({ op: z.literal('logout'), revision }),
  z.strictObject({ op: z.literal('revoke'), revision, id: z.uuid() }),
  z.strictObject({ op: z.literal('edit'), revision, edit: z.strictObject({
    name: z.string().trim().min(1).max(100).regex(/^[^\r\n\u2028\u2029]+$/),
    picture: z.string().trim().max(2048).refine(value => !value || publicPicture(value))
  }) })
])
const user = z.object({ id: z.string().trim().min(1), name: z.string().nullish(), email: z.string(),
  emailVerified: z.boolean().optional(), image: z.string().nullish() })
const session = z.object({ user }).nullable()
const device = z.object({ id: z.uuid(), kind: z.enum(['mac','mobile']), displayName: z.string(),
  deviceIcon: z.string().max(24).optional().catch(undefined),
  lastSeenAt: z.string(), revokedAt: z.string().nullable() })
const directory = z.object({ devices: z.array(device) })
type User = z.infer<typeof user>
function profile(value: User) {
  return { name: value.name ?? '', email: value.email, verified: !!value.emailVerified,
    picture: value.image && publicPicture(value.image) ? value.image : '' }
}

// Only the trusted main process supplies this transport. The web session is
// separate from LAN credentials and is never part of an Account projection.
export interface AccountTransport {
  hasSession(): Promise<boolean>
  signIn(): Promise<void>
  clear(): Promise<void>
  read(): Promise<unknown>
  devices(): Promise<unknown>
  edit(subject: string, edit: ProfileEdit): Promise<void>
  revoke(id: string, subject: string, label: string): Promise<unknown>
  signOut(): Promise<void>
}
export function sameSubject(result: unknown, id: string) {
  if (session.parse(result)?.user.id !== id) throw new Error('ACCOUNT_CHANGED')
}

export class AccountStore {
  private subject?: string
  private state: Account = { revision: randomUUID(), devices: [] }
  private busy = false
  constructor(private transport: AccountTransport) {}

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
      if (e instanceof Error && e.message === 'ACCOUNT_EXPIRED') return this.reset('expired')
      this.state.issue ??= revoked ? 'unconfirmed' : 'directory'
    }
    return this.state
  }
  async perform(input: AccountAction): Promise<Account> {
    if (this.busy) throw new Error('ACCOUNT_BUSY')
    if ('revision' in input && input.revision !== this.state.revision) throw new Error('ACCOUNT_CHANGED')
    this.busy = true
    try {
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
        if (!this.subject || !this.state.profile || this.state.issue === 'unconfirmed') throw new Error('ACCOUNT_CHANGED')
        if (session.parse(await this.transport.read())?.user.id !== this.subject) return await this.expire()
        if (input.op === 'edit') await this.transport.edit(this.subject, input.edit)
        else {
          const item = this.state.devices.find(row => row.id === input.id)
          if (!item) throw new Error('DEVICE_CHANGED')
          const result = z.object({ device }).safeParse(await this.transport.revoke(item.id, this.subject, item.displayName))
          if (!result.success || result.data.device.id !== input.id || !result.data.device.revokedAt)
            throw new Error('ACCOUNT_UNCONFIRMED')
        }
      }
      return await this.load(input.op === 'edit' ? input.edit : undefined, input.op === 'revoke' ? input.id : undefined)
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      if (code === 'ACCOUNT_EXPIRED') return this.reset('expired')
      if (code === 'ACCOUNT_RESTRICTED') return this.reset('restricted')
      if (['ACCOUNT_CHANGED','ACCOUNT_CANCELLED','ACCOUNT_REJECTED','ACCOUNT_VERIFY','DEVICE_CHANGED','RECENT_AUTHENTICATION_REQUIRED'].includes(code)) throw e
      if (input.op === 'edit' || input.op === 'revoke')
        return this.state = { ...this.state, issue: 'unconfirmed', devices: [] }
      return this.reset('offline')
    } finally { this.busy = false }
  }
}
