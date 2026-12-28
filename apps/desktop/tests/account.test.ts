import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { AccountStore, accountAction, publicPicture, selectedCloudDevices, type AccountTransport } from '../src/main/account'
import { avatarAddress } from '../src/main/profileImage'
import { avatarBackground, initials } from '../src/renderer/ui/avatar'

test('Windows sharing grants only explicitly selected, still active devices from the current account', () => {
  const mac = {id:randomUUID(), accountId:'mine', kind:'mac', relay:{client:['approval']}, displayName:'Same name', revokedAt:null}
  const phone = {...mac, id:randomUUID(), kind:'mobile'}
  const foreign = {...mac, id:randomUUID(), accountId:'other'}
  const revoked = {...mac, id:randomUUID(), revokedAt:'2026-12-27'}
  const windows = {...mac, id:randomUUID(), kind:'windows', relay:{client:[]}}
  const devices = [mac, phone, foreign, revoked, windows]
  assert.deepEqual(selectedCloudDevices(devices,'mine',[mac.id]),[mac])
  assert.deepEqual(selectedCloudDevices(devices,'mine',[phone.id,mac.id]),[mac,phone])
  assert.throws(() => selectedCloudDevices(devices,'mine',[]), /CLOUD_NO_PEERS/)
  for (const id of [randomUUID(), mac.id, foreign.id, revoked.id, windows.id])
    assert.throws(() => selectedCloudDevices(devices,'mine',[mac.id,id]), /DEVICE_CHANGED/)
})

function fixture() {
  const state = {
    present: false,
    user: { id: 'subject-secret', name: '小白', email: 'sample@example.test', emailVerified: true,
      image: 'https://example.test/avatar.png', privateEmail: 'private-secret' },
    device: { id: randomUUID(), kind: 'mac', displayName: '测试设备', publicKey: 'key-secret', authEpoch: 3,
      revokedAt: null as string | null, lastSeenAt: '2026-01-01T00:00:00Z' },
    writes: 0
  }
  const transport: AccountTransport = {
    async hasSession() { return state.present },
    async signIn() { state.present = true },
    async read() { return state.present ? { user: state.user, session: { token: 'token-secret' } } : null },
    async devices() { return { devices: [state.device, { ...state.device, id: randomUUID(), revokedAt: '2025-01-01' }] } },
    async clear() { state.present = false },
    async signOut() { state.present = false },
    async edit(subject, edit) {
      assert.equal(subject, state.user.id)
      state.writes++
      state.user.name = edit.name
      state.user.image = edit.picture
    },
    async revoke(id) {
      assert.equal(id, state.device.id)
      state.writes++
      state.device.revokedAt = '2026-02-01T00:00:00Z'
      return { device: state.device }
    }
  }
  return { store: new AccountStore(transport), state, transport }
}

test('Cloud projection has no auth session, raw principal or device keys and is independent of LAN pairing', async () => {
  const { store, transport } = fixture()
  assert.equal((await store.perform({ op: 'restore' })).profile, undefined)
  const result = await store.perform({ op: 'login' })
  assert.equal(result.devices.length, 1)
  assert.equal(result.profile?.verified, true)
  assert.equal(result.profile?.name, '小白')
  assert.equal(store.picture(result.revision), result.profile?.picture)
  assert.doesNotMatch(JSON.stringify(result), /secret|session|token|publicKey|authEpoch/)
  const restored = await new AccountStore(transport).perform({ op: 'restore' })
  assert.deepEqual(restored.profile, result.profile)
  const edited = await store.perform({ op: 'edit', revision: result.revision, edit: { name: '新名称', picture: '' } })
  assert.equal(edited.profile?.name, '新名称')
  assert.equal(edited.profile?.picture, '')
  assert.equal(store.picture(result.revision), undefined)
  const revoked = await store.perform({ op: 'revoke', revision: edited.revision, id: result.devices[0].id })
  assert.deepEqual(revoked.devices, [])
  const logout = await store.perform({ op: 'logout', revision: revoked.revision })
  assert.equal(logout.profile, undefined)
  assert.equal(await transport.hasSession(), false)
})

test('active session edits and removes one of three matching names without a second sign-in', async () => {
  const { store, state, transport } = fixture()
  state.present = true
  const others = [randomUUID(), randomUUID()].map(id => ({ ...state.device, id }))
  transport.signIn = async () => { throw new Error('Unexpected login') }
  transport.devices = async () => ({ devices: [others[0], state.device, others[1]] })
  const live = await store.perform({ op: 'restore' })
  const edited = await store.perform({ op: 'edit', revision: live.revision, edit: { name: 'New', picture: '' } })
  const removed = await store.perform({ op: 'revoke', revision: edited.revision, id: state.device.id })
  assert.equal(removed.profile?.name, 'New')
  assert.deepEqual(removed.devices.map(row => row.id), others.map(row => row.id))
  assert.equal(state.writes, 2)
})

test('another website subject, revoked list entry or stale profile cannot write', async () => {
  const { store, state } = fixture()
  const first = await store.perform({ op: 'login' })
  const edit = { name: 'First', picture: '' }
  await assert.rejects(store.perform({ op: 'revoke', revision: first.revision, id: randomUUID() }), /DEVICE_CHANGED/)
  state.user.id = 'different-account'
  const expired = await store.perform({ op: 'edit', revision: first.revision, edit })
  assert.equal(store.picture(first.revision), undefined)
  assert.equal(state.present, false)
  assert.equal(expired.issue, 'expired')
  assert.equal(expired.profile, undefined)
  const second = await store.perform({ op: 'login' })
  assert.notEqual(second.revision, first.revision)
  await assert.rejects(store.perform({ op: 'revoke', revision: first.revision, id: state.device.id }), /ACCOUNT_CHANGED/)
  await assert.rejects(store.perform({ op: 'logout', revision: first.revision }), /ACCOUNT_CHANGED/)
  assert.equal(state.writes, 0)
})

test('account changes are serialized and only confirmed by a matching read-back', async () => {
  const { store, state, transport } = fixture()
  const first = await store.perform({ op: 'login' })
  transport.edit = async () => { state.writes++ }
  const edit = { name: 'New', picture: '' }
  const request = store.perform({ op: 'edit', revision: first.revision, edit })
  await assert.rejects(store.perform({ op: 'restore' }), /ACCOUNT_BUSY/)
  const result = await request
  assert.equal(result.issue, 'unconfirmed')
  assert.equal(result.profile?.name, '小白')
  await assert.rejects(store.perform({ op: 'edit', revision: result.revision, edit }), /ACCOUNT_CHANGED/)
  assert.equal(state.writes, 1)
  const ready = await store.perform({ op: 'restore' })
  transport.revoke = async () => { throw new Error('ACCOUNT_WRITE_DENIED') }
  await assert.rejects(store.perform({ op: 'revoke', revision: ready.revision, id: state.device.id }), /ACCOUNT_WRITE_DENIED/)
  assert.equal(state.present, true)
  transport.revoke = async () => ({ device: { ...state.device, id: randomUUID(), revokedAt: 'today' } })
  assert.equal((await store.perform({ op: 'revoke', revision: ready.revision, id: state.device.id })).issue, 'unconfirmed')
})

test('transient restore, unavailable directory, stale authorization and incomplete logout are distinct', async () => {
  const { store, transport, state } = fixture()
  state.present = true
  const original = transport.read
  transport.read = async () => { throw new Error('offline') }
  assert.equal((await store.perform({ op: 'restore' })).issue, 'offline')
  assert.equal(state.present, true)
  transport.read = original
  transport.devices = async () => { throw new Error('timeout') }
  const partial = await store.perform({ op: 'restore' })
  assert.equal(partial.issue, 'directory')
  assert.equal(partial.profile?.name, '小白')
  transport.devices = async () => { throw new Error('ACCOUNT_EXPIRED') }
  const expired = await store.perform({ op: 'restore' })
  assert.equal(expired.profile, undefined)
  assert.equal(expired.issue, 'expired')
  transport.signOut = async () => { throw new Error('offline') }
  assert.equal((await store.perform({ op: 'logout', revision: expired.revision })).issue, 'logout')
  assert.equal(state.present, false)
})

test('strict account actions, image origins and stable avatar labels', () => {
  const revision = randomUUID()
  const action = (name: string, picture: string) => accountAction.safeParse({ op: 'edit', revision, edit: { name, picture } })
  assert.equal(action('  姓名  ', '').success, true)
  for (const name of ['  ', 'A\nB', 'A'.repeat(101)]) assert.equal(action(name, '').success, false)
  for (const url of ['https://a:b@example.test', 'http://example.test/', 'data:image/png;base64,a', 'file:///etc/test']) {
    assert.equal(action('Name', url).success, false)
    assert.equal(publicPicture(url), false)
  }
  for (const ip of ['127.0.0.1','169.254.169.254','10.0.0.5','172.31.1.2','192.168.1.1','::1']) assert.equal(avatarAddress(ip), false)
  assert.equal(avatarAddress('8.8.8.8'), true)
  assert.equal(accountAction.safeParse({ op: 'login', token: 'manual' }).success, false)
  assert.equal(accountAction.safeParse({ op: 'revoke', revision, id: '../current' }).success, false)
  assert.equal(initials('图标设计'), '图标')
  assert.equal(initials('Ada Lovelace'), 'AL')
  assert.equal(initials('🚲'), '?')
  assert.equal(avatarBackground('work:a'), avatarBackground('work:a'))
})

test('offline refresh retains this session read-only and denied access clears the projection', async () => {
  const { store, transport } = fixture()
  const live = await store.perform({ op: 'login' })
  transport.read = async () => { throw new Error('ACCOUNT_OFFLINE') }
  const cached = await store.perform({ op: 'restore' })
  assert.deepEqual(cached.profile, live.profile)
  assert.equal(cached.issue, 'offline')
  await assert.rejects(store.perform({ op: 'edit', revision: cached.revision, edit: {name:'test',picture:''} }), /ACCOUNT_CHANGED/)
  transport.read = async () => { throw new Error('ACCOUNT_RESTRICTED') }
  const denied = await store.perform({ op: 'restore' })
  assert.equal(denied.profile, undefined)
  assert.equal(denied.devices.length, 0)
})

test('changing an avatar only accepts bounded JPEG thumbnails and verifies normalized data', async () => {
  const { store, transport, state } = fixture()
  const live = await store.perform({ op: 'login' })
  await assert.rejects(store.perform({ op:'edit', revision:live.revision,
    edit:{name:'新名字',picture:'https://example.test/new.jpg'} }), /ACCOUNT_REJECTED/)
  const picture = 'data:image/jpeg;base64,/9j/2Q=='
  const edit = {name:'新名字',picture}
  const action = {op:'edit',revision:live.revision,edit} as const
  assert.equal(accountAction.safeParse(action).success,true)
  assert.equal(accountAction.safeParse({...action,edit:{...edit,picture:picture+'a'.repeat(60001)}}).success,false)
  transport.edit = async (_, updated, changed) => {
    assert.equal(changed, true)
    state.user.image = 'data:image/jpeg;base64,/9j/AQH/2Q=='
    state.user.name = updated.name
    return {name:updated.name,picture:state.user.image}
  }
  const result = await store.perform(action)
  assert.equal(result.issue,undefined)
  assert.equal(result.profile?.picture,state.user.image)
})
