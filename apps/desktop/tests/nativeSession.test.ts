import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { cloudOrigin } from '../src/main/account'
import { NativeSession } from '../src/main/nativeSession'

function fixture(send: typeof fetch, initial = '') {
  let record = initial
  const proofs: Record<string,string>[] = []
  const session = new NativeSession({
    read:() => record, write:value => { record = value }, remove:() => { record = '' }
  }, async payload => {
    proofs.push(JSON.parse(Buffer.from(payload, 'base64url').toString()))
    return 'signed.' + payload
  }, send)
  return {session, read:() => record, proofs}
}
const expired = JSON.stringify({access:'old', refresh:'secret', expires:1})
const token = {access_token:'access', token_type:'DPoP', expires_in:3600}
const sha = (s:string) => createHash('sha256').update(s).digest('base64url')

test('PKCE login binds the native device, omits cookies and does not expose the token to the login form', async () => {
  let signed = '', challenge = '', state = ''
  const {session, read, proofs} = fixture(async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, cloudOrigin)
    assert.equal(init?.credentials, 'omit')
    if (url.pathname.endsWith('/authorize')) {
      assert.equal(url.searchParams.get('client_id'), 'corptie-windows')
      challenge = url.searchParams.get('code_challenge')!
      state = url.searchParams.get('state')!
      signed = url.search.slice(1) + '&sig=test'
      return Response.json({url:'/auth/sign-in?' + signed})
    }
    if (url.pathname.endsWith('/sign-in/email')) {
      assert.equal(JSON.parse(String(init?.body)).oauth_query, signed)
      return Response.json({url:'corptie://oauth/callback?code=code&state=' + state})
    }
    assert.equal(url.pathname, '/api/auth/oauth2/token')
    const form = new URLSearchParams(String(init?.body))
    assert.equal(sha(form.get('code_verifier')!), challenge)
    return Response.json({...token,refresh_token:'private'})
  })
  const result = await session.email(cloudOrigin + '/api/auth/sign-in/email', {method:'POST',body:'{}'})
  assert.deepEqual(await result.json(), {signedIn:true})
  assert.equal(JSON.parse(read()).refresh, 'private')
  assert.equal(proofs[0].htu, cloudOrigin + '/api/auth/oauth2/token')
  assert.equal(proofs[0].ath, undefined)
})

test('concurrent requests share one renewal, use fresh proofs and never replay a write', async () => {
  let refreshes = 0, writes = 0
  const {session, proofs, read} = fixture(async (url,init) => {
    if (String(url).endsWith('/token')) {
      refreshes++
      assert.equal(new URLSearchParams(String(init?.body)).get('refresh_token'), 'secret')
      return Response.json(token)
    }
    writes++
    return Response.json({code:'ACCESS_EXPIRED'}, {status:401})
  }, expired)
  assert.ok(session.hasSession())
  await Promise.all([session.headers('GET','/v1/account'),session.headers('GET','/v1/relay')])
  assert.equal(refreshes,1)
  assert.equal(JSON.parse(read()).refresh,'secret')
  assert.equal(proofs[1].ath,sha('access'))
  assert.notEqual(proofs[1].jti,proofs[2].jti)
  await assert.rejects(session.request('/v1/account','POST',{}), /ACCOUNT_OFFLINE/)
  assert.equal(writes,1)
})

test('a lost response, transient gateway or delayed completion cannot clear or resurrect a login', async () => {
  for (const failure of [new Error('offline'), Response.json({error:'invalid_grant'}, {status:400}),
    Response.json({error:'invalid_grant',reason:'GRANT_EXPIRED'}, {status:502})]) {
    const {session, read} = fixture(async () => {
      if (failure instanceof Error) throw failure
      return failure
    }, expired)
    assert.ok(session.hasSession())
    await assert.rejects(session.headers('GET','/v1/devices'), /offline|ACCOUNT_OFFLINE/)
    assert.equal(read(), expired)
  }
  let accept!: () => void, complete!: (value: Response) => void
  const started = new Promise<void>(resolve => { accept = resolve })
  const reply = new Promise<Response>(resolve => { complete = resolve })
  const {session, read} = fixture(async () => { accept(); return reply }, expired)
  assert.ok(session.hasSession())
  const request = session.headers('GET','/v1/devices')
  await started
  session.clear()
  complete(Response.json(token))
  await assert.rejects(request, /ACCOUNT_CHANGED/)
  assert.equal(read(), '')
})

test('confirmed protocol errors preserve the Windows grant and identify who must update', async () => {
  for (const [response, expected] of [
    [Response.json({...token, token_type:'Bearer'}), /UPDATE_CLOUD/],
    [Response.json({error:'invalid_request',code:'UPDATE_REQUIRED',target:'client'},{status:400}), /UPDATE_CLIENT/]
  ] as const) {
    const {session,read} = fixture(async () => response, expired)
    assert.ok(session.hasSession())
    await assert.rejects(session.headers('GET','/v1/devices'), expected)
    assert.equal(read(), expired)
  }
})
