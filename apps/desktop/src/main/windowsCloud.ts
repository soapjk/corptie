import { uiText } from '../bridge/locale'
import { app, dialog, safeStorage, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { z } from 'zod'
import { cloudOrigin, relayAccess, selectedCloudDevices } from './account'
import { request } from './cloud'
import type { NativeSession } from './nativeSession'
import { deviceKey, publicBytes, renewalProof, restoreKey, serializeKey } from './relayProtocol'
import { approvedDevice, serveWindows } from './windowsRelay'
import type { LocalEndpoint } from './relayBackend'
import type { Sharing } from '../bridge/api'

const roots = z.array(z.object({path:z.string(), identity:z.string()})).length(1)
const active = z.object({roots, peers:z.array(approvedDevice)})
const identity = z.object({owner:z.string(), id:z.uuid(), secret:z.string(), active:active.optional()})
type Identity = z.infer<typeof identity>
const device = approvedDevice.extend({accountId:z.string(), kind:z.string(), relay:relayAccess, revokedAt:z.string().nullable()})
const confirmation = z.object({device})
const challenge = z.object({challenge:z.object({challengeId:z.uuid(), publicKey:z.string()})})
const directory = z.object({devices:z.array(device)})
const registration = (record: Identity) => ({
  id:record.id, kind:'windows', displayName:hostname().slice(0,80), publicKeyAlgorithm:'X25519',
  publicKey:publicBytes(restoreKey(record.secret)).toString('base64')
})

export class WindowsCloud {
  private registered = false
  private current?: Identity
  private session?: NativeSession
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
    const record = identity.parse(JSON.parse(safeStorage.decryptString(data)))
    if (record.owner === owner) return record
  }
  private async save(value: Identity) {
    if (!safeStorage.isEncryptionAvailable()) throw Error('CLOUD_STORAGE')
    const file = this.file
    await writeFile(file + '.tmp', safeStorage.encryptString(JSON.stringify(value)), {mode:0o600})
    await rename(file + '.tmp', file)
    this.current = value
    this.changed()
  }
  private manage(input: object) { return this.ipc({scope:'cloud', ...input}) }
  close() {
    this.generation++
    this.update = undefined
    this.online = false
    clearTimeout(this.retry)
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
    const record = this.current
    if (record?.active) await this.save({...record, active:undefined})
    await this.manage({action:'stop'})
    this.changed()
  }
  account(session: NativeSession, owner?: string, removed?: string) {
    if (!owner || owner !== this.current?.owner || removed === this.current?.id) this.close()
    return this.enqueue(async () => {
      this.session = session
      if (!owner) {
        this.registered = false
        if (this.current?.active) await this.disable()
        this.current = undefined
        return
      }
      if (this.current?.owner !== owner) {
        this.registered = false
        if (this.current?.active) await this.disable()
        this.current = await this.load(owner)
      }
      // Make even a non-sharing installation individually revocable. Host
      // connections still require the existing explicit roots/peers approval.
      if (!this.current) {
        const fresh = {owner, id:randomUUID(), secret:serializeKey(deviceKey())}
        await this.save(fresh)
        await this.register(session, fresh, false)
        return
      }
      const record = this.current
      if (!record.active) {
        if (!this.registered && removed !== record.id) {
          const {devices} = directory.parse(await request(session, '/v1/devices'))
          const prior = devices.find(d => d.id === record.id)
          if (prior?.revokedAt) {
            const fresh = {owner, id:randomUUID(), secret:serializeKey(deviceKey())}
            await this.save(fresh)
            await this.register(session, fresh, false)
          } else if (!prior || prior.publicKey === registration(record).publicKey) {
            await this.register(session, record, !!prior)
          } else throw Error('ACCOUNT_CHANGED')
        }
        return
      }
      if (removed === record.id) return this.disable()
      if (removed) await this.remove(removed)
      if (!this.socket && this.current?.active) await this.start(this.current, false)
    })
  }
  private async remove(id: string) {
    const record = this.current, enabled = record?.active
    if (!record || !enabled || !enabled.peers.some(p => p.id === id)) return
    await this.manage({action:'remove', deviceId:id})
    await this.save({...record, active:{...enabled, peers:enabled.peers.filter(p => p.id !== id)}})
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
    this.registered = true
  }
  private status(): Sharing {
    const selected = this.current?.active
    return {enabled:!!selected, roots:selected?.roots.map(r => r.path) ?? [],
      connected: this.online, update: this.update, trusted:selected?.peers.map(({id, displayName}) => ({id, displayName})) ?? []}
  }
  sharing(win: BrowserWindow, action: 'status' | 'enable' | 'disable', owner?: string, peerIDs?: string[]) {
    return this.enqueue(async () => {
      if (action === 'status') return this.status()
      if (action === 'disable') { await this.disable(); return this.status() }
      const session = this.session
      if (!session || !owner) throw Error('CLOUD_SIGN_IN')
      const generation = this.generation
      const {devices} = directory.parse(await request(session, '/v1/devices'))
      const peers = selectedCloudDevices(devices, owner, peerIDs ?? []).map(p => approvedDevice.parse(p))
      const choice = await dialog.showOpenDialog(win, {title:uiText('允许浏览和绑定项目的目录', "Folders available for browsing and project binding"),
        properties:['openDirectory'], defaultPath:this.current?.active?.roots[0]?.path})
      if (choice.canceled || !choice.filePaths.length) return null
      const selected = roots.parse(await this.manage({action:'capture', path:choice.filePaths[0]}))
      const decision = await dialog.showMessageBox(win, {type:'question', defaultId:0, cancelId:0,
        buttons:[uiText('取消', "Cancel"),uiText('允许访问', "Allow access")], message:uiText('仅允许以下设备通过云端查看本机所有项目和会话，并执行任务？', "Allow only these devices to view all local projects and sessions and run tasks through Cloud?"),
        detail:peers.map(p => p.displayName + ' · ' + p.id.slice(0,8)).join('\n') +
          uiText('\n\n浏览与新建项目目录：', "\n\nBrowse and create projects in ") + selected[0].path +
          uiText('\n目录选择不限制已有项目和会话的可见性。执行工具使用当前 Windows 用户权限。未选设备的本机云端授权将撤销。', "\nFolder rules do not limit visibility of existing projects or sessions. Tools use the current Windows account. Unselected devices lose cloud access to this computer.")})
      if (!decision.response) return null
      if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
      let record = this.current
      if (!record || record.owner !== owner || devices.some(d => d.id === record?.id && d.revokedAt)) {
        record = {owner, id:randomUUID(), secret:serializeKey(deviceKey())}
        await this.save(record)
      }
      await this.register(session, record, devices.some(d => d.id === record?.id))
      if (generation !== this.generation) throw Error('ACCOUNT_CHANGED')
      await this.save({...record, active:{roots:selected, peers}})
      await this.start(this.current!, true)
      return this.status()
    })
  }
  private async start(record: Identity, confirmed: boolean) {
    this.close()
    const generation = this.generation
    const session = this.session!
    if (!confirmed) await this.register(session, record, true)
    const allowed = z.array(z.uuid()).parse(await this.manage({action:'start', hostId:record.id,
      confirmed, ...record.active}))
    if (generation !== this.generation) return
    const peers = record.active!.peers.filter(p => allowed.includes(p.id))
    if (peers.length !== record.active!.peers.length) {
      await this.save({...record, active:{roots:record.active!.roots, peers}})
    }
    this.changed()
    const connect = async () => {
      if (generation !== this.generation) return
      const headers = await session.headers('GET', '/v1/relay')
      if (generation !== this.generation) return
      const url = new URL('/v1/relay', cloudOrigin)
      url.protocol = 'wss:'
      url.searchParams.set('deviceId', record.id)
      url.searchParams.set('role','host')
      const socket = new WebSocket(url, {origin:cloudOrigin, followRedirects:false, handshakeTimeout:15000,
        maxPayload:512 * 1024, perMessageDeflate:false,
        headers})
      this.socket = socket
      let denied = false
      socket.once('unexpected-response', (_, response) => {
        denied = [400,401,403].includes(response.statusCode ?? 0)
        response.destroy()
        socket.terminate()
      })
      this.stopServing = serveWindows(socket, this.endpoint, record.id, restoreKey(record.secret), peers,
        () => { if (generation === this.generation) { this.update = undefined; this.online = true; this.delay = 1000; this.changed() } },
        id => { void this.enqueue(() => id ? this.remove(id) : this.disable()).catch(() => this.close()) },
        () => session.onUse(), target => {
          if (generation !== this.generation) return
          denied = true
          this.update = target
        })
      socket.once('close', code => {
        if (generation !== this.generation) return
        this.socket = undefined
        this.online = false
        this.changed()
        if (code === 4003) { void this.enqueue(() => this.disable()).catch(() => this.close()); return }
        if (denied) return
        this.retry = setTimeout(() => { void connect().catch(() => this.close()) }, this.delay)
        this.delay = Math.min(this.delay * 2, 30000)
      })
    }
    await connect()
  }
}
