import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type WebSocket from 'ws'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { includes, normalize, rawID, scoped, scopeOf, toggleDevice, type Device } from '../src/bridge/devices'
import { Connection, grants, type Grant } from '../src/main/connection'
import { DeviceDirectory } from '../src/main/directory'
import { CloudRoutes } from '../src/main/cloudRoutes'
import { Hub } from '../src/main/hub'
import { readHealth } from '../src/main/management'
import { Remote } from '../src/main/remote'
import { projectRow, projectTarget, searchRow, sessionRow, combine } from '../src/renderer/features/console/inventory'
import { chatGroups, outline } from '../src/renderer/features/console/outline'
import { deviceColor } from '../src/renderer/ui/deviceColors'

test('two Windows devices retain distinct colors when filtering and reordering', () => {
  const a = deviceColor('one', 'windows'), b = deviceColor('two', 'windows')
  assert.notEqual(a, b)
  deviceColor('other', 'ubuntu')
  assert.deepEqual(['two', 'one'].map(id => deviceColor(id, 'windows')), [b, a])
})

test('all, multiple selection, partial discovery and restored IDs follow DeviceScopeSelection', () => {
  const ids = ['direct','a','b']
  assert.deepEqual(toggleDevice(null, 'direct', ids), ['a','b'])
  assert.deepEqual(toggleDevice(['a','b'], 'a', ids), ['b'])
  assert.equal(toggleDevice(['b'], 'b', ids), null)
  assert.equal(toggleDevice(['b','a'], 'direct', ids), null)
  assert.deepEqual(normalize(['a','a','removed'], ids), ['a'])
  assert.equal(normalize(['removed'], ids), null)
  assert.deepEqual(normalize(['a'], ['direct'], false), ['a'])
  assert.deepEqual(toggleDevice(['a'], 'direct', ['direct'], false), ['a','direct'])
  assert.equal(includes(['a'],'direct'), false)
  assert.equal(includes(null, 'new-device'), true)
})

test('only a matching gateway and explicit workspace principal can produce a writable grant', () => {
  const gatewayId = randomUUID(), hostId = randomUUID(), principalId = randomUUID()
  const data = { schemaVersion: 1, gatewayId, hosts: [{ hostId, scope: 'workspace', name: 'A', principalId, key: 'private' }] }
  assert.deepEqual(grants(data, gatewayId), [{ hostId, principalId, name: 'A' }])
  const illustrated = grants({ ...data, hosts: [{ ...data.hosts[0], deviceIcon: 'centos' }] }, gatewayId)
  assert.deepEqual(illustrated, [{ hostId, principalId, name: 'A', deviceIcon: 'centos' }])
  assert.throws(() => grants(data, randomUUID()), /IDENTITY_MISMATCH/)
  assert.throws(() => grants({ ...data, hosts: [...data.hosts, ...data.hosts] }, gatewayId))
  assert.deepEqual(grants({ ...data, hosts: [{ hostId, name: 'A', scope: 'workspace' }] }, gatewayId), [])
  assert.throws(() => grants({ ...data, hosts: [{ hostId: '../other', name: 'A' }] }, gatewayId))
})

const projectAccess = { projectManagement: true, projectCreation: true, projectDeletion: true, sessionCleanup: true, inspectorWrite: true }

test('read-only and missing capabilities never enable unsupported writes or message streams', async () => {
  const flags = await readHealth({ async call() {
    return { service: 'corptie', inventoryLists: true, ...projectAccess, readOnly: true, messages: true, deviceIcon: 'ubuntu',
      workerSessionManagement: true, chatCreation: true, automationCreation: true, worktreeSync: true, controlWrite: true }
  } })
  assert.equal(flags.chat || flags.tasks || flags.messages || flags.worktrees || flags.automationCreation, false)
  assert.equal(flags.deviceIcon, 'ubuntu')
  const device: Device = { ...flags, id: 'direct', name: 'Reader', kind: 'direct', scope: randomUUID(), demo: false, online: true }
  assert.equal(projectRow(device, { id: 'w', name: 'Read' }).canCreate, false)
  assert.equal(sessionRow(device, { id: 's', title: 'Read' }).summaryOnly, true)
  const minimal = await readHealth({ async call() { return { service: 'corptie', inventoryLists: true } } })
  assert.equal(minimal.search || minimal.messages || minimal.controls, false)
  for (const caps of [flags, minimal]) {
    assert.equal(caps.projectCreation || caps.projectManagement || caps.projectDeletion || caps.sessionCleanup || caps.inspectorWrite, false)
  }
  const limited = await readHealth({ async call() {
    return { service: 'corptie', inventoryLists: true, ...projectAccess, projectManagement: false, messages: false }
  } })
  assert.equal(limited.projectCreation, true)
  assert.equal(limited.projectDeletion || limited.sessionCleanup || limited.inspectorWrite, false)
})

class Gateway extends Connection {
  constructor(private key: string, private route?: Grant) { super('https://gateway.test', {}) }
  override get serverID() { return this.key }
  available: Grant[] = []
  outage = false
  requests = 0
  override async discover() {
    this.requests++
    if (this.outage) throw new Error('OFFLINE')
    return this.available
  }
  override workspace(grant: Grant): Connection { return new Gateway(this.key, grant) }
  override async call(path: string, body?: unknown) {
    if (path === 'sessions/same/read-receipt') {
      assert.deepEqual(body, { throughSequence: 2 })
      return { schemaVersion: 1, sessionId: 'same', lastReadMessageSequence: 2 }
    }
    if (path === 'capabilities') return { service: 'corptie', inventoryLists: true, ...projectAccess, messages: true, search: { schemaVersion: 1 }, chatCreation: true, workerSessionManagement: true, controlRead: true, automationDetails: true, resourceLibrary: true }
    if (path.startsWith('search?')) return { items: [
      { id: 'active-hit', kind: 'message', sessionId: 'not-yet-paged', resourceId: 'msg', title: 'Shared' },
      { id: 'archived-hit', kind: 'session', sessionId: 'archived', resourceId: 'archived', archived: true }
    ] }
    if (path.startsWith('sessions?')) return {
      items: [{ id: 'same', title: this.route?.name ?? 'Root', executionStatus: 'complete',
        lastReadMessageSequence: 1, lastAgentMessageSequence: 2, verificationPause: { private: 'sensitive' } }]
    }
    throw new Error('unexpected route')
  }
}

test('an authorized Cloud workspace uses the target directory, management, cleanup and context APIs', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'corptie-cloud-projects-'))
  class Owner extends Gateway { override get local() { return true } }
  class Target extends Connection {
    private key = randomUUID()
    override get serverID() { return this.key }
    override async call(path: string, body?: unknown) {
      if (path === 'capabilities') return { service: 'corptie', inventoryLists: true, messages: true, ...projectAccess }
      if (path === 'projects/create' && !body) return { schemaVersion: 1, directoryBrowsing: true, directoryRoots: ['D:/Work'] }
      if (path === 'projects/work%3Aone/management') return { schemaVersion: 1,
        project: { id: 'work:one', name: 'One', description: '', tags: [] }, actions: { edit: { available: true } } }
      if (path === 'session-cleanups/preview') {
        assert.deepEqual(body, { projectId: 'work:one', intent: 'batch' })
        return { schemaVersion: 1, items: [{ logicalSessionId: 'session:one', workerSessionId: 'session:one',
          title: 'Task', sessionId: 'one', state: 'eligible', stamp: 'a'.repeat(64) }] }
      }
      if (path.startsWith('sessions?')) return { items: [{ id: 'one', title: 'Task', logicalSessionId: 'session:one',
        workerSessionId: 'session:one', projectId: 'work:one' }] }
      if (path === 'sessions/one/inspector') return { schemaVersion: 1, sessionId: 'one', resolvedSessionId: 'one',
        environment: { logicalSessionId: 'session:one', routingVersion: 1 }, sections: {} }
      throw Error('unexpected route ' + path)
    }
  }
  const directory = new DeviceDirectory(await Remote.create(new Owner(randomUUID())), folder,
    source => new Hub(source, () => {}), () => {})
  t.after(async () => { directory.close(); await rm(folder, { recursive: true, force: true }) })
  const target = await Remote.create(new Target('https://host.test', {}))
  directory.setCloud([{ source: target, suspended: false }])
  const [local, cloud] = (await directory.list(true)).devices
  assert.equal(directory.isCloud(local.scope), false)
  assert.equal(directory.isCloud(cloud.scope), true)
  assert.equal(cloud.kind, 'workspace')
  assert.ok(cloud.projectCreation && cloud.projectManagement && cloud.projectDeletion && cloud.sessionCleanup && cloud.inspectorWrite)
  const current = () => directory.resolve(cloud.scope).source === target
  assert.deepEqual(await target.projectDirectory({ op: 'roots' }, current), { kind: 'roots', roots: ['D:/Work'] })
  const hasDraft = (key: string) => scoped(cloud.scope, key) === scoped(target.host.scope, 'one')
  assert.equal((await target.projectAction('work:one', { op: 'read' }, current, hasDraft)).kind, 'info')
  const preview = await target.projectAction('work:one', { op: 'cleanup' }, current, hasDraft)
  assert.ok(preview.kind === 'preview')
  assert.equal(preview.page.items[0].reason, 'SESSION_HAS_LOCAL_DRAFT')
  await target.sessions(null)
  const context = await target.contextAction('one', { op: 'read' }, current, async () => assert.fail('local picker'))
  assert.ok(context.kind === 'context' && !context.local)
  await directory.select([local.id])
  assert.equal(directory.isCloud(cloud.scope), true)
  assert.throws(() => directory.resolve(cloud.scope), /TARGET_CHANGED/)
})

test('a Cloud outage pauses the device without clearing drafts or floating windows, then replaces its transport', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'corptie-cloud-route-'))
  class Owner extends Gateway { override get local() { return true } }
  const removed: string[] = []
  const directory = new DeviceDirectory(await Remote.create(new Owner(randomUUID())),folder,
    source => new Hub(source, () => {}), scope => removed.push(scope))
  const routes = new CloudRoutes(() => directory.setCloud(routes.hosts))
  t.after(async () => { routes.clear(); directory.close(); await rm(folder,{recursive:true,force:true}) })
  const sockets: WebSocket[] = []
  const target = { id:randomUUID(), displayName:'Studio', accountId:'owner', authEpoch:1, publicKey:'key', hostOnline:true }
  let backend = randomUUID()
  let fail = false
  const sync = () => routes.sync([target], async () => {
    const socket = new EventEmitter() as WebSocket
    socket.terminate = () => {}
    sockets.push(socket)
    return socket
  }, async () => {
    if (fail) throw Error('OFFLINE')
    return Remote.create(new Gateway(backend))
  })
  await sync()
  const first = (await directory.list(true)).devices[1]
  const hub = directory.resolve(first.scope)
  await directory.select([first.id])
  await routes.sync([{ ...target, displayName:'Renamed' }], async () => { throw Error('unexpected open') },
    async () => { throw Error('unexpected identify') })
  assert.equal(directory.snapshot().devices[1].name, 'Renamed')
  assert.equal(directory.resolve(first.scope),hub)
  sockets[0].emit('close',1006)
  assert.equal((await directory.list(true)).devices[1].online,false)
  assert.equal(directory.hasScope(first.scope),true)
  assert.equal(directory.isCloud(first.scope),true)
  assert.throws(() => directory.resolve(first.scope,true),/OFFLINE/)
  target.hostOnline = false
  await sync()
  assert.equal(sockets.length,1)
  target.hostOnline = true
  fail = true
  await sync()
  assert.throws(() => directory.resolve(first.scope),/OFFLINE/)
  fail = false
  await sync()
  assert.notEqual(directory.resolve(first.scope),hub)
  assert.equal(directory.resolve(first.scope,true).source.host.online,true)
  assert.deepEqual(directory.snapshot().selection,[first.id])
  assert.deepEqual(removed,[])
  // A delayed close for an abandoned handshake cannot tear down its successor.
  sockets[1].emit('close',4003)
  directory.unavailable(first.scope,'authorization',hub)
  assert.deepEqual(removed,[])
  assert.equal(directory.resolve(first.scope).source.host.online,true)
  await routes.sync([{...target,hostOnline:false}], async () => sockets[2], async () => { throw Error('offline') })
  assert.throws(() => directory.resolve(first.scope),/OFFLINE/)
  backend = randomUUID()
  await sync()
  assert.deepEqual(removed,[first.scope])
  assert.equal(directory.hasScope(first.scope),false)
  assert.equal(directory.isCloud(first.scope),false)
  assert.throws(() => directory.resolve(first.scope,true),/TARGET_CHANGED/)
  assert.notEqual(directory.snapshot().devices[1].scope,first.scope)
})

test('Cloud grant changes and revocation retire even suspended scopes, and late identification cannot restore one', async () => {
  const target = {id:randomUUID(),accountId:'one',authEpoch:1,publicKey:'pk',displayName:'PC',relay:{host:'account'}}
  const routes = new CloudRoutes(() => {})
  const backend = randomUUID()
  let socket: WebSocket
  const open = async () => {
    socket = new EventEmitter() as WebSocket
    socket.terminate = () => {}
    return socket
  }
  const identify = () => Remote.create(new Gateway(backend))
  await routes.sync([target],open,identify)
  for (const change of [{authEpoch:2},{publicKey:'rotated'},{accountId:'two'},{relay:{host:'approval'}}]) {
    const scope = routes.hosts[0].source.host.scope
    socket!.emit('close',1006)
    await routes.sync([{...target,...change}],open,identify)
    assert.notEqual(routes.hosts[0].source.host.scope,scope)
    Object.assign(target,change)
  }
  socket!.emit('close',4003)
  assert.equal(routes.hosts.length,0)
  await routes.sync([target],open,identify)
  socket!.emit('close',1006)
  await routes.sync([],open,identify)
  assert.equal(routes.hosts.length,0)
  const pending = routes.sync([target],open,async () => {
    routes.remove(target.id)
    return identify()
  })
  await pending
  assert.equal(routes.hosts.length,0)
})

test('one inventory listener per selected authorized device, including reconnection and principal rotation', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'corptie-events-'))
  t.after(() => rm(folder, { recursive:true, force:true }))
  const streams: { signal: AbortSignal; changed: () => void }[] = []
  class EventGateway extends Gateway {
    override workspace(grant: Grant) { return new EventGateway(this.serverID, grant) }
    override async inventoryEvents(signal: AbortSignal, changed: () => void) {
      streams.push({ signal, changed })
      return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once:true }))
    }
  }
  const gateway = new EventGateway(randomUUID())
  const grant = { hostId: randomUUID(), principalId: randomUUID(), name: 'Workspace' }
  gateway.available = [grant, { hostId: randomUUID(), name: 'Read only' }]
  const updates: string[] = []
  const directory = new DeviceDirectory(await Remote.create(gateway), folder, s => new Hub(s, () => {}),
    () => {}, scope => updates.push(scope))
  t.after(() => directory.close())
  const all = await directory.list(true)
  await directory.list(true)
  assert.equal(streams.length, 2)
  streams[1].changed()
  assert.deepEqual(updates, [all.devices[1].scope])
  await directory.select(['direct'])
  assert.equal(streams[1].signal.aborted, true)
  await directory.select(null)
  assert.equal(streams.length, 3)
  gateway.available = [{ ...grant, principalId: randomUUID() }]
  const next = await directory.list(true)
  assert.equal(streams[2].signal.aborted, true)
  streams[2].changed()
  streams[3].changed()
  assert.notEqual(next.devices[1].scope, all.devices[1].scope)
  assert.deepEqual(updates, [all.devices[1].scope, next.devices[1].scope])
})

test('discovery shares in-flight work, isolates same IDs and rotates subscriptions when the principal changes', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'corptie-device-preference-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const gateway = new Gateway(randomUUID())
  const hostId = randomUUID()
  const remote = { hostId, name: 'Remote', principalId: randomUUID() }
  gateway.available = [remote, { hostId: randomUUID(), name: 'Reader' }]
  const removed: string[] = []
  const make = async () => new DeviceDirectory(await Remote.create(gateway), folder,
    source => new Hub(source, () => {}), scope => removed.push(scope))
  const directory = await make()
  const [all, same] = await Promise.all([directory.list(true), directory.list(true)])
  assert.equal(gateway.requests, 1)
  assert.deepEqual(same, all)
  assert.equal(all.devices.length, 3)
  assert.equal(all.devices[2].kind, 'projects')
  assert.equal(all.devices[2].tasks, false)
  assert.equal(JSON.stringify(all).includes(remote.principalId), false)
  const [direct, workspace] = all.devices
  assert.equal(direct.controls, true)
  assert.ok(direct.projectCreation && direct.projectManagement && direct.inspectorWrite)
  assert.equal(directory.isCloud(workspace.scope), false)
  assert.equal(workspace.kind, 'workspace')
  assert.equal(workspace.projectCreation || workspace.projectManagement || workspace.projectDeletion ||
    workspace.sessionCleanup || workspace.inspectorWrite, false)
  assert.equal(workspace.search, true)
  assert.equal(workspace.controls, true)
  assert.equal(workspace.resources, true)
  assert.equal(workspace.automationDetails, true)
  const primary = directory.resolve(direct.scope)
  const source = directory.resolve(workspace.scope).source
  assert.ok(source instanceof Remote)
  assert.throws(() => source.projectDirectory({ op: 'roots' }, () => true), /CAPABILITY_UNSUPPORTED/)
  assert.throws(() => source.projectAction('work:one', { op: 'read' }, () => true, () => false), /CAPABILITY_UNSUPPORTED/)
  assert.throws(() => source.contextAction('one', { op: 'read' }, () => true, async () => undefined), /CAPABILITY_UNSUPPORTED/)
  // A notification can open a session before its inventory page arrives.
  for (const target of [primary.source, source]) {
    target.open('not-yet-paged', () => {}).close()
    await target.search('Shared', null)
    assert.throws(() => target.open('archived', () => {}), /CAPABILITY_UNSUPPORTED/)
  }
  assert.throws(() => directory.resolve(all.devices[2].scope).source.open('not-yet-paged', () => {}), /CAPABILITY_UNSUPPORTED/)
  const row = (await source.sessions(null)).items[0]
  assert.equal(row.unreadThrough, 2)
  await assert.rejects(source.acknowledge(row.id, 3), /TARGET_CHANGED/)
  await source.acknowledge(row.id, 2)
  await assert.rejects(source.acknowledge(row.id, 2), /TARGET_CHANGED/)
  assert.deepEqual((await source.search('Shared', null)).items.map(item => item.id), ['active-hit'])
  assert.throws(() => source.open('archived', () => {}), /CAPABILITY_UNSUPPORTED/)
  source.open('not-yet-paged', () => {}).close()
  assert.equal(row.title, 'Remote')
  assert.equal(row.unread, true)
  assert.equal(row.paused, true)
  assert.doesNotMatch(JSON.stringify(row), /sensitive/)
  await assert.rejects(source.changeSession(row.id, { action: 'archive', archived: true }), /CAPABILITY_UNSUPPORTED/)
  await assert.rejects(directory.select(['not-discovered']), /TARGET_CHANGED/)
  await directory.select([hostId])
  assert.throws(() => directory.resolve(direct.scope), /TARGET_CHANGED/)
  assert.equal(directory.resolve(direct.scope, true), primary)
  const files = await readdir(folder)
  assert.equal(files.length, 1)
  assert.deepEqual(JSON.parse(await readFile(join(folder, files[0]), 'utf8')), [hostId])
  const restored = await make()
  assert.deepEqual(restored.snapshot().selection, [hostId])
  gateway.outage = true
  const unavailable = await directory.list(true)
  assert.equal(unavailable.error, 'discovery')
  assert.equal(removed.includes(workspace.scope), false)
  assert.deepEqual(unavailable.selection, [hostId])
  assert.throws(() => directory.resolve(workspace.scope), /OFFLINE/)
  gateway.outage = false
  remote.name = 'Renamed'
  const recovered = await directory.list(true)
  assert.equal(recovered.devices[1].name, 'Renamed')
  assert.equal(directory.resolve(workspace.scope).source, source)
  gateway.available = [{ ...remote, principalId: randomUUID() }]
  const replaced = await directory.list(true)
  assert.ok(removed.includes(workspace.scope))
  assert.throws(() => directory.resolve(workspace.scope), /TARGET_CHANGED/)
  assert.notEqual(replaced.devices[1].scope, workspace.scope)
  assert.deepEqual(replaced.selection, [hostId])
  gateway.available = [{ ...gateway.available[0], name: 'Duplicate' },
    { hostId: randomUUID(), name: 'Duplicate', principalId: randomUUID() }]
  const duplicates = await directory.list(true)
  assert.notEqual(duplicates.devices[1].name, duplicates.devices[2].name)
  assert.equal(duplicates.devices[2].deferred, true)
  const both = await directory.select(null)
  assert.equal(both.devices[2].online, true)
  directory.unavailable(both.devices[1].scope, 'discovery')
  assert.throws(() => directory.resolve(both.devices[1].scope), /OFFLINE/)
  assert.equal(directory.resolve(direct.scope), primary)
  const count = gateway.requests
  await directory.list(false)
  assert.equal(gateway.requests, count)
  directory.unavailable(direct.scope, 'authorization')
  assert.throws(() => directory.resolve(both.devices[2].scope, true), /OFFLINE/)
  assert.equal(directory.snapshot().error, 'authorization')
  assert.ok(removed.includes(direct.scope))
  gateway.available = []
  assert.equal((await directory.list(true)).selection, null)
  directory.close()
  restored.close()
})

test('BOT chat groups scope duplicate IDs to the device and never promote a project or a missing BOT', () => {
  const host = (name: string): Device => ({ name, id: randomUUID(), scope: randomUUID(), kind: 'direct',
    chat: true, tasks: true, demo: false, online: true })
  const a = host('A'), b = host('B')
  const chat = { id: 'one', roleId: 'same', sessionKind: 'assistantChat', title: 'Chat' }
  const rows = [sessionRow(a, chat), sessionRow(b, chat), sessionRow(a, { ...chat, id: 'two' }),
    sessionRow(a, { id: 'old', title: 'Old chat', sessionKind: 'assistantChat' }),
    sessionRow(a, { ...chat, id: 'task', projectId: 'p', sessionKind: 'worker' }),
    sessionRow(a, { ...chat, id: 'discussion', projectId: 'p', sessionKind: 'projectChat' })]
  const model = outline([], rows, 'standard', [])
  const bots = [a, b].map(d => ({ id: scoped(d.scope, 'same'), name: 'Developer' }))
  bots.push({ id: scoped(a.scope, 'empty'), name: 'Developer' })
  const groups = chatGroups(model.chats, bots, false)
  assert.deepEqual(groups.map(g => g.rows.map(r => rawID(r.id))), [['one', 'two'], ['one'], ['old'], []])
  assert.deepEqual(groups.slice(0, 3).map(g => g.deviceName), ['A', 'B', 'A'])
  assert.equal(groups[0].bot?.id, scoped(a.scope, 'same'))
  assert.equal(groups[1].bot?.id, scoped(b.scope, 'same'))
  assert.equal(groups[2].bot, undefined)
  assert.equal(chatGroups(model.chats, [], false)[0].bot, undefined)
  assert.equal(chatGroups(model.chats, bots, true).length, 3)
  assert.equal(model.listed.length, 2)
})

test('filtered project, session, archive and search projections never collide across scopes', () => {
  const host = (name: string): Device => ({ name, id: randomUUID(), scope: randomUUID(), kind: 'workspace',
    chat: true, tasks: true, demo: false, online: true })
  const a = host('A'), b = host('B')
  const record = { id: 'session:s', projectId: 'work:p', workerSessionId: 'logical:s', logicalSessionId: 'logical:s', title: 'Repeated' }
  const projects = [a,b].map(d => projectRow(d, { id: 'work:p', name: 'Repeated' }))
  assert.deepEqual(projects.map(p => p.device?.id), [a.id, b.id])
  assert.equal(projects[1].device?.name, 'B')
  assert.equal(projectRow({ ...a, demo: true }, projects[0]).device, undefined)
  assert.equal(projectTarget(projects[0]), undefined)
  const primary = { ...projects[0], maintenanceBranch: 'trunk', maintenanceBranchIsMain: true }
  assert.equal(projectTarget(primary), undefined)
  assert.equal(primary.maintenanceBranch, 'trunk')
  assert.equal(projectTarget({ ...projects[1], maintenanceBranch: 'main', maintenanceBranchIsMain: false }), 'main')
  assert.equal(projectTarget({ ...projects[1], maintenanceBranch: 'release/2' }), 'release/2')
  const sessions = [a,b].map(d => sessionRow(d, record))
  const child = sessionRow(b, { ...record, id: 'session:t', workerSessionId: 'logical:t', logicalSessionId: 'logical:t', parentLogicalSessionId: record.logicalSessionId })
  const shadow = sessionRow(b, { ...record, id: 'session:shadow', logicalSessionId: 'logical:shadow',
    sessionPurpose: 'coordinationShadow', shadowOwnerSessionId: record.logicalSessionId })
  const temp = sessionRow(b, { ...record, id: 'session:helper', logicalSessionId: 'logical:helper',
    workerSessionId: 'logical:helper', sessionPurpose: 'temporaryProcessing' })
  const index = outline(projects, [shadow, ...sessions, child, temp], 'standard', [])
  assert.equal(index.parents.get(shadow.id), sessions[1].id)
  assert.equal(index.listed.length, 3)
  assert.equal(index.listed.at(-1)?.id, temp.id)
  assert.deepEqual(outline(projects, [sessions[0], shadow], 'standard', []).listed.map(s => s.id), [sessions[0].id, shadow.id])
  assert.equal(index.groups.length, 2)
  assert.equal(index.parents.get(child.id), sessions[1].id)
  assert.equal(scopeOf(child.id), b.scope)
  assert.equal(rawID(child.id), 'session:t')
  assert.equal(child.workerSessionId, scoped(b.scope, 'logical:t'))
  assert.notEqual(sessions[0].workerSessionId, sessions[1].workerSessionId)
  assert.notEqual(sessions[0].id, sessions[1].id)
  assert.equal(combine(sessions, [child,sessions[0]]).length, 3)
  for (const host of [a, { ...b, kind: 'direct' as const }]) {
    const failed = sessionRow(host, { ...record, sessionPurpose: 'temporaryProcessing', deletionStatus: 'delete_failed' })
    assert.equal(failed.summaryOnly, true)
    assert.equal(failed.deletionStatus, 'delete_failed')
    assert.equal(outline(projects, [failed], 'standard', []).listed[0].id, failed.id)
  }
  assert.equal(sessionRow(a, record, true).summaryOnly, false)
  assert.equal(sessionRow({ ...b, kind: 'direct' }, record, true).summaryOnly, false)
  const result = searchRow(b, { id:'result', kind:'message', title:'x', snippet:'y', sessionId:record.id,
    projectId:record.projectId, resourceId:'message:1' })
  assert.equal(result.sessionId, scoped(b.scope, record.id))
  assert.equal(result.projectId, projects[1].id)
  assert.equal(result.resourceId, 'message:1')
})

test('management uses the capabilities advertised by the selected live host', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'corptie-management-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  class OwnerGateway extends Gateway {
    override get local() { return true }
    override workspace(grant: Grant) { return new OwnerGateway(this.serverID, grant) }
  }
  const owner = new OwnerGateway(randomUUID())
  const grant = { hostId: randomUUID(), name: 'Studio', principalId: randomUUID() }
  owner.available = [grant]
  const directory = new DeviceDirectory(await Remote.create(owner), folder, source => new Hub(source, () => {}), () => {})
  try {
    const [direct, workspace] = (await directory.list(true)).devices
    assert.equal(workspace.controls, true)
    assert.equal(workspace.resources, true)
    assert.equal(workspace.automationDetails, true)
    assert.equal(workspace.worktrees, false)
    await directory.select([grant.hostId])
    assert.throws(() => directory.resolve(direct.scope), /TARGET_CHANGED/)
    assert.equal(directory.resolve(workspace.scope).source.host.scope, workspace.scope)
    owner.available = []
    const revoked = await directory.list(true)
    assert.deepEqual(revoked.selection, [grant.hostId])
    assert.throws(() => directory.resolve(workspace.scope), /TARGET_CHANGED/)
    assert.throws(() => directory.resolve(direct.scope), /TARGET_CHANGED/)
  } finally { directory.close() }
})

test('local owner keeps a paired host isolated from discovery, detach and revocation',async t => {
  const folder = await mkdtemp(join(tmpdir(),'corptie-attachment-'))
  t.after(() => rm(folder,{recursive:true,force:true}))
  class Owner extends Gateway { override get local() { return true } }
  const primary = await Remote.create(new Owner(randomUUID()))
  const second = await Remote.create(new Gateway(randomUUID()))
  const removed:string[] = []
  const directory = new DeviceDirectory(primary,folder,s => new Hub(s,()=>{}),s => removed.push(s))
  try {
    directory.attach(second)
    assert.equal((await directory.list(true)).devices.length,2)
    assert.throws(() => directory.attach(second),/TARGET_CHANGED/)
    assert.throws(() => directory.detach(primary.host.scope),/TARGET_CHANGED/)
    directory.unavailable(second.host.scope,'authorization')
    assert.deepEqual(removed,[second.host.scope])
    assert.equal((await directory.list(true)).devices.length,1)
    assert.equal(directory.resolve(primary.host.scope).source,primary)
    assert.throws(() => directory.resolve(second.host.scope))
  } finally { directory.close() }
})
