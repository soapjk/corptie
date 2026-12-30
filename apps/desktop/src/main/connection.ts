import { uiText } from '../bridge/locale'
import { X509Certificate } from 'node:crypto'
import { request, type RequestOptions } from 'node:https'
import { request as loopbackRequest, type IncomingMessage } from 'node:http'
import type { RelayClient, RelayResponse } from './relayClient'
import { isIP } from 'node:net'
import { z } from 'zod'
import WebSocket from 'ws'
import { localDeviceIcon } from '../../../backend/src/application/deviceIcon.mjs'

const token = z.string().regex(/^[\w-]{43}$/)
const identifier = z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/)
const invitation = z.object({
  type: z.literal('corptie-device-pairing'), version: z.union([z.literal(1), z.literal(2)]),
  address: z.string().max(512), pairingSecret: token, pairingId: z.uuid(), serverId: identifier,
  expiresAt: z.number(), certificate: z.string().optional()
})
const credential = z.object({ accessToken: token, refreshToken: token, accessExpiresAt: z.number(),
  deviceId: identifier, serverId: identifier })
type Credential = z.infer<typeof credential>

export function decodeInvite(code: string, now = Date.now()) {
  if (Buffer.byteLength(code) > 2048) throw new Error('INVALID_INVITATION')
  const invite = invitation.parse(JSON.parse(code))
  const url = new URL(invite.address)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (url.protocol !== 'https:' || url.password || url.username || url.search || url.hash || url.pathname !== '/'
    || /^(localhost\.?|0\.0\.0\.0|127\..*|::|::1|::ffff:.*)$/i.test(host) || (!isIP(host) && host.endsWith('.localhost'))
    || (invite.version === 2) !== (invite.certificate !== undefined)) throw new Error('INVALID_INVITATION')
  if (invite.expiresAt <= now || invite.expiresAt > now + 360000) throw new Error('PAIRING_EXPIRED')
  const tls: Pick<RequestOptions, 'ca' | 'checkServerIdentity'> = {}
  if (invite.version === 2) {
    const raw = Buffer.from(invite.certificate!, 'base64')
    if (!raw.length || raw.length > 1000) throw new Error('INVALID_CERTIFICATE')
    const cert = new X509Certificate(raw)
    tls.ca = cert.toString()
    // Only the exact certificate from the user's short-lived QR is trusted.
    tls.checkServerIdentity = (_, peer) => peer.raw.equals(raw) ? undefined : new Error('CERTIFICATE_CHANGED')
  }
  return { invite, origin: url.origin, tls }
}

export type Grant = { hostId: string; principalId?: string; name: string; deviceIcon?: string }
const directory = z.object({ schemaVersion: z.literal(1), gatewayId: identifier,
  hosts: z.array(z.object({ hostId: z.uuid(), name: z.string().max(512), scope: z.string().nullish(),
    deviceIcon: z.string().max(24).optional().catch(undefined), principalId: z.uuid().nullish() })) })

export function grants(input: unknown, gatewayId: string): Grant[] {
  const data = directory.parse(input)
  if (data.gatewayId !== gatewayId) throw new Error('IDENTITY_MISMATCH')
  const hosts = new Map<string, Grant>()
  for (const row of data.hosts) {
    const hostId = row.hostId.toLowerCase()
    if (hostId === gatewayId || hosts.has(hostId)) throw new Error('IDENTITY_MISMATCH')
    if (row.scope === 'workspace' ? !row.principalId : row.scope != null || row.principalId != null) continue
    hosts.set(hostId, { hostId, name: row.name.trim() || uiText('共享设备', "Shared device"), principalId: row.principalId?.toLowerCase(),
      ...(row.deviceIcon && { deviceIcon: row.deviceIcon }) })
  }
  return [...hosts.values()].sort((a,b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
}

export class Connection {
  private auth?: Credential
  private refreshing?: Promise<void>
  private readonly controller = new AbortController()
  constructor(readonly origin: string, private readonly tls: ReturnType<typeof decodeInvite>['tls'],
    private readonly relay?: { gateway: Connection; grant: Grant }) {}
  private desktop?: { serverId: string; token: string }
  private cloud?: RelayClient
  private cloudServer?: string
  static async fromCloud(origin: string, relay: RelayClient, registration: string) {
    const connection = new Connection(origin, {})
    connection.cloud = relay
    const identity = z.object({serverId:z.uuid(), deviceId:z.uuid(), cloudHostID:z.uuid()}).parse(await connection.call('me'))
    if (identity.cloudHostID.toLowerCase() !== registration.toLowerCase()) throw Error('IDENTITY_MISMATCH')
    connection.cloudServer = identity.serverId.toLowerCase()
    return connection
  }
  static local(port: number, serverId: string, secret: string) {
    const connection = new Connection('http://127.0.0.1:' + z.int().min(1).max(65535).parse(port), {})
    connection.desktop = { serverId: identifier.parse(serverId), token: token.parse(secret) }
    return connection
  }
  get local(): boolean { return !!this.desktop || !!this.relay?.gateway.desktop }
  get serverID() { return this.cloudServer ?? this.desktop?.serverId ?? this.auth?.serverId }
  get targetServerID() { return this.relay?.grant.hostId ?? this.serverID }
  async discover() {
    const id = this.serverID
    if (!id || this.relay) throw new Error('AUTH_REQUIRED')
    return grants(await this.call('hosts'), id)
  }
  workspace(grant: Grant) {
    if (this.relay || !(this.auth || this.desktop)) throw new Error('DENIED')
    return new Connection(this.origin, this.tls, { gateway: this, grant })
  }
  private get prefix() { return this.relay ? '/client/v1/hosts/' + this.relay.grant.hostId + '/api' : '' }
  private get principalHeader(): Record<string, string> {
    const principal = this.relay?.grant.principalId
    return { ...(this.local && { 'X-Corptie-Local-Client': 'desktop' }),
      ...(principal && { 'X-Corptie-Host-Principal': principal }) }
  }
  close() { this.controller.abort(); this.cloud?.close(); this.auth = this.desktop = undefined }
  private json(path: string, body?: unknown, access?: string) {
    return this.read(path, body, access, bytes => JSON.parse(bytes.toString('utf8')) as unknown)
  }
  async avatar(projectId: string) {
    return this.read('projects/' + encodeURIComponent(projectId) + '/avatar', undefined, await this.access(),
      (bytes, type) => {
        const mime = type.split(';')[0].trim().toLowerCase()
        if (!/^image\/(png|jpeg|webp|gif)$/.test(mime) || !bytes.length) throw new Error('INVALID_AVATAR')
        return { bytes, mime }
      }, true)
  }
  async messageFile(path: string) {
    return this.read(path, undefined, await this.access(), (bytes, type) =>
      ({ bytes, mime: type.split(';')[0].trim().toLowerCase() }), 'document')
  }
  async media(path: string, audio: boolean) {
    return this.read(path, undefined, await this.access(), (bytes, type) => {
      const mime = type.split(';')[0].trim().toLowerCase()
      if (!bytes.length || !(audio ? mime === 'audio/wav' : /^image\/(png|jpeg|webp|gif)$/.test(mime)))
        throw new Error('INVALID_MEDIA')
      return { mime, dataBase64: bytes.toString('base64') }
    }, audio ? 'audio' : 'image')
  }
  async uploadChunk(path: string, body: unknown) {
    return this.put(path, body)
  }
  async put(path: string, body: unknown) {
    return this.read(path, body, await this.access(), bytes => JSON.parse(bytes.toString('utf8')) as unknown, false, 'PUT')
  }
  async deleteUnreceived(session: string, message: string) {
    const path = 'sessions/' + encodeURIComponent(session) + '/messages/' + encodeURIComponent(message)
    return this.read(path, undefined, await this.access(), bytes => JSON.parse(bytes.toString('utf8')) as unknown, false, 'DELETE')
  }
  private read<T>(path: string, body: unknown, access: string | undefined,
    decode: (bytes: Buffer, type: string) => T, format: boolean | 'image' | 'audio' | 'document' = false, method?: 'PUT' | 'DELETE'): Promise<T> {
    if (this.relay && !this.relay.grant.principalId && (body !== undefined || !path.startsWith('projects?')))
      throw new Error('CAPABILITY_UNSUPPORTED')
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(path === 'worktrees/local' || path === 'desktop-ssh' || /^settings\/local\/(form|scan|preview|install|maintain|bot-options|bot-create)$/.test(path) ? 140000 : 20000)])
      const verb = method ?? (payload ? 'POST' : 'GET')
      const headers: Record<string,string> = { ...this.principalHeader, Accept: format === 'document' ? '*/*' : format === 'audio' ? 'audio/wav' : format ? 'image/png,image/jpeg,image/webp,image/gif' : 'application/json',
        ...(payload && { 'Content-Type': 'application/json' }),
        ...(this.cloud && path === 'me' && { 'x-corptie-route-info': '1' }),
        ...(access && { Authorization: 'Bearer ' + access }) }
      const receive = (res: IncomingMessage | RelayResponse) => {
        const parts: Buffer[] = []
        let size = 0
        res.on('data', (buf: Buffer) => {
          size += buf.length
          if (size > (format === 'audio' ? 2 : format === 'image' || format === 'document' ? 20 : format ? 8 : 10) * 1024 * 1024) res.destroy(new Error('RESPONSE_TOO_LARGE'))
          else parts.push(buf)
        })
        res.on('error', reject)
        res.on('end', () => {
          try {
            const bytes = Buffer.concat(parts)
            const status = res.statusCode ?? 500
            if (status < 200 || status >= 300) {
              const data = JSON.parse(bytes.toString('utf8'))
              if (status === 409 && data?.code === 'UPDATE_REQUIRED' &&
                ['client','host','gateway','backend','cloud'].includes(data.target)) {
                reject(new Error('UPDATE_' + data.target.toUpperCase()))
                return
              }
              reject(new Error(status === 401 ? 'AUTH_REQUIRED' : typeof data?.code === 'string'
                && /^[A-Z_]{3,60}$/.test(data.code) ? data.code : 'REQUEST_DENIED'))
            } else resolve(decode(bytes, res.headers['content-type'] ?? ''))
          } catch { reject(new Error('INVALID_RESPONSE')) }
        })
      }
      if (this.cloud) return this.cloud.request('/client/v1/' + path, verb, headers, payload, signal, receive, reject)
      const req = (this.local ? loopbackRequest : request)(this.origin + this.prefix + '/client/v1/' + path, {
        ...this.tls, agent: false, signal, method: verb,
        headers: { ...headers, ...(payload && { 'Content-Length': payload.length }) }
      }, receive)
      req.on('error', reject)
      req.end(payload)
    })
  }
  async claim(code: ReturnType<typeof decodeInvite>['invite']) {
    const result = z.object({ exchangeSecret: token }).parse(await this.json('pairing/claim', {
      pairingId: code.pairingId, pairingSecret: code.pairingSecret, name: 'Corptie Desktop',
      deviceIcon: await localDeviceIcon
    }))
    const { pairingId, serverId, expiresAt } = code
    return async () => {
      if (expiresAt <= Date.now()) throw new Error('PAIRING_EXPIRED')
      const grant = credential.parse(await this.json('pairing/exchange', { pairingId, exchangeSecret: result.exchangeSecret }))
      if (grant.serverId !== serverId) throw new Error('IDENTITY_MISMATCH')
      this.auth = grant
    }
  }
  private async access(): Promise<string> {
    if (this.controller.signal.aborted) throw new Error('TARGET_CHANGED')
    if (this.relay) return this.relay.gateway.access()
    if (this.cloud) return ""
    if (this.desktop) return this.desktop.token
    const old = this.auth
    if (!old || this.controller.signal.aborted) throw new Error('AUTH_REQUIRED')
    if (old.accessExpiresAt <= Date.now() + 45000) {
      this.refreshing ??= this.json('auth/refresh', { refreshToken: old.refreshToken }).then(value => {
        const next = credential.parse(value)
        if (old.deviceId !== next.deviceId || old.serverId !== next.serverId || this.controller.signal.aborted)
          throw new Error('AUTH_REQUIRED')
        this.auth = next
      }).finally(() => { this.refreshing = undefined })
      await this.refreshing
    }
    if (!this.auth) throw new Error('AUTH_REQUIRED')
    return this.auth.accessToken
  }
  async call(path: string, body?: unknown) {
    return this.json(path, body, await this.access())
  }
  // The event stream carries invalidations only. Existing authenticated list
  // requests remain the source of rows and of per-session authorization.
  async inventoryEvents(signal: AbortSignal, changed: (changes?: 'roles' | 'both') => void) {
    if (this.relay && !this.relay.grant.principalId) throw new Error('CAPABILITY_UNSUPPORTED')
    const authorization = 'Bearer ' + await this.access()
    return new Promise<void>((resolve, reject) => {
      const combined = AbortSignal.any([signal, this.controller.signal])
      const receive = (res: IncomingMessage | RelayResponse) => {
        res.on('error', reject)
        if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) {
          res.destroy()
          reject(new Error([401, 403].includes(res.statusCode ?? 0) ? 'AUTH_REQUIRED' : 'OFFLINE'))
          return
        }
        res.setEncoding('utf8')
        let buffer = ''
        res.on('data', (chunk: string) => {
          buffer += chunk
          let end: number
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end)
            buffer = buffer.slice(end + 1)
            if (!line.startsWith('data:')) continue
            try {
              const data = JSON.parse(line.slice(5))
              if (data?.schemaVersion !== 1) continue
              if (data.control === true) changed(data.inventory === true ? 'both' : 'roles')
              else if (data.inventory === true) changed()
            } catch { res.destroy(new Error('INVALID_RESPONSE')); return }
          }
          if (buffer.length > 256 * 1024) res.destroy(new Error('RESPONSE_TOO_LARGE'))
        })
        res.on('end', resolve)
      }
      if (this.cloud) return this.cloud.request('/client/v1/events', 'GET', {accept:'text/event-stream'}, undefined, combined, receive, reject)
      const req = (this.local ? loopbackRequest : request)(this.origin + this.prefix + '/client/v1/events', {
        ...this.tls, agent: false, signal: combined,
        headers: { ...this.principalHeader, Authorization: authorization, Accept: 'text/event-stream' }
      }, receive)
      req.on('error', reject)
      req.setTimeout(35000, () => req.destroy(new Error('OFFLINE')))
      req.end()
    })
  }
  async socket() {
    if (this.relay && !this.relay.grant.principalId) throw new Error('CAPABILITY_UNSUPPORTED')
    const authorization = 'Bearer ' + await this.access()
    if (this.controller.signal.aborted) throw new Error('TARGET_CHANGED')
    if (this.cloud) return this.cloud.socket()
    return new WebSocket(this.origin.replace(/^http/, 'ws') + (this.relay ? this.prefix + '/session-sync' : '/api/session-sync'), 'corptie.session.v1', {
      ...this.tls, headers: { authorization, ...this.principalHeader }, handshakeTimeout: 10000, maxPayload: 10 * 1024 * 1024,
      perMessageDeflate: false, followRedirects: false
    })
  }
}
