import test from 'node:test'
import assert from 'node:assert/strict'
import { cloudOrigin } from '../src/main/account'
import { submitLogin } from '../src/main/login'
import type { LoginAction } from '../src/bridge/account'

const login = { op: 'login', email: 'user@example.test', password: ' fixture ' } as const

test('login names the incompatible endpoint without exposing the token or guessing from an outage', async () => {
  assert.equal(await submitLogin(login, false, async () => { throw Error('UPDATE_CLOUD') }), 'updateCloud')
  const reply = (status: number) => async () => Response.json({code:'UPDATE_REQUIRED', target:'client'}, {status})
  assert.equal(await submitLogin(login, false, reply(409)), 'updateClient')
  assert.equal(await submitLogin(login, false, reply(502)), 'unavailable')
})

test('local login sends credentials only to the fixed origin and exposes no cookie, user or token', async () => {
  const requests: { url: string; init: RequestInit }[] = []
  const result = await submitLogin(login, false, async (url, init) => {
    requests.push({ url, init })
    return Response.json({ signedIn: true, token: 'fixture-private', url: 'https://other.example.test' })
  })
  assert.equal(result, 'signedIn')
  assert.equal(requests.length, 1)
  const { url, init } = requests[0]!
  assert.equal(url, cloudOrigin + '/api/auth/sign-in/email')
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.cache, 'no-store')
  assert.deepEqual(JSON.parse(String(init.body)), { email: login.email, password: login.password })
})

test('malformed actions and attempts to log in from the recovery window cannot send a request', async () => {
  let calls = 0
  const denied = async () => { calls++; return Response.json({}) }
  const redirect = { ...login, callbackURL: 'https://foreign.example.test' }
  for (const input of [redirect, { ...login, email: 'invalid' }, { ...login, password: '' }]) {
    assert.equal(await submitLogin(input, false, denied), 'invalidFields')
  }
  assert.equal(await submitLogin(login, true, denied), 'invalidFields')
  assert.equal(calls, 0)
})

test('registration, email verification and recovery omit saved cookies and use matching email links', async () => {
  const email = login.email
  const cases: [LoginAction, string, string, string][] = [
    [{ op: 'register', email, name: 'Sample', password: 'fixture-password' }, 'sign-up/email', '/auth/verified', 'verificationSent'],
    [{ op: 'resend', email }, 'send-verification-email', '/auth/verified', 'verificationSent'],
    [{ op: 'recover', email }, 'request-password-reset', '/auth/reset-password', 'resetSent']
  ]
  for (const [action, path, link, result] of cases) {
    let observed: [string, RequestInit] | undefined
    const actual = await submitLogin(action, action.op === 'recover', async (url, init) => {
      observed = [url, init]
      return Response.json({ user: { id: 'person' }, status: true })
    })
    assert.equal(actual, result)
    assert.ok(observed)
    assert.equal(observed[0], cloudOrigin + '/api/auth/' + path)
    const init = observed[1]
    assert.equal(init.credentials, 'omit')
    const body = JSON.parse(String(init.body))
    assert.equal(body.callbackURL ?? body.redirectTo, cloudOrigin + link)
    if (action.op !== 'register') assert.equal('password' in body, false)
  }
})

test('login failures are explicit and do not forward response or network details', async () => {
  for (const [status, code, expected] of [
    [403, 'EMAIL_NOT_VERIFIED', 'unverified'], [401, 'INVALID_EMAIL_OR_PASSWORD', 'invalidCredentials'],
    [429, 'TOO_MANY_REQUESTS', 'rateLimited'], [200, 'MISSING_USER', 'unavailable'],
    [503, 'INTERNAL', 'unavailable']
  ] as const) {
    const result = await submitLogin(login, false, async () => Response.json({ code, message: 'fixture-private' }, { status }))
    assert.equal(result, expected)
  }
  assert.equal(await submitLogin(login, false, async () => { throw Error('fixture-private') }), 'offline')
})
