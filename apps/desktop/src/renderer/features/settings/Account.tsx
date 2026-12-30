import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { CalendarDays, CircleUserRound, Cloud, Lock, RefreshCw } from 'lucide-react'
import { DeviceBadge } from '../../ui/DeviceBadge'
import type { Account, AccountAction, AccountDevice, ProfileEdit } from '../../../bridge/account'
import { Avatar, explain, IconButton, Modal } from '../../ui/common'
import { Confirm } from '../management/Panel'

const feedback = {
  updateClient: '连接协议版本不兼容，请更新本机 Corptie 后刷新。',
  updateCloud: '连接协议版本不兼容，请联系管理员更新 Corptie Cloud 后刷新。',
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

export function AccountIdentity({ detail = false, verification = false }: { detail?: boolean; verification?: boolean }) {
  const { name, profile, avatar } = useAccount()
  return <>
    <span className="account-avatar" aria-hidden="true">
      {profile ? <Avatar seed={profile.email} name={name} url={avatar}/> : <CircleUserRound/>}
    </span>
    <span className="clip account-name">{detail && !verification && profile && name === profile.email ? '我的账号' : name}
      {detail && profile && <small className={verification ? undefined : 'clip'}>{profile.email}
        {verification && profile.verified !== undefined && <span className={profile.verified ? 'account-verified' : ''}>
          {profile.verified ? '✓ 已验证' : '尚未验证'}</span>}</small>}
    </span>
  </>
}
function Edit({ initial, revision, close }: { initial: ProfileEdit; revision: string; close: () => void }) {
  const { busy, run, error, avatar } = useAccount()
  const [name, edit] = useState(initial.name)
  const [picture, setPicture] = useState(initial.picture)
  const [invalid, alert] = useState('')
  const [processing, pending] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  async function choose(blob: File) {
    pending(true)
    let bitmap: ImageBitmap | undefined
    try {
      if (blob.size > 8388608 || !['image/jpeg','image/png','image/webp'].includes(blob.type)) throw new Error()
      bitmap = await createImageBitmap(blob)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 192
      const side = Math.min(bitmap.width, bitmap.height)
      canvas.getContext('2d')!.drawImage(bitmap, (bitmap.width-side)/2, (bitmap.height-side)/2, side, side, 0, 0, 192, 192)
      const data = canvas.toDataURL('image/jpeg', .82)
      if (data.length > 60023) throw new Error()
      setPicture(data)
      alert('')
    } catch { alert('请选择 8 MB 以内的 JPG、PNG 或 WebP 图片。') }
    finally { bitmap?.close(); pending(false) }
  }
  function submit() {
    const value = name.trim()
    if (!value || [...value].length > 100 || /[\p{Cc}\u2028\u2029]/u.test(value)) return alert('请填写 1 到 100 个字符的单行显示名。')
    alert('')
    void run({ op: 'edit', revision, edit: { name: value, picture } }).then(done => { if (done) close() })
  }
  return <Modal label="编辑资料" close={() => { if (!busy) close() }}>
    <form onSubmit={e => { e.preventDefault(); submit() }}>
      <fieldset disabled={busy || processing}>
        <div className="account-photo">
          <span className="account-avatar"><Avatar seed={initial.name} name={name} url={picture === initial.picture ? avatar : picture || undefined}/></span>
          <input hidden type="file" ref={file} accept="image/jpeg,image/png,image/webp" onChange={e => {
            const item = e.target.files?.[0]
            e.target.value = ''
            if (item) void choose(item)
          }}/>
          <button type="button" onClick={() => file.current?.click()}>更换头像</button>
          <button type="button" disabled={!picture} onClick={() => { setPicture(''); alert('') }}>使用默认头像</button>
        </div>
        <label>显示名<input required autoFocus value={name} onChange={e => edit(e.target.value)}/></label>
        <p className="caption">保存后，其他设备也会显示新资料。</p>
        {(invalid || error) && <p role="alert" className="warning">{invalid || error}</p>}
        <footer><button type="button" onClick={close}>取消</button>
          <button type="submit" className="primary" disabled={name.trim() === initial.name && picture.trim() === initial.picture}>
            {busy ? '正在保存…' : '保存'}</button></footer>
      </fieldset>
    </form>
  </Modal>
}
function AccountDeviceRow({item, name, children}: {item: AccountDevice; name: string; children?: ReactNode}) {
  const icon = item.deviceIcon ?? (item.kind === 'windows' ? 'windows' : item.kind === 'mac' ? 'mac' :
    item.formFactor === 'tablet' ? 'ipad' : item.formFactor === 'phone' ? 'iphone' : item.kind === 'mobile' ? 'mobile' : 'computer')
  return <section><DeviceBadge id={item.id} icon={icon}/><div><strong>{name}</strong></div>
    <span>{item.createdAt ? new Date(item.createdAt).toLocaleDateString('zh-CN') + ' 登记' : '已登记'}</span>
    {children}</section>
}

export function CloudPeerPicker({trusted, close, submit}: {
  trusted: string[]; close: () => void; submit: (ids: string[]) => void
}) {
  const {state, error, busy, refresh} = useAccount()
  const [selected, choose] = useState(trusted)
  useEffect(refresh, [refresh])
  const devices = state?.devices.filter(item => item.relay?.client?.includes('approval')) ?? []
  const ids = devices.filter(item => selected.includes(item.id)).map(item => item.id)
  return <Modal label="允许哪些设备访问这台 Windows" close={close}>
    {busy ? <p>正在读取账号设备…</p> : error ? <p role="alert">{error}</p> :
      !state?.profile ? <p>请先登录 Corptie Cloud 账号。</p> :
      !devices.length ? <p>请先在 Mac、iPhone 或 iPad 登录同一账号。</p> :
      <><p>选中的设备可以查看本机所有项目和会话，并执行任务。未勾选的设备将失去这台电脑的云端授权。</p>
        <div className="group">{devices.map(item => {
          const name = item.displayName + ' · ' + item.id.slice(0, 8)
          return <AccountDeviceRow key={item.id} item={item} name={name}>
            <input type="checkbox" aria-label={name} checked={selected.includes(item.id)}
              onChange={e => choose(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))}/>
          </AccountDeviceRow>
        })}</div>
        <p className="caption">下一步选择可浏览和新建项目的目录。已有项目不受这个目录限制。</p></>}
    <footer><button onClick={close}>取消</button>
      <button className="primary" disabled={busy || !!error || !state?.profile || !ids.length}
        onClick={() => submit(ids)}>选择目录</button></footer>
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
  const available = !state.issue || state.issue === 'offline'
  return <>
    <h3 className="subheading account-heading">账号设备{available && ' · ' + devices.length}
      {manage && <button type="button" onClick={manage}>管理设备<span aria-hidden="true"> ›</span></button>}</h3>
    <div className="group">
      {available && (preview ? devices.slice(0,3) : devices).map(item =>
        <AccountDeviceRow key={item.id} item={item} name={label(item)}>
          {!preview && <button disabled={busy || !!state.issue} onClick={() => confirm({ revision, item })}>撤销设备</button>}
        </AccountDeviceRow>)}
      {!available ? <section>请刷新账号后核对设备。</section> : !devices.length && <section>暂无已登记设备</section>}
    </div>
    <p className="caption">{preview && devices.length > 3 && '仅显示前 3 台。'}在「设备接入」中允许同账号设备访问这台 Windows。撤销登记会断开该设备的云端连接。</p>
    {revoke?.revision === revision && <Confirm title="撤销设备" close={() => confirm(undefined)}
      confirm={() => void run({ op: 'revoke', revision, id: revoke.item.id })}>
      撤销「{label(revoke.item)}」的 Cloud 授权并中断它的远程连接？
    </Confirm>}
  </>
}

export function AccountPage({ manage, children }: { manage: () => void; children?: ReactNode }) {
  const { state, busy, error, profile, run, refresh } = useAccount()
  const [action, select] = useState<{ revision: string; op: 'edit' | 'logout' | 'scope' }>()
  const close = () => select(undefined)
  const canLogout = profile || state?.issue === 'clear' || state?.issue === 'offline' || state?.issue === 'restricted'
  return <>
    <div className="group account-summary">
      <section><AccountIdentity detail verification/>
        {profile && <button className="primary" disabled={busy || state?.issue === 'unconfirmed' || state?.issue === 'offline'} onClick={() => select({ revision: state!.revision, op: 'edit' })}>编辑资料</button>}
        {!profile && <button disabled={busy} className="primary" onClick={() => void run({ op: 'login' })}>
          {busy ? '正在连接…' : '登录 Corptie Cloud'}</button>}
        <IconButton label="刷新账号" disabled={busy} onClick={refresh}><RefreshCw size={15}/></IconButton>
      </section>
    </div>
    {error && <p className="warning" role="alert">{error}<button disabled={busy} onClick={refresh}>重试</button></p>}
    {!profile && <p className="caption">登录后可管理账号设备，在「设备接入」中开启这台电脑的云端访问。</p>}
    {profile && state && <>
      {children}
      <h3 className="subheading">账号与安全</h3>
      <div className="group account-security">
        <section><Cloud size={18}/>云端资料<button onClick={() => select({ revision: state.revision, op: 'scope' })}>查看保管范围<span aria-hidden="true"> ›</span></button></section>
        <section><Lock size={18}/>登录密码<button disabled={busy || state.issue === 'offline'}
          onClick={() => void run({op:'recover',revision:state.revision})}>重置密码</button></section>
        {profile.createdAt && Number.isFinite(Date.parse(profile.createdAt)) &&
          <section><CalendarDays size={18}/>注册时间<span>{new Date(profile.createdAt).toLocaleDateString('zh-CN',{dateStyle:'long'})}</span></section>}
      </div>
    </>}
    <DeviceList preview manage={manage}/>
    {state && canLogout && <button className="logout" disabled={busy} onClick={() => select({ revision: state.revision, op: 'logout' })}>{profile ? '退出登录' : '清除本机登录信息'}</button>}
    {action && action.revision === state?.revision && (action.op === 'scope' ?
      <Modal label="云端保管范围" close={close}>
        <p>个人资料包括显示名和头像，使用同一账号登录后可在各设备查看。</p>
        <p>Cloud 维护账号标识、登录邮箱、验证状态和注册时间，密码由登录服务单独管理。</p>
        <p>Cloud 登记设备名称、类型、登记时间和授权记录，可在“管理设备”中撤销。</p>
        <p className="caption">项目文件、会话、记忆、模型服务密钥和局域网配对不随账号资料同步。</p>
      </Modal> : action.op === 'edit' && profile ?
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
