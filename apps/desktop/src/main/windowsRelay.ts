import type { KeyObject } from 'node:crypto'
import WebSocket from 'ws'
import { z } from 'zod'
import { handshake, routingVersion } from './relayProtocol'
import { RelayBackend, type LocalEndpoint } from './relayBackend'

export const relayDevice = z.object({
  id:z.uuid(), publicKey:z.string().length(44), displayName:z.string().min(1).max(80)
})
export type RelayDevice = z.infer<typeof relayDevice>
const control = z.object({
  type:z.enum(['ready','incoming','disconnected','device_revoked','account_revoked']),
  deviceId:z.uuid().optional(), connectionId:z.uuid().optional(),
  protocolVersion:z.number().optional(), peer:relayDevice.optional()
})
type PeerChannel = {
  peer: RelayDevice
  exchange?: ReturnType<typeof handshake>
  cipher?: ReturnType<ReturnType<typeof handshake>['complete']>
  backend?: RelayBackend
}

export function serveWindows(socket: WebSocket, endpoint: LocalEndpoint, hostId: string,
  key: KeyObject, register: (peer: RelayDevice) => Promise<void>, onReady: () => void, onRevoked: (id?: string) => void,
  onUse?: () => void, onUpdate?: (target: 'client' | 'cloud') => void, onPeerIdle?: (id: string) => void) {
  const channels = new Map<string, PeerChannel>()
  let ready = false
  const deadline = setTimeout(() => socket.terminate(), 15000)
  function drop(id: string, notify = false) {
    const channel = channels.get(id)
    channels.delete(id)
    channel?.backend?.close()
    if (channel?.cipher && onPeerIdle &&
        ![...channels.values()].some(other => other.cipher && other.peer.id === channel.peer.id))
      onPeerIdle(channel.peer.id)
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
          const peer = message.peer
          if (peer.id === hostId || channels.has(id) || channels.size >= 64) return drop(id, true)
          const exchange = handshake(id, key, Buffer.from(peer.publicKey,'base64'))
          channels.set(id, {peer, exchange})
        } else if (message.type === 'disconnected' && id) drop(id)
        else if (message.type === 'device_revoked' && message.deviceId) {
          const removed = message.deviceId.toLowerCase()
          for (const [connection, channel] of channels) if (channel.peer.id === removed) drop(connection)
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
          const exchange = channel.exchange
          const cipher = exchange.complete(data)
          channel.exchange = undefined
          channel.cipher = cipher
          // Cloud binds the peer to the signed-in account. Complete the authenticated
          // exchange before creating local state, then release our hello to the client.
          void register(channel.peer).then(() => {
            if (channels.get(id) !== channel || socket.readyState !== WebSocket.OPEN) return
            channel.backend = new RelayBackend(endpoint, channel.peer.id, payload => {
              if (channels.get(id) !== channel || socket.readyState !== WebSocket.OPEN) return
              if (!payload.length || socket.bufferedAmount > 4 * 1024 * 1024) return drop(id, true)
              socket.send(cipher.seal(payload))
            }, onUse)
            socket.send(exchange.hello)
          }).catch(() => drop(id, true))
        } else {
          channel.backend!.accept(channel.cipher!.open(data))
        }
      } catch { drop(id, true) }
    } catch { socket.terminate() }
  })
  return clear
}
