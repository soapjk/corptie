// Loopback peer for CloudRelayTransportTests. The test account and sync echo
// are fixtures. The Cloud hub, Windows relay and backend gateway run unchanged.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClientDeviceGateway } from '../../backend/src/application/clientDeviceGateway.mjs'
import { ClientDeviceAuthority } from '../../backend/src/application/clientDeviceAuthority.mjs'
import assert from 'node:assert/strict'
import { WebSocket, WebSocketServer } from 'ws'
import { RelayHub } from '../../../services/cloud/src/relay.ts'
import { NativeOAuthClientRegistry } from '../../../services/cloud/src/oauthClients.ts'
import { openCloudDatabase } from '../../../services/cloud/src/database.ts'
import { CloudDeviceService, createTestDeviceInput } from '../../../services/cloud/src/devices.ts'
import { deviceKey, publicBytes } from '../src/main/relayProtocol.ts'
import { serveWindows } from '../src/main/windowsRelay.ts'

const [id, publicKey, kind] = process.argv.slice(2)
const database = openCloudDatabase(':memory:')
new NativeOAuthClientRegistry(database, 'https://example.test/v1').ensureFirstPartyClients()
database.exec("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES ('test','Test','test@example.test',1,0,0)")
for (const [grant, client] of [['host','corptie-windows'], ['client',kind === 'mac' ? 'corptie-macos' : 'corptie-ios']]) {
  database.prepare(`INSERT INTO native_grants(id,account_id,client_id,login_session,thumbprint,scopes,resource,
    created_ms,refreshed_ms,expires_ms) VALUES (?,'test',?,?,'test','connections:write','test',0,0,?)`)
    .run(grant, client, grant, Date.now()+60000)
}
const devices = new CloudDeviceService(database)
const hostKey = deviceKey()
const target = devices.register('test', 'host', createTestDeviceInput({kind:'windows',
  publicKey:publicBytes(hostKey).toString('base64')}))
const peer = devices.register('test', 'client', createTestDeviceInput({kind, publicKey, id}))
const server = createServer()
const hub = new RelayHub({server, devices, config:{relayMaxFrameBytes:262144,
  relayMaxQueuedBytes:1048576, relayHeartbeatMs:5000, publicBaseUrl:'http://127.0.0.1'},
  resolvePrincipal: async req => {
    const client = req.headers.get('authorization') === 'DPoP apple-fixture' && !!req.headers.get('dpop')
    assert(client || req.headers.get('cookie') === 'test=windows-fixture')
    return {accountId:'test', authorizationSessionId:client ? 'client' : 'host'}
  }})
const dir = await mkdtemp(join(tmpdir(),'corptie-relay-'))
const authority = new ClientDeviceAuthority(dir)
await authority.initialize()
const {deviceId} = await authority.registerCloudRelayPeer({cloudDeviceId:peer.id, name:peer.displayName})
const serverId = authority.state.serverId
const gateway = new ClientDeviceGateway(authority)
gateway.windowsCloudPeers = new Set()
gateway.cloudHostID = target.id
function check(req) {
  assert.equal(req.headers.authorization, 'Bearer ' + authority.adminToken)
  assert.equal(req.headers['x-corptie-relay-cloud-device-id'], peer.id)
}
const backend = createServer((req,res) => {
  check(req)
  // Test-only endpoint unknown to the unmodified hub. An unsupported write
  // must have no effect and the existing sync channel must remain usable.
  if (req.url === '/client/v1/fixture/new-action') {
    res.setHeader('content-type','application/json')
    if (req.method === 'POST') {
      res.statusCode = 409
      return res.end(JSON.stringify({code:'UPDATE_REQUIRED',target:'client',feature:'fixture.edit',required:2}))
    }
    return res.end(JSON.stringify({available:true}))
  }
  if (req.url === '/client/v1/fixture/private') {
    res.statusCode = 403
    return res.end(JSON.stringify({code:'ACCESS_DENIED'}))
  }
  assert.equal(req.url,'/client/v1/me')
  assert.equal(req.headers['x-corptie-route-info'],'1')
  void gateway.handle(req,res)
})
const sync = new WebSocketServer({server:backend, path:'/api/session-sync'})
sync.on('connection', (ws, req) => {
  check(req)
  assert.equal(ws.protocol, 'corptie.session.v1')
  ws.on('message', data => data.toString() === 'reject-version'
    ? ws.close(1002,'PROTOCOL_UNSUPPORTED') : ws.send(data.toString()))
})
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server,'listening')
  return server.address().port
}
const port = await listen(server)
const local = {port:await listen(backend), token:authority.adminToken}
const socket = new WebSocket('ws://127.0.0.1:' + port + '/v1/relay?role=host&deviceId=' + target.id,
  {origin:'http://127.0.0.1',headers:{Cookie:'test=windows-fixture'}})
serveWindows(socket, local, target.id, hostKey, async incoming => {
  assert.equal(incoming.id, peer.id)
  assert.equal(incoming.publicKey, peer.publicKey)
  await authority.registerCloudRelayPeer({cloudDeviceId:incoming.id, name:incoming.displayName})
  gateway.windowsCloudPeers.add(incoming.id)
}, () => {
  process.stdout.write(JSON.stringify({port, target:{...target, createdAt:0, updatedAt:0, lastSeenAt:0}, serverId, deviceId}) + '\n')
}, () => assert.fail('unexpected revocation'))
setTimeout(() => process.exit(1), 20000).unref()
process.stdin.resume()
process.stdin.once('end', async () => {
  socket.terminate()
  for (const connection of sync.clients) connection.terminate()
  await hub.close()
  server.close()
  backend.close()
  await gateway.close()
  await rm(dir,{recursive:true,force:true})
  database.close()
})
