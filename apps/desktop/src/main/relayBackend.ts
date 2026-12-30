import { request, type ClientRequest } from 'node:http'
import WebSocket from 'ws'
import { z } from 'zod'

export type LocalEndpoint = {port: number; token: string}
const chunkBytes = 16 * 1024
const message = z.object({
  kind: z.enum(['request','chunk','cancel','syncOpen','syncData','syncClose']),
  id: z.uuid(), body: z.string().max(22000).optional(), final: z.boolean().optional(),
  method: z.enum(['GET','POST','PUT','DELETE']).optional(), path: z.string().max(8192).optional(),
  headers: z.record(z.string(), z.string()).optional()
})
type Packet = z.infer<typeof message>
const requestHeaders = new Set(['accept','content-type','if-none-match','if-match','last-event-id',
  'x-corptie-request-id','x-corptie-detail-capabilities','x-corptie-route-info','range','if-range'])
const responseHeaders = new Set(['content-type','content-length','content-encoding','content-range','accept-ranges',
  'etag','cache-control','x-corptie-revision','x-corptie-image-variant'])
type Upload = { start: Packet; limit: number; bytes: number; parts: Buffer[] }
type Stream = { socket: WebSocket; ready: boolean; bytes: number; parts: Buffer[]; queued: string[] }

// One authenticated connection. No URLs, credentials, proxy destinations or device
// enrollment calls are taken from the peer. The backend applies workspacePath too.
export class RelayBackend {
  private requests = new Map<string, ClientRequest>()
  private streams = new Map<string, Stream>()
  private uploads = new Map<string, Upload>()
  private closed = false
  private readonly headers: Record<string, string>
  constructor(private local: LocalEndpoint, peer: string, private send: (payload: Buffer) => void, private onUse?: () => void) {
    this.headers = {authorization: 'Bearer ' + local.token, 'x-corptie-relay-cloud-device-id': z.uuid().parse(peer)}
  }
  private emit(fields: object) {
    if (!this.closed) this.send(Buffer.from(JSON.stringify(fields)))
  }
  close() {
    this.closed = true
    for (const call of this.requests.values()) call.destroy()
    for (const stream of this.streams.values()) stream.socket.terminate()
    this.requests.clear()
    this.streams.clear()
    this.uploads.clear()
  }
  accept(payload: Buffer) {
    if (this.closed) return
    const m = message.parse(JSON.parse(payload.toString()))
    if (m.kind === 'request' || m.kind === 'syncOpen') this.onUse?.()
    const {id, kind} = m
    if (kind === 'cancel') {
      this.uploads.delete(id)
      this.requests.get(id)?.destroy()
      this.requests.delete(id)
      return
    }
    if (kind === 'syncClose') {
      this.streams.get(id)?.socket.terminate()
      this.streams.delete(id)
      return
    }
    if (kind === 'chunk' || kind === 'syncData') {
      const part = Buffer.from(m.body ?? '', 'base64')
      if (!part.length || part.length > chunkBytes || m.final === undefined) throw Error('INVALID_CHUNK')
      if (kind === 'syncData') return this.syncData(id, part, m.final)
      const upload = this.uploads.get(id)
      if (!upload || (upload.bytes += part.length) > upload.limit) throw Error('INVALID_UPLOAD')
      upload.parts.push(part)
      if (m.final) {
        this.uploads.delete(id)
        this.forward(upload.start, Buffer.concat(upload.parts))
      }
      return
    }
    if (this.requests.has(id) || this.streams.has(id) || this.uploads.has(id) ||
        this.requests.size + this.uploads.size + this.streams.size >= 128) throw Error('INVALID_REQUEST_ID')
    if (kind === 'syncOpen') return this.open(id)
    if (!m.method || !m.path || !/^\/client\/(?:v1\/|v2\/events(?:\?|$))/.test(m.path) ||
        /[\\#\x00-\x20]/.test(m.path) || /^\/client\/v1\/(?:hosts|host-grants|cloud|pairing|devices|auth)(?:[/?]|$)/.test(m.path)
        || new URL(m.path, 'http://127.0.0.1').pathname !== m.path.split('?')[0] ||
        m.final === undefined || m.body !== undefined) throw Error('INVALID_REQUEST')
    if (m.final) this.forward(m)
    else {
      if (this.uploads.size >= 3) throw Error('UPLOAD_LIMIT')
      const media = m.method === 'POST' && /^\/client\/v1\/(?:chats\/create|projects\/[^/]+\/worker-sessions)$/.test(m.path)
      this.uploads.set(id, {start: m, bytes: 0, limit: (media ? 29 : 8) * 1024 * 1024, parts: []})
    }
  }
  private forward(m: Packet, data?: Buffer) {
    const id = m.id
    const headers = {...this.headers}
    for (const [name, value] of Object.entries(m.headers ?? {})) {
      if (requestHeaders.has(name.toLowerCase())) headers[name.toLowerCase()] = value
    }
    if (data) headers['content-length'] = String(data.length)
    const call = request({hostname: '127.0.0.1', port: this.local.port, method: m.method, path: m.path, headers})
    this.requests.set(id, call)
    let started = false
    const finish = (failed: boolean) => {
      if (this.requests.get(id) !== call) return
      this.requests.delete(id)
      if (failed && started) {
        // Never present an interrupted response as a successful final chunk.
        this.send(Buffer.alloc(0))
        return
      }
      if (failed) this.emit({kind:'response', id, status:502, headers:{'content-type':'application/json'}})
      this.emit({kind:'chunk', id, final:true,
        body: failed ? Buffer.from('{"code":"LOCAL_BACKEND_UNAVAILABLE"}').toString('base64') : ''})
    }
    call.on('error', () => finish(true))
    call.once('response', response => {
      if (this.requests.get(id) !== call) { response.destroy(); return }
      started = true
      const headers = Object.fromEntries(Object.entries(response.headers).filter(([key, value]) =>
        responseHeaders.has(key) && typeof value === 'string'))
      this.emit({kind:'response', id, status:response.statusCode, headers})
      response.on('data', (data: Buffer) => {
        if (this.requests.get(id) === call) this.chunk(id, data, 'chunk')
      })
      response.on('end', () => finish(false))
      response.on('error', () => finish(true))
    })
    call.end(data)
  }
  private chunk(id: string, data: Buffer, kind: 'chunk' | 'syncData') {
    for (let offset = 0; offset < data.length; offset += chunkBytes) {
      this.emit({kind, id, body:data.subarray(offset, offset + chunkBytes).toString('base64'),
        final:kind === 'syncData' && offset + chunkBytes >= data.length})
    }
  }
  private open(id: string) {
    if (this.streams.size >= 8) throw Error('STREAM_LIMIT')
    const socket = new WebSocket('ws://127.0.0.1:' + this.local.port + '/api/session-sync', 'corptie.session.v1',
      {headers:this.headers, perMessageDeflate:false, maxPayload:8 * 1024 * 1024, handshakeTimeout:10000})
    const stream: Stream = {socket, ready:false, bytes:0, parts:[], queued:[]}
    this.streams.set(id, stream)
    socket.once('open', () => {
      stream.ready = true
      for (const text of stream.queued) socket.send(text)
      stream.queued = []
    })
    socket.on('message', data => {
      if (this.streams.get(id) === stream) this.chunk(id, Buffer.from(data.toString()), 'syncData')
    })
    socket.on('error', () => socket.terminate())
    let unsupported = false
    socket.once('unexpected-response', (_, response) => {
      unsupported = response.statusCode === 426
      response.destroy()
      socket.terminate()
    })
    socket.once('close', (_, reason) => {
      if (this.streams.get(id) !== stream) return
      this.streams.delete(id)
      if (unsupported || reason.toString() === 'PROTOCOL_UNSUPPORTED') this.emit({kind:'syncClose',id,status:426})
      else this.emit({kind:'syncClose',id})
    })
  }
  private syncData(id: string, part: Buffer, final: boolean) {
    const stream = this.streams.get(id)
    if (!stream) return
    if ((stream.bytes += part.length) > 8 * 1024 * 1024) throw Error('SYNC_LIMIT')
    stream.parts.push(part)
    if (!final) return
    const text = Buffer.concat(stream.parts).toString()
    stream.parts = []
    stream.bytes = 0
    if (stream.ready) {
      if (stream.socket.bufferedAmount > 8 * 1024 * 1024) throw Error('SYNC_LIMIT')
      stream.socket.send(text)
    } else if (stream.queued.length < 8) stream.queued.push(text)
    else throw Error('SYNC_LIMIT')
  }
}
