import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { deviceKey, handshake, publicBytes, restoreKey, serializeKey } from '../src/main/relayProtocol'
import WebSocket, { WebSocketServer } from 'ws'
import { serveWindows } from '../src/main/windowsRelay'
import { RelayClient } from '../src/main/relayClient'
import { Connection } from '../src/main/connection'
import { RelayBackend } from '../src/main/relayBackend'

test('Windows and client roles authenticate the pinned keys and exchange sequenced frames', () => {
  const target = deviceKey(), client = deviceKey(), id = randomUUID()
  const a = handshake(id, client, publicBytes(target), 1)
  const b = handshake(id, restoreKey(serializeKey(target)), publicBytes(client))
  const outbound = a.complete(b.hello), inbound = b.complete(a.hello)
  const frame = outbound.seal(Buffer.from('request'))
  assert.equal(frame.length, 25 + Buffer.byteLength('request') + 16)
  // A rejected first frame must not advance the receive sequence.
  for (const offset of [24, 25, frame.length - 1]) {
    const damaged = Buffer.from(frame)
    damaged[offset] ^= 2
    assert.throws(() => inbound.open(damaged))
  }
  assert.equal(inbound.open(frame).toString(), 'request')
  assert.throws(() => inbound.open(frame))
  assert.equal(outbound.open(inbound.seal(Buffer.from('response'))).toString(), 'response')
  assert.throws(() => b.complete(a.hello.subarray(1)))
  assert.throws(() => handshake(id, target, publicBytes(deviceKey())).complete(a.hello))
})

test('Windows relay binds the local request to its peer, strips credentials and sends each message once',
  {timeout: 5000}, async () => {
    const peer = randomUUID(), id = randomUUID()
    let requests = 0, body = '', auth = '', device = '', forged: string | string[] | undefined
    const server = createServer((req,res) => {
      requests++
      auth = req.headers.authorization ?? ''
      device = String(req.headers['x-corptie-relay-cloud-device-id'])
      forged = req.headers['x-corptie-local-client']
      req.on('data', part => { body += part })
      req.on('end', () => { res.setHeader('Set-Cookie','private'); res.end('done') })
    }).listen(0,'127.0.0.1')
    await once(server,'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    const packets: {kind:string;headers?:Record<string,string>;body?:string; final?:boolean}[] = []
    let complete!: () => void
    const finished = new Promise<void>(resolve => { complete = resolve })
    const channel = new RelayBackend({port:address.port, token:'local'},peer, data => {
      const packet = JSON.parse(data.toString())
      packets.push(packet)
      if (packet.final) complete()
    })
    const send = (fields: object) => channel.accept(Buffer.from(JSON.stringify({id,...fields})))
    try {
      for (const path of ['/internal/client-devices/cloud-grant','/client/v1/hosts/id/api/client/v1/me','/client/v1/../admin'])
        assert.throws(() => send({kind:'request', method:'GET', path, final:true}))
      send({kind:'request', method:'POST', path:'/client/v1/sessions/foo/messages', final:false,
        headers:{authorization:'bad','x-corptie-local-client':'desktop','x-corptie-relay-cloud-device-id':randomUUID()}})
      send({kind:'chunk', body:Buffer.from('one').toString('base64'), final:true})
      await finished
      assert.equal(requests,1)
      assert.equal(body,'one')
      assert.equal(device,peer)
      assert.equal(auth,'Bearer local')
      assert.equal(forged,undefined)
      assert.equal(packets[0].headers?.['set-cookie'],undefined)
      assert.equal(Buffer.from(packets[1].body!,'base64').toString(),'done')
    } finally {
      channel.close()
      server.close()
      server.closeAllConnections()
    }
  })

test('only a valid ready message identifies the outdated relay endpoint', {timeout:5000}, async t => {
  const server = new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  t.after(() => server.close())
  const id = randomUUID()
  for (const [version, target] of [[1,'cloud'],[3,'client'],[0,undefined]] as const) {
    const outcomes:string[] = []
    server.once('connection', peer => peer.send(JSON.stringify({type:'ready',deviceId:id,protocolVersion:version})))
    const socket = new WebSocket('ws://127.0.0.1:' + address.port)
    serveWindows(socket, {port:1,token:'fixture'}, id, deviceKey(), async () => assert.fail(), () => assert.fail('unexpected ready'),
      () => assert.fail('unexpected revoke'), undefined, who => outcomes.push(who))
    await once(socket,'close')
    assert.deepEqual(outcomes, target ? [target] : [])
  }
})

test('an idle Cloud host releases only the last authenticated channel per device', {timeout:5000}, async t => {
  const hostId = randomUUID(), peerId = randomUUID()
  const hostKey = deviceKey(), key = deviceKey()
  const server = new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close() })
  const address = server.address()
  if (typeof address === 'string' || !address) throw Error('missing relay')
  const connected = once(server,'connection')
  const host = new WebSocket('ws://127.0.0.1:' + address.port)
  const released:string[] = []
  const enrolled:string[] = []
  const ready = new Promise<void>(resolve => {
    serveWindows(host,{port:1,token:'fixture'},hostId,hostKey,async p=>{enrolled.push(p.id)},resolve,
      () => assert.fail('disconnect must not revoke'),undefined,undefined,id=>released.push(id))
  })
  const [relay] = await connected as [WebSocket]
  relay.send(JSON.stringify({type:'ready',protocolVersion:2,deviceId:hostId}))
  await ready
  const attach = async () => {
    const connectionId = randomUUID()
    const peer = {id:peerId,displayName:'Desktop',publicKey:publicBytes(key).toString('base64')}
    const client = handshake(connectionId,key,publicBytes(hostKey),1)
    const response = once(relay,'message')
    relay.send(JSON.stringify({type:'incoming',connectionId,peer}))
    relay.send(client.hello)
    await response
    return connectionId
  }
  const first = await attach()
  const second = await attach()
  const disconnect = async (connectionId:string) => {
    const message = once(host,'message')
    relay.send(JSON.stringify({type:'disconnected',connectionId}))
    await message
  }
  await disconnect(first)
  assert.deepEqual(released,[])
  await disconnect(second)
  assert.deepEqual(released,[peerId])
  await attach()
  const closed = once(host,'close')
  host.terminate()
  await closed
  assert.deepEqual(enrolled,[peerId,peerId,peerId])
  assert.deepEqual(released,[peerId,peerId])
})

test('only a 426 rejection becomes an encrypted sync upgrade notice', {timeout:5000}, async t => {
  const server = createServer().listen(0,'127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  t.after(() => server.close())
  for (const status of [426,503]) {
    server.once('upgrade', (_,socket) => socket.end('HTTP/1.1 ' + status + ' Rejected\r\nContent-Length: 0\r\n\r\n'))
    const id = randomUUID()
    let receive!: (data: Buffer) => void
    const reply = new Promise<Buffer>(resolve => { receive = resolve })
    const channel = new RelayBackend({port: address.port, token:'fixture'}, randomUUID(), receive)
    channel.accept(Buffer.from(JSON.stringify({kind:'syncOpen',id})))
    assert.deepEqual(JSON.parse((await reply).toString()), {kind:'syncClose',id,...(status === 426 && {status})})
    channel.close()
  }
})

test('Windows connects directly to another desktop with automatic enrollment, HTTP, events and sync', {timeout:10000}, async t => {
  const id = randomUUID(), target = randomUUID(), serverId = randomUUID(), deviceId = randomUUID()
  const key = deviceKey(), hostKey = deviceKey(), channel = randomUUID()
  let enrolled = '', writes = 0
  const backend = createServer((req,res) => {
    assert.equal(req.headers['x-corptie-relay-cloud-device-id'], enrolled)
    if (req.url === '/client/v1/me') {
      assert.equal(req.headers['x-corptie-route-info'],'1')
      return res.end(JSON.stringify({serverId, deviceId, cloudHostID:target.toUpperCase()}))
    }
    if (req.url === '/client/v1/events') {
      res.setHeader('content-type','text/event-stream')
      return res.end('data: {"schemaVersion":1,"inventory":true}\n\n')
    }
    assert.equal(req.method, 'POST')
    writes++
    const parts: Buffer[] = []
    req.on('data', data => parts.push(data))
    req.on('end', () => res.end(Buffer.concat(parts)))
  })
  const sync = new WebSocketServer({server:backend, path:'/api/session-sync'})
  sync.on('connection', socket => socket.on('message', bytes => socket.send(bytes.toString())))
  backend.listen(0,'127.0.0.1')
  await once(backend,'listening')
  const address = backend.address()
  if (!address || typeof address === 'string') throw Error('missing listener')
  const hub = new WebSocketServer({port:0,host:'127.0.0.1'})
  await once(hub,'listening')
  const local = hub.address()
  if (!local || typeof local === 'string') throw Error('missing hub')
  const url = 'ws://127.0.0.1:' + local.port
  const peers = new Map<string, WebSocket>()
  t.after(() => {
    for (const ws of [...hub.clients, ...sync.clients]) ws.terminate()
    hub.close()
    sync.close()
    backend.close()
  })
  hub.on('connection', (socket, req) => {
    const host = req.url === '/host'
    peers.set(host ? 'host' : 'client',socket)
    socket.on('message', (data,binary) => {
      const other = peers.get(host ? 'client' : 'host')!
      if (binary) return other.send(data)
      const m = JSON.parse(data.toString())
      if (m.type !== 'connect') return
      assert.equal(m.targetDeviceId,target)
      socket.send(JSON.stringify({type:'connected', requestId:m.requestId, connectionId:channel,
        peer:{id:target, publicKey:publicBytes(hostKey).toString('base64'), authEpoch:2}}))
      other.send(JSON.stringify({type:'incoming', connectionId:channel,
        peer:{id, publicKey:publicBytes(key).toString('base64'), displayName:'Desktop'}}))
    })
    socket.send(JSON.stringify({type:'ready',protocolVersion:2,deviceId:host ? target : id}))
  })
  const host = new WebSocket(url + '/host')
  await new Promise<void>(resolve => {
    serveWindows(host, {port:address.port, token:'local'}, target, hostKey,
      async peer => { assert.equal(peer.id, id); enrolled = peer.id }, resolve, () => {})
  })
  const socket = new WebSocket(url + '/client')
  let revoked = 0
  const relay = await RelayClient.connect(socket,id,key,{id:target,publicKey:publicBytes(hostKey).toString('base64'),authEpoch:2},()=>{},()=>revoked++)
  const connection = await Connection.fromCloud(url,relay,target)
  assert.equal(connection.serverID,serverId)
  const body = {message:'test'.repeat(10000)}
  assert.deepEqual(await connection.call('chats/create',body),body)
  assert.equal(writes,1)
  let updates = 0
  await connection.inventoryEvents(new AbortController().signal, () => { updates++ })
  assert.equal(updates,1)
  const stream = await connection.socket()
  await once(stream,'open')
  const echoed = once(stream,'message')
  stream.send(JSON.stringify(body))
  assert.deepEqual(JSON.parse((await echoed)[0].toString()),body)
  const closed = once(stream,'close')
  peers.get('client')!.send(JSON.stringify({type:'device_revoked',deviceId:target}))
  await closed
  assert.equal(revoked,1)
  await assert.rejects(connection.call('chats/create',body),/OFFLINE/)
  assert.equal(writes,1)
  connection.close()
  host.terminate()
})
