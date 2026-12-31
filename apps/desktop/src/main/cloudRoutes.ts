import type WebSocket from 'ws'
import type { Remote } from './remote'

type Target = {
  id: string; accountId: string; authEpoch: number; publicKey: string; hostOnline?: boolean
  displayName: string; deviceIcon?: string; relay?: { host?: string }
}
type Route = { target: Target; socket?: WebSocket; source?: Remote; connected: boolean }
export type CloudHost = { source: Remote; suspended: boolean }

// A route belongs to a device grant. A socket is just one attempt to reach it.
export class CloudRoutes {
  private routes = new Map<string, Route>()
  constructor(private changed: () => void) {}

  get hosts(): CloudHost[] {
    return [...this.routes.values()].flatMap(({source, connected}) =>
      source ? [{source, suspended: !connected}] : [])
  }
  clear() {
    const previous = [...this.routes.values()]
    this.routes.clear()
    for (const route of previous) route.socket?.terminate()
  }
  remove(id: string) {
    const route = this.routes.get(id)
    if (!route) return
    this.routes.delete(id)
    route.socket?.terminate()
    if (route.source) this.changed()
  }
  private suspend(route: Route) {
    const {target, source} = route
    if (this.routes.get(target.id) !== route) return
    if (source) this.routes.set(target.id, {target, source, connected:false})
    else this.routes.delete(target.id)
    route.socket?.terminate()
    if (route.connected) this.changed()
  }

  async sync(targets: Target[], open: () => Promise<WebSocket>,
    identify: (socket: WebSocket, target: Target, revoked: () => void) => Promise<Remote>) {
    const next = new Map(targets.map(target => [target.id, target]))
    for (const [id, route] of this.routes) {
      const target = next.get(id)
      const prior = route.target
      if (!target || target.accountId !== prior.accountId || target.authEpoch !== prior.authEpoch ||
          target.publicKey !== prior.publicKey || target.relay?.host !== prior.relay?.host) {
        this.remove(id)
        continue
      }
      route.target = target
      if (route.source && (target.displayName !== prior.displayName || target.deviceIcon !== prior.deviceIcon)) {
        route.source.host.name = target.displayName
        route.source.host.deviceIcon = target.deviceIcon
        this.changed()
      }
      if (target.hostOnline === false && route.socket) this.suspend(route)
    }
    await Promise.allSettled([...next.values()].map(async target => {
      const id = target.id
      const previous = this.routes.get(id)
      if (target.hostOnline === false || previous?.socket) return
      const route: Route = {target, source:previous?.source, connected:false}
      this.routes.set(id, route)
      const revoke = () => { if (this.routes.get(id) === route) this.remove(id) }
      try {
        const socket = await open()
        if (this.routes.get(id) !== route) {
          socket.on('error', () => {})
          return socket.terminate()
        }
        route.socket = socket
        socket.once('close', code => code === 4003 ? revoke() : this.suspend(route))
        const source = await identify(socket, target, revoke)
        if (this.routes.get(id) !== route) return source.close()
        if (!source.serverID || this.hosts.some(h => h.source !== route.source && h.source.serverID === source.serverID)) {
          source.close()
          return revoke()
        }
        // Only a new, authenticated connection to the same backend may reclaim
        // the old window/draft scope. Never reuse the previous connection.
        if (route.source?.serverID === source.serverID && !source.host.readOnly && source.host.messages)
          source.host.scope = route.source.host.scope
        source.host.name = target.displayName
        source.host.deviceIcon = target.deviceIcon ?? source.host.deviceIcon
        route.source = source
        route.connected = true
        this.changed()
      } catch (error) {
        if (error instanceof Error && ['AUTH_REQUIRED','DEVICE_REVOKED','HOST_ACCESS_DENIED','IDENTITY_MISMATCH'].includes(error.message))
          revoke()
        else this.suspend(route)
      }
    }))
  }
}
