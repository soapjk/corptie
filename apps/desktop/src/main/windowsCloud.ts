import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { z } from 'zod'
import { cloudOrigin, onlineAccountHosts, relayAccess } from './account'
import { request } from './cloud'
import type { NativeSession } from './nativeSession'
import { deviceKey, publicBytes, renewalProof, restoreKey, serializeKey } from './relayProtocol'
import { relayDevice, serveWindows } from './windowsRelay'
import type { LocalEndpoint } from './relayBackend'
import type { Sharing } from '../bridge/api'

import { RelayClient } from './relayClient'
import { Connection } from './connection'
import { Remote } from './remote'

const identity = z.object({owner:z.string(), id:z.uuid(), secret:z.string()})
type Identity = z.infer<typeof identity>
const device = relayDevice.extend({accountId:z.string(), kind:z.string(), authEpoch:z.int(), hostOnline:z.boolean().optional(),
  deviceIcon:z.string().optional(), relay:relayAccess, revokedAt:z.string().nullable()})
const confirmation = z.object({device})
const challenge = z.object({challenge:z.object({challengeId:z.uuid(), publicKey:z.string()})})
const directory = z.object({devices:z.array(device)})
type Device = z.infer<typeof device>
type Route = { target: Device; socket: WebSocket; source?: Remote }

const registration = (record: Identity) => ({
  id:record.id, kind:'windows', displayName:hostname().slice(0,80), publicKeyAlgorithm:'X25519',
  publicKey:publicBytes(restoreKey(record.secret)).toString('base64')
})

export class WindowsCloud {
  private current?: Identity
  private routes = new Map<string, Route>()
  private discovery?: NodeJS.Timeout
  get hosts() { return [...this.routes.values()].flatMap(route => route.source ? [route.source] : []) }
  private socket?: WebSocket
  private stopServing?: () => void
  private retry?: NodeJS.Timeout
  private delay = 1000
  private generation = 0
  private online = false
  private update?: Sharing['update']
  private serial = Promise.resolve()
  constructor(private endpoint: LocalEndpoint, private ipc: (input: object) => Promise<unknown>, private changed: () => void) {}

  private get file() { return join(app.getPath('userData'), 'cloud-host.bin') }
  private async load(owner: string) {
    let data: Buffer
    try { data = await readFile(this.file) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const saved = JSON.parse(safeStorage.decryptString(data))
    const record = identity.parse(saved)
    if (record.owner !== owner) return
    // Retain the installation key when dropping the former manual sharing choices.
    if ('active' in saved) await this.save(record)
    return record
  }
  private async save(value: Identity) {
    if (!safeStorage.isEncryptionAvailable()) throw Error('CLOUD_STORAGE')
    const file = this.file
    await writeFile(file + '.tmp', safeStorage.encryptString(JSON.stringify(value)), {mode:0o600})
    await rename(file + '.tmp', file)
  }
  private manage(input: object) { return this.ipc({scope:'cloud', ...input}) }
  close() {
    this.generation++
    this.update = undefined
    this.online = false
    clearTimeout(this.retry)
    this.retry = undefined
    clearTimeout(this.discovery)
    for (const route of this.routes.values()) route.socket.terminate()
    this.routes.clear()
    this.changed()
    this.stopServing?.()
    this.stopServing = undefined
    this.socket?.terminate()
    this.socket = undefined
  }
  private enqueue<T>(action: () => Promise<T>) {
    const result = this.serial.then(action)
    this.serial = result.then(() => {}, () => {})
    return result
  }
  private async disable() {
    this.close()
    this.current = undefined
    await this.manage({action:'stop'})
    this.changed()
  }
  account(session: NativeSession, owner?: string, removed?: string, login = false) {
    if (!owner || owner !== this.current?.owner || login || removed === this.current?.id) this.close()
    const generation = this.generation
    return this.enqueue(async () => {
      if (generation !== this.generation) return
      if (!owner || (removed && removed === this.current?.id)) return this.disable()
      if (removed) await this.remove(removed)
      if (this.socket || this.retry) return
      const {devices} = directory.parse(await request(session, '/v1/devices'))
      let record = await this.load(owner)
      const prior = devices.find(d => d.id === record?.id)
      if (prior?.revokedAt && !login) return this.disable()
      if (!record || prior?.revokedAt) {
        record = {owner, id:randomUUID(), secret:serializeKey(deviceKey())}
        await this.save(record)
      }
      if (generation !== this.generation) return
      if (prior && !prior.revokedAt && prior.publicKey !== registration(record).publicKey) throw Error('ACCOUNT_CHANGED')
      await this.register(session, record, !!prior && !prior.revokedAt)
      if (generation !== this.generation) return
      this.current = record
      const active = devices.filter(d => d.accountId === owner && !d.revokedAt && d.id !== record.id && d.relay?.client?.length)
      await this.manage({action:'start', hostId:record.id, devices:active.map(({id}) => ({id}))})
      if (generation !== this.generation) return
      this.start(session, record, generation)
    })
  }
  private async remove(id: string) {
    this.drop(id)
    await this.manage({action:'remove', deviceId:id})
  }
  private async register(session: NativeSession, record: Identity, exists: boolean) {
    const input = registration(record)
    let result = await request(session, '/v1/devices', 'POST', exists ? {...input, renewal:{step:'begin'}} : input)
    if (exists && !confirmation.safeParse(result).success) {
      const {challenge:nonce} = challenge.parse(result)
      result = await request(session, '/v1/devices', 'POST', {...input, renewal:{step:'finish',
        challengeId:nonce.challengeId, proof:renewalProof(record.id, restoreKey(record.secret), nonce)}})
    }
    const {device:registered} = confirmation.parse(result)
    if (registered.id !== record.id || registered.accountId !== record.owner || registered.revokedAt ||
        registered.publicKey !== input.publicKey || registered.kind !== 'windows') throw Error('ACCOUNT_CHANGED')
    if (!registered.relay) throw Error('UPDATE_CLOUD')
  }
  status(): Sharing {
    return {enabled:!!this.current, roots:[], connected:this.online, update:this.update}
  }
  private async open(session: NativeSession, id: string, role: 'client' | 'host', generation: number) {
    const headers = await session.headers('GET', '/v1/relay')
    if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
    const url = new URL('/v1/relay', cloudOrigin)
    url.protocol = 'wss:'
    url.searchParams.set('deviceId', id)
    url.searchParams.set('role', role)
    return new WebSocket(url, {origin:cloudOrigin, followRedirects:false, handshakeTimeout:15000,
      maxPayload:512 * 1024, perMessageDeflate:false, headers})
  }
  private drop(id: string) {
    const route = this.routes.get(id)
    if (!route) return
    this.routes.delete(id)
    route.socket.terminate()
    if (route.source) this.changed()
  }
  private async join(session: NativeSession, record: Identity, target: Device, generation: number) {
    const socket = await this.open(session, record.id, 'client', generation)
    const route: Route = {socket, target}
    this.routes.set(target.id, route)
    socket.once('close', () => { if (this.routes.get(target.id) === route) this.drop(target.id) })
    try {
      const relay = await RelayClient.connect(socket, record.id, restoreKey(record.secret), target, () => session.onUse())
      const connection = await Connection.fromCloud(cloudOrigin, relay, target.id)
      const source = await Remote.create(connection)
      if (generation !== this.generation || this.routes.get(target.id) !== route ||
          this.hosts.some(h => h.serverID === source.serverID)) return source.close()
      source.host.name = target.displayName
      source.host.deviceIcon = target.deviceIcon ?? source.host.deviceIcon
      route.source = source
      this.changed()
    } catch { socket.terminate() }
  }
  private start(session: NativeSession, record: Identity, generation: number) {
    const discover = async () => {
      try {
        const {devices} = directory.parse(await request(session, '/v1/devices'))
        if (generation !== this.generation) return
        const targets = onlineAccountHosts(devices, record.owner, record.id)
        for (const [id, {target}] of this.routes) {
          if (!targets.some(d => d.id === id && d.authEpoch === target.authEpoch &&
              d.publicKey === target.publicKey && d.displayName === target.displayName)) this.drop(id)
        }
        await Promise.allSettled(targets.filter(d => !this.routes.has(d.id)).map(d => this.join(session, record, d, generation)))
      } catch (error) {
        if (generation === this.generation && error instanceof Error && error.message === 'ACCOUNT_EXPIRED') return this.disable()
      } finally {
        if (generation === this.generation) this.discovery = setTimeout(discover, 20000)
      }
    }
    const retry = () => {
      if (generation !== this.generation) return
      this.retry = setTimeout(connect, this.delay)
      this.delay = Math.min(this.delay * 2, 30000)
    }
    const connect = async () => {
      this.retry = undefined
      let socket: WebSocket
      try { socket = await this.open(session, record.id, 'host', generation) }
      catch { retry(); return }
      this.socket = socket
      let denied = false
      socket.once('unexpected-response', (_, response) => {
        denied = [400,401,403].includes(response.statusCode ?? 0)
        response.destroy()
        socket.terminate()
      })
      this.stopServing = serveWindows(socket, this.endpoint, record.id, restoreKey(record.secret),
        async peer => {
          if (generation !== this.generation || socket !== this.socket) throw Error('ACCOUNT_CHANGED')
          await this.manage({action:'peer', hostId:record.id, peer})
        },
        () => { this.update = undefined; this.online = true; this.delay = 1000; this.changed() },
        id => { void (id ? this.remove(id) : this.disable()).catch(() => this.close()) },
        () => session.onUse(), target => { denied = true; this.update = target })
      socket.once('close', code => {
        if (generation !== this.generation) return
        this.socket = undefined
        this.online = false
        this.changed()
        if (code === 4003 || denied && !this.update) {
          void this.disable().catch(() => this.close())
        } else if (!denied) retry()
      })
    }
    void connect()
    void discover()
  }
}
