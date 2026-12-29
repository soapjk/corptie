import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { deviceKey, handshake, publicBytes, restoreKey, serializeKey } from '../src/main/relayProtocol'
import WebSocket, { WebSocketServer } from 'ws'
import { serveWindows } from '../src/main/windowsRelay'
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
    serveWindows(socket, {port:1,token:'fixture'}, id, deviceKey(), [], () => assert.fail('unexpected ready'),
      () => assert.fail('unexpected revoke'), undefined, who => outcomes.push(who))
    await once(socket,'close')
    assert.deepEqual(outcomes, target ? [target] : [])
  }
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
