import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { Connection } from '../src/main/connection'
import { Remote } from '../src/main/remote'

test('local workspace shares the client protocol, never refreshes or replays a denied send', async t => {
  const backend = new URL('../../backend/src/application/', import.meta.url)
  const { ClientDeviceGateway } = await import(new URL('clientDeviceGateway.mjs', backend).href)
  const { ClientDeviceAuthority } = await import(new URL('clientDeviceAuthority.mjs', backend).href)
  const dir = await mkdtemp(join(tmpdir(), 'corptie-desktop-gateway-'))
  const authority = new ClientDeviceAuthority(dir)
  await authority.initialize()
  const gateway = new ClientDeviceGateway(authority, { readAPI: {}, sessionAPI: { entityCommands: {} } })
  t.after(async () => { await gateway.close(); await rm(dir, { recursive: true, force: true }) })
  const token = authority.adminToken
  const visited: string[] = []
  const server = createServer((req, res) => {
    assert.equal(req.headers['x-corptie-local-client'], 'desktop')
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    visited.push(req.url!)
    if (req.url === '/client/v1/capabilities') {
      void gateway.handle(req, res)
    } else if (req.url === '/client/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: {"schemaVersion":1,"inventory":true}\n\ndata: {"schemaVersion":1,"control":true}\n\ndata: {"schemaVersion":1,"control":true,"inventory":true}\n\n')
    } else res.writeHead(401).end('{}')
  })
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (socket, req) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    assert.equal(req.headers['x-corptie-local-client'], 'desktop')
    assert.equal(req.url, '/api/session-sync')
    socket.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const connection = Connection.local(addr.port, authority.state.serverId, token)
  t.after(() => { connection.close(); sockets.close(); server.close() })
  assert.throws(() => Connection.local(-1, randomUUID(), token))
  const source = await Remote.create(connection)
  assert.equal(source.host.local, true)
  assert.equal(source.host.tasks, true)
  assert(!JSON.stringify(source.host).includes(token))
  const updates: (string | undefined)[] = []
  await connection.inventoryEvents(new AbortController().signal, changes => updates.push(changes))
  assert.deepEqual(updates, [undefined, 'roles', 'both'])
  await once(await connection.socket(), 'close')
  await assert.rejects(connection.call('sessions/a/messages', { text: 'test' }), /AUTH_REQUIRED/)
  assert.deepEqual(visited, ['/client/v1/capabilities', '/client/v1/events', '/client/v1/sessions/a/messages'])
  source.close()
  await assert.rejects(connection.call('projects'), /TARGET_CHANGED/)
})
