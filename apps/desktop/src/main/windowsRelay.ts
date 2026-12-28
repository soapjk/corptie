import type { KeyObject } from 'node:crypto'
import WebSocket from 'ws'
import { z } from 'zod'
import { handshake, routingVersion } from './relayProtocol'
import { RelayBackend, type LocalEndpoint } from './relayBackend'

export const approvedDevice = z.object({
  id:z.uuid(), publicKey:z.string().length(44), displayName:z.string().min(1).max(80)
})
export type ApprovedDevice = z.infer<typeof approvedDevice>
const control = z.object({
  type:z.enum(['ready','incoming','disconnected','device_revoked','account_revoked']),
  deviceId:z.uuid().optional(), connectionId:z.uuid().optional(),
  protocolVersion:z.number().optional(), peer:approvedDevice.optional()
})
type PeerChannel = {
  peer: string
  exchange?: ReturnType<typeof handshake>
  cipher?: ReturnType<ReturnType<typeof handshake>['complete']>
  backend?: RelayBackend
}

export function serveWindows(socket: WebSocket, endpoint: LocalEndpoint, hostId: string,
  key: KeyObject, devices: ApprovedDevice[], onReady: () => void, onRevoked: (id?: string) => void,
  onUse?: () => void, onUpdate?: (target: 'client' | 'cloud') => void) {
  const channels = new Map<string, PeerChannel>()
  const peers = new Map(devices.map(peer => [peer.id, peer]))
  let ready = false
  const deadline = setTimeout(() => socket.terminate(), 15000)
  function drop(id: string, notify = false) {
    channels.get(id)?.backend?.close()
    channels.delete(id)
    if (notify && socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({type:'disconnect', connectionId:id}))
  }
  function clear() {
    ready = false
    clearTimeout(deadline)
    for (const id of channels.keys()) drop(id)
  }
  socket.on('error', () => socket.terminate())
  socket.once('close', clear)
  socket.on('message', (data, binary) => {
    if (socket.readyState !== WebSocket.OPEN) return
    try {
      if (!binary) {
        const message = control.parse(JSON.parse(data.toString()))
        if (!ready) {
          if (message.type !== 'ready' || message.deviceId !== hostId || !message.protocolVersion ||
            !Number.isSafeInteger(message.protocolVersion) || message.protocolVersion < 1) throw Error('INVALID_RELAY')
          if (message.protocolVersion !== routingVersion) {
            onUpdate?.(message.protocolVersion > routingVersion ? 'client' : 'cloud')
            socket.terminate()
            return
          }
          clearTimeout(deadline)
          ready = true
          onReady()
          return
        }
        const id = message.connectionId
        if (message.type === 'incoming' && id && message.peer) {
          const approved = peers.get(message.peer.id)
          if (!approved || approved.publicKey !== message.peer.publicKey || channels.size >= 64) return drop(id, true)
          const exchange = handshake(id, key, Buffer.from(approved.publicKey,'base64'))
          channels.set(id, {peer: approved.id, exchange})
          socket.send(exchange.hello)
        } else if (message.type === 'disconnected' && id) drop(id)
        else if (message.type === 'device_revoked' && message.deviceId) {
          const removed = message.deviceId.toLowerCase()
          if (!peers.delete(removed)) return
          for (const [connection, channel] of channels) if (channel.peer === removed) drop(connection)
          onRevoked(removed)
        } else if (message.type === 'account_revoked') {
          clear()
          onRevoked()
          socket.terminate()
        }
        return
      }
      if (!ready || !Buffer.isBuffer(data) || data.length < 17 || data[0] !== routingVersion) throw Error('INVALID_FRAME')
      const id = data.subarray(1, 17).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.+)$/, '$1-$2-$3-$4-$5')
      const channel = channels.get(id)
      if (!channel) return
      try {
        if (channel.exchange) {
          const cipher = channel.exchange.complete(data)
          channel.exchange = undefined
          channel.cipher = cipher
          channel.backend = new RelayBackend(endpoint, channel.peer, payload => {
            if (channels.get(id) !== channel || socket.readyState !== WebSocket.OPEN) return
            if (!payload.length || socket.bufferedAmount > 4 * 1024 * 1024) return drop(id, true)
            socket.send(cipher.seal(payload))
          }, onUse)
        } else {
          channel.backend!.accept(channel.cipher!.open(data))
        }
      } catch { drop(id, true) }
    } catch { socket.terminate() }
  })
  return clear
}
