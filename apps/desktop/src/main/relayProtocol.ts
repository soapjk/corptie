import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, timingSafeEqual, type KeyObject } from 'node:crypto'
import { z } from 'zod'

// Same binary envelope as CorptieClientSecurity.CloudRelayHandshake and CloudRelayCipherSession.
// The application payload inside an authenticated frame is a CloudRelayApplicationMessage.
export const routingVersion = 2
const handshakeVersion = 2
export const deviceKey = () => generateKeyPairSync('x25519').privateKey
export const serializeKey = (key: KeyObject) => key.export({ format: 'der', type: 'pkcs8' }).toString('base64')
export function restoreKey(encoded: string) {
  const key = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.from(encoded, 'base64') })
  if (key.asymmetricKeyType !== 'x25519') throw Error('INVALID_DEVICE_KEY')
  return key
}
export function publicBytes(key: KeyObject) {
  return Buffer.from(createPublicKey(key).export({format: 'jwk'}).x!, 'base64url')
}
function agreement(privateKey: KeyObject, peer: Buffer) {
  if (peer.length !== 32) throw Error('INVALID_DEVICE_KEY')
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: peer.toString('base64url') } })
  return diffieHellman({ privateKey, publicKey })
}
function derive(secret: Buffer, salt: Buffer | string, info: Buffer | string) {
  return Buffer.from(hkdfSync('sha256', secret, salt, info, 32))
}
export function renewalProof(device: string, key: KeyObject, challenge: { challengeId: string; publicKey: string }) {
  return derive(agreement(key, Buffer.from(challenge.publicKey, 'base64')), challenge.challengeId,
    'corptie-cloud-renewal-v1\n' + device.toLowerCase()).toString('base64')
}
function nonce(sender: number, sequence: bigint) {
  const result = Buffer.alloc(12)
  result.writeUInt32BE(sender === 1 ? 0x4d324d43 : 0x43324d4d)
  result.writeBigUInt64BE(sequence, 4)
  return result
}
const concat = Buffer.concat
export function handshake(id: string, key: KeyObject, remote: Buffer, role: 1 | 2 = 2) {
  const connection = Buffer.from(z.uuid().parse(id).replaceAll('-', ''), 'hex')
  const route = concat([Buffer.from([routingVersion]), connection])
  const shared = agreement(key, remote)
  const auth = derive(shared, connection, 'corptie-relay-v2/hello-auth')
  const tag = (input: Buffer) => createHmac('sha256', auth).update('corptie-relay-v2/hello').update(connection).update(input).digest()
  const ephemeral = deviceKey()
  const unsigned = concat([Buffer.from([handshakeVersion, 1, role]), publicBytes(ephemeral)])
  const local = concat([unsigned, tag(unsigned)])
  return {
    hello: concat([route, local]),
    complete(frame: Buffer) {
      const peer = frame.subarray(17)
      if (!frame.subarray(0, 17).equals(route) || peer.length !== 67 ||
          peer[0] !== handshakeVersion || peer[1] !== 1 || peer[2] !== 3 - role ||
          !timingSafeEqual(tag(peer.subarray(0, 35)), peer.subarray(35))) throw Error('INVALID_RELAY_HELLO')
      const secret = agreement(ephemeral, peer.subarray(3, 35))
      const salt = createHash('sha256').update(shared).update(connection).digest()
      const hellos = role === 1 ? [local, peer] : [peer, local]
      const trafficKey = (sender: number) => derive(secret, salt, concat([
        Buffer.from('corptie-relay-v2/' + (sender === 1 ? 'client-to-host' : 'host-to-client')), ...hellos]))
      const sending = trafficKey(role), receiving = trafficKey(3 - role)
      let sent = 0n, received = 0n
      return {
        seal(payload: Buffer) {
          const header = concat([route, Buffer.alloc(8)])
          header.writeBigUInt64BE(++sent, 17)
          const cipher = createCipheriv('chacha20-poly1305', sending, nonce(role, sent), {authTagLength: 16})
          cipher.setAAD(header, { plaintextLength: payload.length })
          return concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag()])
        },
        open(packet: Buffer) {
          if (packet.length < 41 || !packet.subarray(0, 17).equals(route)) throw Error('INVALID_RELAY_PACKET')
          const sequence = packet.readBigUInt64BE(17)
          if (sequence <= received) throw Error('RELAY_SEQUENCE')
          const cipher = createDecipheriv('chacha20-poly1305', receiving, nonce(3 - role, sequence), { authTagLength: 16 })
          cipher.setAAD(packet.subarray(0, 25), { plaintextLength: packet.length - 41 })
          cipher.setAuthTag(packet.subarray(-16))
          const payload = concat([cipher.update(packet.subarray(25, -16)), cipher.final()])
          received = sequence
          return payload
        }
      }
    }
  }
}
