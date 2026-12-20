import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { CircleUserRound, RefreshCw } from 'lucide-react'
import { DeviceBadge } from '../../ui/DeviceBadge'
import type { Account, AccountAction, AccountDevice, ProfileEdit } from '../../../bridge/account'
import { Avatar, explain, IconButton, Modal } from '../../ui/common'
import { Confirm, date } from '../management/Panel'

const feedback = {
  offline: '暂时无法读取账号，检查网络后可重试恢复。',
  expired: '登录已失效，请重新登录。',
  restricted: '当前账号未获授权，请检查账号权限后重试。',
  directory: '暂时无法读取账号设备，请刷新后重试。',
  unconfirmed: '未能核实修改结果，请先刷新账号核对，避免重复提交。',
  logout: '已清除本机登录信息，但未收到服务器退出确认。',
  clear: '清除本机登录信息失败，请重试退出。'
}

function useProfile() {
  const [state, update] = useState<Account>()
  const [busy, pending] = useState(true)
  const [error, fail] = useState('')
  const [image, show] = useState<{ owner: string; data: string }>()
  const lock = useRef(false)
  const run = useCallback(async (input: AccountAction) => {
    if (lock.current) return false
    lock.current = true
    pending(true)
    fail('')
    try {
      const result = await window.desktop.account(input)
      update(result)
      return true
    } catch (e) { fail(explain(e)); return false }
    finally { lock.current = false; pending(false) }
  }, [])
  const refresh = useCallback(() => void run({ op: 'restore' }), [run])
  useEffect(() => {
    refresh()
    window.addEventListener('online', refresh)
    return () => window.removeEventListener('online', refresh)
  }, [refresh])
  useEffect(() => {
    let valid = true
    show(undefined)
    if (state?.profile?.picture) {
      const owner = state.revision
      void window.desktop.accountPicture(owner).then(data => {
        if (valid) show({ owner, data })
      }).catch(() => { /* The same fallback avatar remains visible in both locations. */ })
    }
    return () => { valid = false }
  }, [state])
  const profile = state?.profile
  const name = profile ? profile.name || '我的账号' : busy ? '正在加载…' : state?.issue === 'expired' ? '请重新登录' :
    state?.issue === 'offline' ? '账号暂不可用' : '登录账号'
  const avatar = image && image.owner === state?.revision ? image.data : undefined
  return { state, name, profile, avatar, busy, run, refresh, error: error || (state?.issue && feedback[state.issue]) }
}
const Context = createContext<ReturnType<typeof useProfile> | null>(null)
export function AccountProvider({ children }: { children: ReactNode }) {
  const account = useProfile()
  return <Context.Provider value={account}>{children}</Context.Provider>
}
function useAccount() { return useContext(Context)! }

export function AccountIdentity({ detail = false }: { detail?: boolean }) {
  const { name, profile, avatar } = useAccount()
  return <>
    <span className="account-avatar" aria-hidden="true">
      {profile ? <Avatar seed={profile.email} name={name} url={avatar}/> : <CircleUserRound/>}
    </span>
    <span className="clip account-name">{name}
      {detail && <small className="clip">{profile?.email || '我的账号'}</small>}
    </span>
  </>
}
function Edit({ initial, revision, close }: { initial: ProfileEdit; revision: string; close: () => void }) {
  const { busy, run, error } = useAccount()
  const [name, edit] = useState(initial.name)
  const [picture, setPicture] = useState(initial.picture)
  const [invalid, alert] = useState('')
  function submit() {
    const value = picture.trim()
    if (!name.trim()) return alert('请填写用户名。')
    if (value) {
      try {
        const url = new URL(value)
        if (url.protocol !== 'https:' || url.username || url.password || new TextEncoder().encode(value).length > 2048) throw new Error()
      } catch { return alert('请填写不含登录信息的 HTTPS 头像地址，或留空。') }
    }
    alert('')
    void run({ op: 'edit', revision, edit: { name: name.trim(), picture: value } }).then(done => { if (done) close() })
  }
  return <Modal label="编辑资料" close={() => { if (!busy) close() }}>
    <form onSubmit={e => { e.preventDefault(); submit() }}>
      <fieldset disabled={busy}>
        <label>用户名<input required maxLength={100} autoFocus value={name} onChange={e => edit(e.target.value)}/></label>
        <label>头像地址<input maxLength={2048} value={picture} placeholder="公开 HTTPS 图片地址，留空使用默认头像"
          onChange={e => setPicture(e.target.value)}/></label>
        <p className="caption">请在 Cloud 登录页验证同一账号，核对后确认保存。</p>
        {(invalid || error) && <p role="alert" className="warning">{invalid || error}</p>}
        <footer><button type="button" onClick={close}>取消</button>
          <button type="submit" className="primary" disabled={name.trim() === initial.name && picture.trim() === initial.picture}>
            {busy ? '正在验证…' : '验证账号'}</button></footer>
      </fieldset>
    </form>
  </Modal>
}
function DeviceList({ preview, manage }: { preview?: boolean; manage?: () => void }) {
  const { state, run, busy } = useAccount()
  const [revoke, confirm] = useState<{ revision: string; item: AccountDevice }>()
  if (!state?.profile) return null
  const { devices, revision } = state
  const names = new Map<string, number>()
  for (const d of devices) names.set(d.displayName, (names.get(d.displayName) ?? 0) + 1)
  const label = (d: AccountDevice) => d.displayName + (names.get(d.displayName)! > 1 ? ' · ' + d.id.slice(0,8) : '')
  const available = !state.issue
  return <>
    <h3 className="subheading">账号设备{available && ' · ' + devices.length}</h3>
    <div className="group">
      {available && (preview ? devices.slice(0,3) : devices).map(item => {
        const icon = item.deviceIcon ?? (item.kind === 'mac' ? 'mac' : 'mobile')
        return <section key={item.id}><DeviceBadge id={item.id} icon={icon}/><div><strong>{label(item)}</strong>
          <span>已登记 · 最近在线 {date(item.lastSeenAt)}</span></div>
          {!preview && <button disabled={busy} onClick={() => confirm({ revision, item })}>撤销设备</button>}</section>
      })}
      {!available ? <section>请刷新账号后核对设备。</section> : !devices.length && <section>暂无已登记设备</section>}
      {manage && <section><button onClick={manage}>管理设备</button></section>}
    </div>
    <p className="caption">Cloud 登记不授予工作区访问权限。Windows 通过独立的局域网配对连接主机。</p>
    {revoke?.revision === revision && <Confirm title="撤销设备" close={() => confirm(undefined)}
      confirm={() => void run({ op: 'revoke', revision, id: revoke.item.id })}>
      撤销「{label(revoke.item)}」的 Cloud 授权并中断它的远程连接？
    </Confirm>}
  </>
}

export function AccountPage({ manage }: { manage: () => void }) {
  const { state, busy, error, profile, run, refresh } = useAccount()
  const [action, select] = useState<{ revision: string; op: 'edit' | 'logout' }>()
  const close = () => select(undefined)
  const canLogout = profile || state?.issue === 'clear' || state?.issue === 'offline' || state?.issue === 'restricted'
  return <>
    <h1>我的账号</h1>
    <div className="group account-summary">
      <section><AccountIdentity detail/>
        {profile && <button disabled={busy || state?.issue === 'unconfirmed'} onClick={() => select({ revision: state!.revision, op: 'edit' })}>编辑资料</button>}
        {!profile && <button disabled={busy} className="primary" onClick={() => void run({ op: 'login' })}>
          {busy ? '正在连接…' : '登录 Corptie Cloud'}</button>}
        <IconButton label="刷新账号" disabled={busy} onClick={refresh}><RefreshCw size={15}/></IconButton>
      </section>
      {profile && <section>邮箱验证<span>{profile.verified ? '已验证' : '尚未验证'}</span></section>}
    </div>
    {error && <p className="warning" role="alert">{error}<button disabled={busy} onClick={refresh}>重试</button></p>}
    {!profile && <p className="caption">登录后可以编辑账号资料、查看和管理 Cloud 设备。当前主机、演示模式与账号登录相互独立。</p>}
    <DeviceList preview manage={manage}/>
    {state && canLogout && <button className="logout" disabled={busy} onClick={() => select({ revision: state.revision, op: 'logout' })}>{profile ? '退出登录' : '清除本机登录信息'}</button>}
    {action && action.revision === state?.revision && (action.op === 'edit' && profile ?
      <Edit initial={profile} revision={action.revision} close={close}/> :
      <Confirm title="退出登录" close={close} confirm={() => void run({ op: 'logout', revision: action.revision })}>
        退出此客户端的 Corptie Cloud 账号？局域网配对和未发送的草稿将保留。
      </Confirm>)}
  </>
}

export function CloudDevices({ account }: { account: () => void }) {
  const { profile, busy, error, refresh } = useAccount()
  return <>
    <div className="device-actions">
      <button disabled={busy} onClick={account}>{profile ? '我的账号' : '登录账号'}</button>
      <button disabled={busy} onClick={refresh}>刷新账号设备</button>
    </div>
    {error && <p className="warning" role="alert">{error}</p>}
    <DeviceList/>
  </>
}
