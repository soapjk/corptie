import { X509Certificate } from 'node:crypto'
import { request, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { z } from 'zod'
import WebSocket from 'ws'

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

export class Connection {
  private auth?: Credential
  private refreshing?: Promise<void>
  private readonly controller = new AbortController()
  constructor(readonly origin: string, private readonly tls: ReturnType<typeof decodeInvite>['tls']) {}
  close() { this.controller.abort(); this.auth = undefined }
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
  async media(path: string, audio: boolean) {
    return this.read(path, undefined, await this.access(), (bytes, type) => {
      const mime = type.split(';')[0].trim().toLowerCase()
      if (!bytes.length || !(audio ? mime === 'audio/wav' : /^image\/(png|jpeg|webp|gif)$/.test(mime)))
        throw new Error('INVALID_MEDIA')
      return { mime, dataBase64: bytes.toString('base64') }
    }, audio ? 'audio' : 'image')
  }
  async uploadChunk(path: string, body: unknown) {
    return this.read(path, body, await this.access(), bytes => JSON.parse(bytes.toString('utf8')) as unknown, false, 'PUT')
  }
  private read<T>(path: string, body: unknown, access: string | undefined,
    decode: (bytes: Buffer, type: string) => T, format: boolean | 'image' | 'audio' = false, method?: 'PUT'): Promise<T> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    return new Promise((resolve, reject) => {
      const req = request(this.origin + '/client/v1/' + path, {
        ...this.tls, agent: false,
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(20000)]),
        method: method ?? (payload ? 'POST' : 'GET'),
        headers: { Accept: format === 'audio' ? 'audio/wav' : format ? 'image/png,image/jpeg,image/webp,image/gif' : 'application/json',
          ...(payload && { 'Content-Type': 'application/json', 'Content-Length': payload.length }),
          ...(access && { Authorization: 'Bearer ' + access }) }
      }, res => {
        const parts: Buffer[] = []
        let size = 0
        res.on('data', (buf: Buffer) => {
          size += buf.length
          if (size > (format === 'audio' ? 2 : format === 'image' ? 20 : format ? 8 : 10) * 1024 * 1024) res.destroy(new Error('RESPONSE_TOO_LARGE'))
          else parts.push(buf)
        })
        res.on('error', reject)
        res.on('end', () => {
          try {
            const bytes = Buffer.concat(parts)
            const status = res.statusCode ?? 500
            if (status < 200 || status >= 300) {
              const data = JSON.parse(bytes.toString('utf8'))
              reject(new Error(status === 401 ? 'AUTH_REQUIRED' : typeof data?.code === 'string'
                && /^[A-Z_]{3,60}$/.test(data.code) ? data.code : 'REQUEST_DENIED'))
            } else resolve(decode(bytes, res.headers['content-type'] ?? ''))
          } catch { reject(new Error('INVALID_RESPONSE')) }
        })
      })
      req.on('error', reject)
      req.end(payload)
    })
  }
  async claim(code: ReturnType<typeof decodeInvite>['invite']) {
    const result = z.object({ exchangeSecret: token }).parse(await this.json('pairing/claim', {
      pairingId: code.pairingId, pairingSecret: code.pairingSecret, name: 'Corptie Desktop'
    }))
    const { pairingId, serverId, expiresAt } = code
    return async () => {
      if (expiresAt <= Date.now()) throw new Error('PAIRING_EXPIRED')
      const grant = credential.parse(await this.json('pairing/exchange', { pairingId, exchangeSecret: result.exchangeSecret }))
      if (grant.serverId !== serverId) throw new Error('IDENTITY_MISMATCH')
      this.auth = grant
    }
  }
  private async access() {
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
  async socket() {
    const authorization = 'Bearer ' + await this.access()
    return new WebSocket(this.origin.replace('https:', 'wss:') + '/api/session-sync', 'corptie.session.v1', {
      ...this.tls, headers: { authorization }, handshakeTimeout: 10000, maxPayload: 10 * 1024 * 1024,
      perMessageDeflate: false, followRedirects: false
    })
  }
}
