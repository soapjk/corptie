import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { once } from 'node:events'
import { createServer, type ServerOptions } from 'node:https'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Connection, decodeInvite } from '../src/main/connection'
import { Remote } from '../src/main/remote'

function makeServer(options: ServerOptions, route: (url: string, data: unknown, auth?: string, principal?: string) => Promise<unknown>) {
  return createServer(options, async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    res.setHeader('Content-Type', 'application/json')
    try {
      const value = await route(req.url ?? '', body, req.headers.authorization, String(req.headers['x-corptie-host-principal'] ?? ''))
      if (Buffer.isBuffer(value)) { res.setHeader('Content-Type','image/png'); res.end(value) }
      else res.end(JSON.stringify(value))
    }
    catch (e) {
      const error = e as { code?: string; status?: number }
      res.statusCode = error.status ?? 500
      res.end(JSON.stringify({code: error.code ?? 'UNKNOWN'}))
    }
  })
}

test('paired HTTPS device: pin, approval, refresh, filtered inventory and revocation', {timeout: 12000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'corptie-pair-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // The backend has a standalone authority with no runtime or provider requirements.
  // Use a fresh isolated store and a disposable self-signed leaf as the LAN server.
  const { ClientDeviceAuthority } = await import(new URL('../../backend/src/application/clientDeviceAuthority.mjs', import.meta.url).href)
  const authority = new ClientDeviceAuthority(dir)
  await authority.initialize()
  await writeFile(join(dir, 'openssl.cnf'), [
    '[req]', 'prompt=no', 'distinguished_name=dn', 'x509_extensions=ext',
    '[dn]', 'CN=Test fixture', '[ext]', 'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth', 'subjectAltName=IP:192.168.10.15'
  ].join('\n'))
  const opts = { cwd: dir, stdio: 'ignore' as const, timeout: 4000 }
  try {
    execFileSync('openssl', ['ecparam','-name','prime256v1','-genkey','-noout','-out','key.pem'], opts)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('OpenSSL is needed to generate a disposable test certificate')
    throw e
  }
  execFileSync('openssl', ['req','-new','-x509','-sha256','-days','1','-key','key.pem','-out','cert.pem','-config','openssl.cnf'], opts)
  const key = await readFile(join(dir,'key.pem'))
  const cert = await readFile(join(dir,'cert.pem'))
  const { invite, tls } = decodeInvite(JSON.stringify({ ...authority.invite(), type: 'corptie-device-pairing',
    version: 2, address: 'https://192.168.10.15', certificate: new X509Certificate(cert).raw.toString('base64') }))
  let refreshes = 0, deviceId = ''
  const hostId = randomUUID(), principalId = randomUUID()
  const prefix = '/client/v1/hosts/' + hostId + '/api'
  const server = makeServer({ key, cert }, async (url, data, authorization, principal) => {
    if (url === '/client/v1/pairing/claim') return authority.claim(data)
    if (url === '/client/v1/pairing/exchange') {
      const grant = await authority.exchange(data)
      return { ...grant, accessExpiresAt: Date.now() + 2000 }
    }
    if (url === '/client/v1/auth/refresh') {
      refreshes++
      return authority.refresh(data)
    }
    const identity = authority.authenticate(authorization?.replace(/^Bearer /, ''))
    deviceId = identity.deviceId
    if (url === '/client/v1/hosts') return { schemaVersion: 1, gatewayId: invite.serverId,
      hosts: [{ hostId, name: 'Granted', scope: 'workspace', principalId }] }
    if (url.startsWith(prefix)) {
      assert.equal(principal, principalId)
      if (url === prefix + '/client/v1/capabilities') return { service: 'corptie', inventoryLists: true, messages: true, chatCreation: true }
      if (url === prefix + '/client/v1/projects?limit=50') return { items: [{ id: 'work:p', name: 'Shared' }] }
      if (url === prefix + '/client/v1/chats/create') {
        assert.ok(data && typeof data === 'object' && 'requestId' in data)
        return { status: 'completed', requestId: data.requestId, entityResult: { sessionId: 'shared' } }
      }
      throw new Error('Unexpected relay destination')
    }
    assert.equal(principal, '')
    if (url === '/client/v1/capabilities') return { service: 'corptie', inventoryLists: true, messages: true, chatCreation: true }
    if (url === '/client/v1/projects?limit=50') return {
      items: [{ id:'work:p', name:'Example', hasAvatar:true, privatePath:'must-not-leak' },
        { id:'work:q', name:'No icon', hasAvatar:false }, { id:'work:r', name:'Bad icon', hasAvatar:true }], nextCursor:'more'
    }
    if (url === '/client/v1/projects/work%3Ap/avatar') return Buffer.from([137,80,78,71])
    if (url === '/client/v1/projects/work%3Ar/avatar') return { error: 'Not an image' }
    if (url === '/client/v1/sessions?limit=50&archived=true') return {
      items: [{ id:'session:archived', title:'Older chat', archived:true }]
    }
    if (url === '/client/v1/sessions?limit=50') return {items: [
      { id:'session:a', title:'Conversation', projectId:'work:p', providerEvents:['must-not-leak'] },
      { id:'session:b', title:'Shadow', sessionPurpose:'coordinationShadow' }
    ]}
    throw new Error('Unexpected test route')
  })
  const sockets = new WebSocketServer({ server })
  t.after(() => { for (const ws of sockets.clients) ws.terminate(); sockets.close() })
  server.listen(0,'127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'https://127.0.0.1:' + address.port
  const unpaired = new Connection(origin, {})
  await assert.rejects(unpaired.claim(invite), /self.signed|certificate/i)
  unpaired.close()
  const client = new Connection(origin, tls)
  t.after(() => client.close())
  const confirm = await client.claim(invite)
  await assert.rejects(confirm(), /PAIRING_NOT_APPROVED/)
  authority.approve(invite.pairingId, true)
  await confirm()
  const source = await Remote.create(client)
  const [projects, sessions] = await Promise.all([source.projects(null), source.sessions(null)])
  assert.equal(refreshes, 1)
  assert.equal(source.host.demo, false)
  assert.equal(projects.nextCursor, 'more')
  assert.equal(projects.items[0].icon, '/avatar/' + source.host.scope + '/work%3Ap')
  assert.equal(projects.items[1].icon, undefined)
  assert.deepEqual(await source.avatar('work:p'), { mime: 'image/png', bytes: Buffer.from([137,80,78,71]) })
  await assert.rejects(source.avatar('work:q'), /DENIED/)
  await assert.rejects(source.avatar('../unknown'), /DENIED/)
  await assert.rejects(source.avatar('work:r'), /INVALID_RESPONSE/)
  assert.deepEqual((await source.sessions(null, true)).items.map(s => s.id), ['session:archived'])
  assert.deepEqual(sessions.items.map(row => row.id), ['session:a', 'session:b'])
  assert.ok(!JSON.stringify([projects, sessions, source.host]).includes('must-not-leak'))
  const [grant] = await source.discover()
  const relay = source.shared(grant)
  await relay.refreshHealth()
  assert.equal((await relay.projects(null)).items[0].name, 'Shared')
  assert.deepEqual(await relay.create({ requestId: randomUUID(), projectId: null, agentId: 'agent', providerId: 'provider', title: 'New' }), { sessionId: 'shared', created: true })
  const reader = client.workspace({ hostId, name: 'Read only' })
  await assert.rejects(reader.call('chats/create', {}), /CAPABILITY_UNSUPPORTED/)
  await assert.rejects(reader.socket(), /CAPABILITY_UNSUPPORTED/)
  const transport = client.workspace(grant)
  const upstream = once(sockets, 'connection')
  const socket = await transport.socket()
  const [[, request]] = await Promise.all([upstream, once(socket, 'open')])
  assert.equal(request.url, prefix + '/session-sync')
  assert.equal(request.headers['x-corptie-host-principal'], principalId)
  assert.equal(request.headers['sec-websocket-protocol'], 'corptie.session.v1')
  assert.equal(authority.authenticate(request.headers.authorization.replace(/^Bearer /, '')).deviceId, deviceId)
  socket.terminate()
  relay.close()
  reader.close()
  transport.close()
  await assert.rejects(transport.call('projects?limit=50'), /TARGET_CHANGED/)
  await authority.revoke(deviceId)
  await assert.rejects(source.sessions(null), /AUTH_REQUIRED/)
})
