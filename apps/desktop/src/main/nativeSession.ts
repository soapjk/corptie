import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { checkCloudUpdate, cloudOrigin } from './account'

const client = 'corptie-windows'
const redirect = 'corptie://oauth/callback'
const scope = 'openid profile email offline_access devices:read devices:write devices:manage connections:read connections:write'
const resource = cloudOrigin + '/v1'
const tokenPath = '/api/auth/oauth2/token'
const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
const random = () => randomBytes(32).toString('base64url')
const saved = z.strictObject({access:z.string().min(1), refresh:z.string().min(1), expires:z.number().positive()})
type Grant = z.infer<typeof saved>
const response = z.object({access_token:z.string().min(1), refresh_token:z.string().min(1).optional(),
  token_type:z.literal('DPoP'), expires_in:z.number().int().positive().max(3600)})
const terminal = z.object({error:z.literal('invalid_grant'), reason:z.enum(['GRANT_REVOKED','GRANT_EXPIRED','GRANT_MISSING'])})
type Storage = {
  read(): string | undefined
  write(value: string): void
  remove(): void
}

// Owned by the main process. No web session, keys or grants cross renderer IPC.
export class NativeSession {
  private grant?: Grant
  private renewing?: Promise<Grant>
  private generation = 0
  private nextCheck = 0
  constructor(private vault: Storage, private sign: (encodedClaims: string) => Promise<string>,
    private send: typeof fetch = fetch) {}

  hasSession() {
    if (!this.grant) {
      const data = this.vault.read()
      if (data) this.grant = saved.parse(JSON.parse(data))
    }
    return !!this.grant
  }
  clear() {
    this.generation++
    this.grant = undefined
    this.renewing = undefined
    this.vault.remove()
  }
  private proof(method: string, path: string, access?: string) {
    const target = new URL(path, cloudOrigin)
    if (target.origin !== cloudOrigin) throw Error('ACCOUNT_REJECTED')
    const claims = {htm:method, htu:cloudOrigin + target.pathname, jti:randomUUID(),
      iat:Math.floor(Date.now()/1000), ...(access && {ath:hash(access)})}
    return this.sign(Buffer.from(JSON.stringify(claims)).toString('base64url'))
  }
  private async token(fields: Record<string,string>, generation: number, previous?: Grant) {
    const proof = await this.proof('POST', tokenPath)
    if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
    const started = Date.now()
    const result = await this.send(cloudOrigin + tokenPath, {
      method:'POST', body:new URLSearchParams({client_id:client, resource, ...fields}),
      headers:{DPoP:proof, Accept:'application/json'}, credentials:'omit',
      redirect:'error', cache:'no-store', signal:AbortSignal.timeout(15000)
    })
    const body = await result.json()
    if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
    checkCloudUpdate(result.status, body)
    if (previous && result.status === 400 && terminal.safeParse(body).success) throw Error('ACCOUNT_EXPIRED')
    if (!result.ok) throw Error('ACCOUNT_OFFLINE')
    if (typeof body?.token_type === 'string' && body.token_type.toLowerCase() === 'bearer' && body.access_token)
      throw Error('UPDATE_CLOUD')
    const value = response.parse(body)
    const refresh = previous?.refresh ?? value.refresh_token
    if (!refresh || (previous && value.refresh_token)) throw Error('ACCOUNT_VERIFY')
    const next = {access:value.access_token, refresh, expires:started + value.expires_in * 1000}
    this.vault.write(JSON.stringify(next))
    this.grant = next
    return next
  }
  async email(address: string, init: RequestInit): Promise<Response> {
    if (new URL(address).origin !== cloudOrigin) throw Error('ACCOUNT_REJECTED')
    if (address !== cloudOrigin + '/api/auth/sign-in/email') return this.send(address, init)
    const generation = this.generation
    const verifier = random(), state = random()
    const params = new URLSearchParams({client_id:client, redirect_uri:redirect, response_type:'code',
      scope, resource, code_challenge:hash(verifier), code_challenge_method:'S256', state})
    const start = await this.send(cloudOrigin + '/api/auth/oauth2/authorize?' + params, {
      headers:{Accept:'application/json'}, credentials:'omit', redirect:'error', cache:'no-store', signal:init.signal
    })
    if (!start.ok) return start
    const page = new URL(z.object({url:z.string()}).parse(await start.json()).url, cloudOrigin)
    if (page.origin !== cloudOrigin || page.pathname !== '/auth/sign-in' || !page.searchParams.get('sig') ||
      [...page.searchParams.keys()].some(key => key !== 'ba_param' && page.searchParams.getAll(key).length !== 1) ||
      [...params].some(([name,value]) => page.searchParams.get(name) !== value)) throw Error('ACCOUNT_VERIFY')
    const reply = await this.send(address, {...init, credentials:'omit',
      body:JSON.stringify({...JSON.parse(String(init.body)), oauth_query:page.search.slice(1)})})
    if (!reply.ok) return reply
    const destination = z.object({redirect_uri:z.string().optional(), url:z.string().optional()}).parse(await reply.json())
    const callback = new URL(destination.redirect_uri ?? destination.url ?? '')
    const code = callback.searchParams.get('code')
    if (callback.href.split('?')[0] !== redirect || callback.hash || !code || callback.searchParams.has('error') ||
        callback.searchParams.get('state') !== state || callback.searchParams.getAll('state').length !== 1 ||
        callback.searchParams.getAll('code').length !== 1) throw Error('ACCOUNT_VERIFY')
    await this.token({grant_type:'authorization_code', code, code_verifier:verifier, redirect_uri:redirect}, generation)
    return Response.json({signedIn:true})
  }
  private valid(stale?: string) {
    const grant = this.grant
    if (!grant) throw Error('ACCOUNT_EXPIRED')
    if (this.renewing) return this.renewing
    const remaining = grant.expires - Date.now()
    if (grant.access !== stale && remaining > 300000 && remaining <= 3600000) return Promise.resolve(grant)
    const pending = this.token({grant_type:'refresh_token', refresh_token:grant.refresh}, this.generation, grant)
      .finally(() => { if (this.renewing === pending) this.renewing = undefined })
    this.renewing = pending
    return pending
  }
  onUse() {
    if (!this.grant || this.grant.expires - Date.now() > 300000 || this.nextCheck > Date.now()) return
    this.nextCheck = Date.now() + 30000
    void this.valid().catch(() => { /* Retain local state until an authenticated operation can report the failure. */ })
  }
  async headers(method: string, path: string, stale?: string) {
    const generation = this.generation
    const {access} = await this.valid(stale)
    const DPoP = await this.proof(method, path, access)
    if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
    return {Authorization:'DPoP ' + access, DPoP}
  }
  async request(path: string, method = 'GET', data?: object) {
    const generation = this.generation
    const call = async (stale?: string): Promise<Response> => {
      const headers = await this.headers(method, path, stale)
      const res = await this.send(cloudOrigin + path, {
        method, credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(15000),
        headers:{...headers, Accept:'application/json', Origin:cloudOrigin, ...(data && {'Content-Type':'application/json'})},
        body:data && JSON.stringify(data)
      })
      if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
      if (res.status === 401) {
        const code = (await res.json().catch(() => null))?.code
        if (code === 'GRANT_REVOKED' || code === 'GRANT_EXPIRED') throw Error('ACCOUNT_EXPIRED')
        if (!stale && code !== 'INVALID_DEVICE_PROOF') {
          const access = headers.Authorization.slice(5)
          if (code === 'ACCESS_EXPIRED' && method === 'GET') return call(access)
          await this.valid(access)
        }
        throw Error('ACCOUNT_OFFLINE')
      }
      return res
    }
    const res = await call()
    if ([400,409,426].includes(res.status)) checkCloudUpdate(res.status, await res.json().catch(() => null))
    if (res.status === 403) throw Error(method === 'GET' ? 'ACCOUNT_RESTRICTED' : 'ACCOUNT_WRITE_DENIED')
    if (!res.ok) throw Error(res.status >= 400 && res.status < 500 ? 'ACCOUNT_REJECTED' : 'ACCOUNT_OFFLINE')
    return res.json()
  }
}
