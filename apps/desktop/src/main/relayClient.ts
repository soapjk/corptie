import { randomUUID, type KeyObject } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { addAbortSignal, PassThrough } from 'node:stream'
import WebSocket from 'ws'
import { z } from 'zod'
import { handshake, routingVersion } from './relayProtocol'

type Exchange = ReturnType<typeof handshake>
type Target = { id: string; publicKey: string; authEpoch: number }
const chunk = 16 * 1024
const packet = z.object({
  kind: z.enum(['response','chunk','syncData','syncClose']), id: z.uuid().transform(id => id.toLowerCase()),
  status: z.int().optional(), headers: z.record(z.string(), z.string()).optional(),
  body: z.string().max(22000).optional(), final: z.boolean().optional()
})

export class RelayResponse extends PassThrough {
  statusCode?: number
  headers: Record<string, string> = {}
}

class SyncSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING
  private parts: Buffer[] = []
  private size = 0
  constructor(private transmit: (data?: Buffer) => void) {
    super()
    setImmediate(() => {
      if (this.readyState !== WebSocket.CONNECTING) return
      this.readyState = WebSocket.OPEN
      this.emit('open')
    })
  }
  send(text: string, done?: (error?: Error) => void) {
    try {
      if (this.readyState !== WebSocket.OPEN) throw Error('OFFLINE')
      this.transmit(Buffer.from(text))
    } catch {
      done?.(Error('OFFLINE'))
      this.terminate()
      return
    }
    done?.()
  }
  receive(data: Buffer, final: boolean) {
    if ((this.size += data.length) > 8 * 1024 * 1024) return this.terminate()
    this.parts.push(data)
    if (!final) return
    const bytes = Buffer.concat(this.parts)
    this.size = 0
    this.parts = []
    this.emit('message', bytes)
  }
  end(status?: number) {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.emit('close', 1000, Buffer.from(status === 426 ? 'PROTOCOL_UNSUPPORTED' : ''))
  }
  terminate() {
    if (this.readyState === WebSocket.CLOSED) return
    this.transmit()
    this.end()
  }
}

// One encrypted connection per host, multiplexing the same HTTP and session
// operations as Connection. A broken channel fails pending writes immediately.
export class RelayClient {
  private calls = new Map<string, {res: RelayResponse; receive: (res: RelayResponse) => void}>()
  private sync = new Map<string, SyncSocket>()
  private constructor(private ws: WebSocket, private cipher: ReturnType<Exchange['complete']>, private onUse: () => void) {}

  static connect(ws: WebSocket, id: string, key: KeyObject, target: Target, onUse: () => void, revoked?: () => void) {
    return new Promise<RelayClient>((resolve, reject) => {
      const requestId = randomUUID()
      let ready = false, exchange: Exchange | undefined, client: RelayClient | undefined
      const timer = setTimeout(() => ws.terminate(), 15000)
      ws.on('error', () => ws.terminate())
      ws.once('close', () => {
        clearTimeout(timer)
        client?.close()
        reject(Error('OFFLINE'))
      })
      ws.on('message', (frame, binary) => {
        try {
          if (binary) {
            if (!Buffer.isBuffer(frame) || !exchange) throw Error('INVALID_RELAY')
            if (client) return client.receive(frame)
            client = new RelayClient(ws, exchange.complete(frame), onUse)
            clearTimeout(timer)
            resolve(client)
            return
          }
          const m = JSON.parse(frame.toString())
          if (m.type === 'account_revoked' || m.type === 'device_revoked') {
            if (m.type === 'device_revoked' && m.deviceId !== target.id && m.deviceId !== id) return
            revoked?.()
            return ws.terminate()
          }
          if (!ready && m.type === 'ready' && m.deviceId === id && target.id !== id) {
            if (m.protocolVersion !== routingVersion) throw Error('INVALID_RELAY')
            ready = true
            ws.send(JSON.stringify({type:'connect', targetDeviceId:target.id, requestId}))
          } else if (ready && !exchange && m.type === 'connected' && m.requestId === requestId &&
              m.peer?.id === target.id && m.peer.publicKey === target.publicKey && m.peer.authEpoch === target.authEpoch) {
            exchange = handshake(m.connectionId, key, Buffer.from(target.publicKey,'base64'), 1)
            ws.send(exchange.hello)
          } else ws.terminate()
        } catch { ws.terminate() }
      })
    })
  }

  close() {
    if (this.ws.readyState < WebSocket.CLOSING) this.ws.terminate()
    for (const {res} of this.calls.values()) res.destroy(Error('OFFLINE'))
    this.calls.clear()
    for (const stream of this.sync.values()) stream.end()
    this.sync.clear()
  }
  private send(value: object) {
    if (this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > 8 * 1024 * 1024) throw Error('OFFLINE')
    this.ws.send(this.cipher.seal(Buffer.from(JSON.stringify(value))))
  }
  private chunks(id: string, data: Buffer, kind: 'chunk' | 'syncData') {
    for (let i = 0; i < data.length; i += chunk) {
      this.send({kind, id, body:data.subarray(i, i + chunk).toString('base64'), final:i + chunk >= data.length})
    }
  }
  private cancel(id: string, kind: 'cancel' | 'syncClose') {
    try { this.send({kind, id}) } catch { this.ws.terminate() }
  }
  request(path: string, method: string, headers: Record<string,string>, payload: Buffer | undefined,
    signal: AbortSignal, receive: (res: RelayResponse) => void, fail: (e: Error) => void) {
    signal.throwIfAborted()
    if (this.calls.size + this.sync.size >= 128) throw Error('REQUEST_LIMIT')
    const id = randomUUID()
    const res = addAbortSignal(signal, new RelayResponse())
    res.on('error', fail)
    res.once('close', () => { if (this.calls.delete(id)) this.cancel(id,'cancel') })
    this.calls.set(id, {res, receive})
    try {
      this.onUse()
      this.send({kind:'request', id, path, method, headers, final:!payload?.length})
      if (payload) this.chunks(id, payload, 'chunk')
    } catch (e) { res.destroy(); throw e }
  }
  socket() {
    if (this.sync.size >= 8) throw Error('STREAM_LIMIT')
    const id = randomUUID()
    this.onUse()
    this.send({kind:'syncOpen', id})
    const stream = new SyncSocket(data => {
      if (data) this.chunks(id, data, 'syncData')
      else if (this.sync.delete(id)) this.cancel(id,'syncClose')
    })
    this.sync.set(id, stream)
    return stream
  }
  private receive(frame: Buffer) {
    const m = packet.parse(JSON.parse(this.cipher.open(frame).toString()))
    const {id, kind} = m
    if (kind === 'syncClose') {
      this.sync.get(id)?.end(m.status)
      this.sync.delete(id)
      return
    }
    const pending = this.calls.get(id)
    if (kind === 'response') {
      if (!pending) return
      if (!m.status || pending.res.statusCode) throw Error('INVALID_RESPONSE')
      pending.res.statusCode = m.status
      for (const [key, value] of Object.entries(m.headers ?? {})) pending.res.headers[key.toLowerCase()] = value
      pending.receive(pending.res)
      return
    }
    if (m.body === undefined || m.final === undefined) throw Error('INVALID_CHUNK')
    const bytes = Buffer.from(m.body,'base64')
    if (bytes.length > chunk) throw Error('INVALID_CHUNK')
    if (kind === 'syncData') return this.sync.get(id)?.receive(bytes, m.final)
    if (!pending) return
    if (!pending.res.statusCode) throw Error('INVALID_RESPONSE')
    if (m.final) {
      this.calls.delete(id)
      pending.res.end(bytes)
    } else pending.res.write(bytes)
  }
}
