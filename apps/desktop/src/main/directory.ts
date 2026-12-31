import { uiText } from '../bridge/locale'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { includes, normalize, type Device, type Directory, type Selection } from '../bridge/devices'
import type { Source } from './host'
import type { Hub } from './hub'
import type { CloudHost } from './cloudRoutes'
import { Remote } from './remote'

type Route = { cloud?: boolean; suspended?: boolean; id: string; hub: Hub; kind: Device['kind']; deferred?: boolean; events?: AbortController }

export class DeviceDirectory {
  readonly primary: Hub
  private routes = new Map<string, Route>()
  private selection: Selection = null
  private complete = false
  private closed = false
  private pending?: Promise<void>
  private error?: Directory['error']
  private file?: string

  constructor(source: Source, folder: string, private make: (source: Source) => Hub,
    private removed: (scope: string) => void, private inventory?: (scope: string, denied: boolean, changes?: 'roles' | 'both') => void) {
    this.primary = make(source)
    this.routes.set(source.host.scope, { id: 'direct', hub: this.primary, kind: source.host.demo ? 'demo' : 'direct' })
    if (source instanceof Remote && source.serverID) {
      const key = createHash('sha256').update(source.serverID).digest('hex')
      this.file = join(folder, 'devices-' + key + '.json')
      try {
        const saved = z.array(z.string().max(128)).nullable().parse(JSON.parse(readFileSync(this.file, 'utf8')))
        this.selection = normalize(saved, [], false)
      } catch { /* no saved filter */ }
    }
  }

  // An inbound workspace grant on the local host is independent of a connection
  // claimed by this desktop. Discovery must never replace one with the other.
  attach(source: Remote) {
    const primary = this.primary.source
    const server = source.serverID?.toLowerCase()
    if (this.closed || !(primary instanceof Remote) || !primary.host.local || source.host.local || source.grant ||
        !server || !z.uuid().safeParse(server) || primary.serverID?.toLowerCase() === server ||
        this.routes.has(source.host.scope) || this.ids().includes('paired:' + server)) throw Error('TARGET_CHANGED')
    this.routes.set(source.host.scope, { id: 'paired:' + server, kind: 'direct', hub: this.make(source) })
    this.syncSubscriptions()
  }
  detach(scope: string) {
    const route = this.routes.get(scope)
    if (!route || route.hub === this.primary || route.kind !== 'direct') throw Error('TARGET_CHANGED')
    this.drop(scope)
    if (this.selection?.includes(route.id)) {
      const remaining = this.selection.filter(id => id !== route.id)
      this.save(remaining.length ? remaining : ['direct'])
    }
    this.syncSubscriptions()
  }

  private save(value: Selection) {
    if (JSON.stringify(this.selection) === JSON.stringify(value)) return
    this.selection = value
    if (!this.file) return
    try {
      const temp = this.file + '.' + process.pid
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600 })
      renameSync(temp, this.file)
      if (this.error === 'preference') this.error = undefined
    } catch { this.error = 'preference' }
  }

  private offline(route: Route, revoked = false) {
    const host = route.hub.source.host
    route.events?.abort()
    route.events = undefined
    host.online = false
    route.deferred = false
    route.hub.releaseAll()
    if (revoked) this.removed(host.scope)
  }
  hasScope(scope: string) { return this.routes.has(scope) }
  isCloud(scope: string) { return this.routes.get(scope)?.cloud === true }
  unavailable(scope: string, cause: 'authorization' | 'discovery', origin?: Hub) {
    const route = this.routes.get(scope)
    // A late failure from a retired transport must not revoke its replacement.
    if (!route || (origin && (route.hub !== origin || route.suspended))) return
    if (route.hub === this.primary) {
      this.complete = false
      this.error = cause
      for (const row of this.routes.values()) {
        if (row.hub === this.primary || row.kind !== 'direct') this.offline(row, cause === 'authorization')
      }
    } else if (route.kind === 'direct' && cause === 'authorization') this.detach(scope)
    else this.offline(route, cause === 'authorization')
  }

  private drop(scope: string, retainScope = false) {
    const route = this.routes.get(scope)
    if (!route) return
    route.hub.source.host.online = false
    route.events?.abort()
    this.routes.delete(scope)
    if (!retainScope) this.removed(scope)
    route.hub.close()
  }

  setCloud(hosts: CloudHost[]) {
    if (this.closed || !this.primary.source.host.local) return
    const next = new Map(hosts.map(host => [host.source.serverID, host]))
    for (const [scope, route] of this.routes) {
      if (route.hub === this.primary) continue
      const replacement = next.get(route.id)
      if (!route.cloud) {
        if (replacement) this.drop(scope)
      } else if (replacement?.source !== route.hub.source) {
        this.drop(scope, !!route.suspended && replacement?.source.host.scope === scope)
      } else if (replacement.suspended && !route.suspended) {
        route.suspended = true
        this.offline(route)
        route.hub.source.close()
      }
    }
    for (const {source, suspended} of hosts) {
      const id = source.serverID
      if (suspended || !id || (this.primary.source instanceof Remote && id === this.primary.source.serverID) || this.routes.has(source.host.scope)) continue
      this.routes.set(source.host.scope, {cloud:true, id, kind:'workspace', hub:this.make(source)})
    }
    this.syncSubscriptions()
  }

  private async discover() {
    const direct = this.primary.source
    if (!(direct instanceof Remote)) { this.complete = true; return }
    try {
      const found = await direct.discover()
      if (this.closed) return
      const grants = new Map(found.map(row => [row.hostId, row]))
      for (const [scope, route] of this.routes) {
        if (route.kind === 'direct') continue
        if (route.cloud) { grants.delete(route.id); continue }
        const next = grants.get(route.id)
        const source = route.hub.source
        if (!next || !(source instanceof Remote) || source.grant?.principalId !== next.principalId) {
          this.drop(scope)
        } else {
          source.host.name = next.name
          if (next.deviceIcon) source.host.deviceIcon = next.deviceIcon
          if (!next.principalId) source.host.online = true
          grants.delete(route.id)
        }
      }
      for (const grant of grants.values()) {
        const source = direct.shared(grant)
        this.routes.set(source.host.scope, { hub: this.make(source), id: grant.hostId,
          kind: grant.principalId ? 'workspace' : 'projects', deferred: !!grant.principalId })
      }
      this.complete = true
      this.error = undefined
      // A lost grant cannot turn an explicit remote-only filter into "all".
      const available = this.ids()
      if (this.selection?.some(id => available.includes(id))) this.save(normalize(this.selection, available))
    } catch (error) {
      if (this.closed) return
      this.complete = false
      this.error = error instanceof Error && ['AUTH_REQUIRED','DEVICE_REVOKED'].includes(error.message) ? 'authorization' : 'discovery'
      // A failed directory read cannot turn an expired share into a live route,
      // or silently select the gateway in place of an explicit remote filter.
      for (const route of this.routes.values()) {
        if (!route.cloud && (route.kind !== 'direct' || (route.hub === this.primary && this.error === 'authorization'))) this.offline(route, this.error === 'authorization')
      }
    }
  }

  private ids() { return [...this.routes.values()].map(row => row.id) }
  private async probe(refresh: boolean) {
    const routes = [...this.routes.values()].filter(({ id, hub, kind, suspended }) =>
      !suspended && kind !== 'projects' && kind !== 'demo' && (this.complete || hub === this.primary || kind === 'direct') &&
      includes(this.selection, id) && (refresh || !hub.source.host.online))
    const worker = async () => {
      while (!this.closed && routes.length) {
        const route = routes.shift()!
        const { hub } = route
        if (route.suspended || !(hub.source instanceof Remote)) continue
        try {
          await hub.source.refreshHealth()
          if (this.routes.get(hub.source.host.scope) !== route) continue
          if (route.suspended) { hub.source.host.online = false; continue }
          route.deferred = false
          if (hub.source.host.readOnly || !hub.source.host.messages) {
            hub.releaseAll()
            this.removed(hub.source.host.scope)
          }
        } catch (e) {
          const denied = e instanceof Error && ['AUTH_REQUIRED','DEVICE_REVOKED','HOST_ACCESS_DENIED'].includes(e.message)
          if (route.suspended || this.routes.get(hub.source.host.scope) !== route) continue
          if (denied && route.kind === 'direct' && hub !== this.primary) {
            this.detach(hub.source.host.scope)
            continue
          }
          this.offline(route, denied)
          if (hub === this.primary && denied) this.error = 'authorization'
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, routes.length) }, worker))
    if (this.error === 'authorization') this.unavailable(this.primary.source.host.scope, 'authorization')
  }

  private syncSubscriptions() {
    if (!this.inventory || this.closed) return
    for (const [scope, route] of this.routes) {
      const source = route.hub.source
      if (route.suspended || !(source instanceof Remote) || !source.host.online || !includes(this.selection, route.id) || route.kind === 'projects') {
        route.events?.abort()
        route.events = undefined
      } else if (!route.events) {
        route.events = new AbortController()
        void source.watchInventory(route.events.signal, changes => this.inventory?.(scope, false, changes), () => {
          this.unavailable(scope, 'authorization', route.hub)
          this.inventory?.(scope, true)
        })
      }
    }
  }
  async list(refresh: boolean) {
    if (refresh && !this.pending) {
      this.pending = this.discover().then(() => this.probe(true)).finally(() => { this.pending = undefined })
    }
    await this.pending
    this.syncSubscriptions()
    return this.snapshot()
  }
  async select(request: Selection) {
    if (this.closed || this.pending) throw new Error('TARGET_CHANGED')
    const ids = this.ids()
    const valid = new Set([...ids, ...(this.selection ?? [])])
    if (request?.some(id => !valid.has(id))) throw new Error('TARGET_CHANGED')
    this.save(normalize(request, ids, this.complete))
    this.pending = this.probe(false).finally(() => { this.pending = undefined })
    await this.pending
    this.syncSubscriptions()
    return this.snapshot()
  }
  snapshot(): Directory {
    const names = new Set<string>()
    const duplicates = new Set<string>()
    for (const { hub } of this.routes.values()) {
      const { name } = hub.source.host
      if (names.has(name)) duplicates.add(name)
      names.add(name)
    }
    const devices = [...this.routes.values()].map(({ id, hub, kind, deferred }) => {
      const host = hub.source.host
      const name = duplicates.has(host.name) ? host.name + ' · ' + (kind === 'direct' ? uiText('直连', "Direct") : id.slice(0,8)) : host.name
      return { ...host, id, name, kind, deferred }
    })
    return { devices, selection: this.selection, error: this.error }
  }
  resolve(scope: string, floating = false) {
    const route = this.routes.get(scope)
    if (!route || (!floating && !includes(this.selection, route.id))) throw new Error('TARGET_CHANGED')
    if (route.suspended || !route.hub.source.host.online) throw new Error('OFFLINE')
    return route.hub
  }
  releaseHidden(reader: number) {
    for (const route of this.routes.values()) if (!route.hub.source.host.online || !includes(this.selection, route.id)) route.hub.release(reader)
  }
  release(reader: number, except?: Hub) {
    for (const { hub } of this.routes.values()) if (hub !== except) hub.release(reader)
  }
  close() {
    this.closed = true
    for (const scope of this.routes.keys()) this.drop(scope)
  }
}
