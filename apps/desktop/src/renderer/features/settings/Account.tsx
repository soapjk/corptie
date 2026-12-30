import { uiText, uiLanguage } from '../../../bridge/locale'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { CalendarDays, CircleUserRound, Cloud, Lock, RefreshCw } from 'lucide-react'
import { DeviceBadge } from '../../ui/DeviceBadge'
import type { Account, AccountAction, AccountDevice, ProfileEdit } from '../../../bridge/account'
import { Avatar, explain, IconButton, Modal } from '../../ui/common'
import { Confirm } from '../management/Panel'

const feedback = {
  updateClient: uiText('连接协议版本不兼容，请更新本机 Corptie 后刷新。', "Protocol mismatch. Update Corptie on this computer and refresh."),
  updateCloud: uiText('连接协议版本不兼容，请联系管理员更新 Corptie Cloud 后刷新。', "Protocol mismatch. Ask your administrator to update Corptie Cloud and refresh."),
  offline: uiText('暂时无法读取账号，检查网络后可重试恢复。', "Account unavailable. Check your network and retry."),
  expired: uiText('登录已失效，请重新登录。', "Sign-in expired. Sign in again."),
  restricted: uiText('当前账号未获授权，请检查账号权限后重试。', "Account unauthorized. Check permissions."),
  directory: uiText('暂时无法读取账号设备，请刷新后重试。', "Unable to load account devices. Refresh to retry."),
  unconfirmed: uiText('未能核实修改结果，请先刷新账号核对，避免重复提交。', "Change unconfirmed. Refresh your account before resubmitting."),
  logout: uiText('已清除本机登录信息，但未收到服务器退出确认。', "Local sign-in cleared. Server sign-out unconfirmed."),
  clear: uiText('清除本机登录信息失败，请重试退出。', "Could not clear local sign-in. Try signing out again.")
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
  const name = profile ? profile.name || uiText('我的账号', "My account") : busy ? uiText('正在加载…', "Loading…") : state?.issue === 'expired' ? uiText('请重新登录', "Sign in again") :
    state?.issue === 'offline' ? uiText('账号暂不可用', "Account unavailable") : uiText('登录账号', "Sign in")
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
    <span className="clip account-name">{detail && !verification && profile && name === profile.email ? uiText('我的账号', "My account") : name}
      {detail && profile && <small className={verification ? undefined : 'clip'}>{profile.email}
        {verification && profile.verified !== undefined && <span className={profile.verified ? 'account-verified' : ''}>
          {profile.verified ? uiText('✓ 已验证', "✓ Verified") : uiText('尚未验证', "No verification yet")}</span>}</small>}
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
    } catch { alert(uiText('请选择 8 MB 以内的 JPG、PNG 或 WebP 图片。', "Choose a JPG, PNG or WebP image up to 8 MB.")) }
    finally { bitmap?.close(); pending(false) }
  }
  function submit() {
    const value = name.trim()
    if (!value || [...value].length > 100 || /[\p{Cc}\u2028\u2029]/u.test(value)) return alert(uiText('请填写 1 到 100 个字符的单行显示名。', "Use a single line of 1–100 characters."))
    alert('')
    void run({ op: 'edit', revision, edit: { name: value, picture } }).then(done => { if (done) close() })
  }
  return <Modal label={uiText("编辑资料", "Edit profile")} close={() => { if (!busy) close() }}>
    <form onSubmit={e => { e.preventDefault(); submit() }}>
      <fieldset disabled={busy || processing}>
        <div className="account-photo">
          <span className="account-avatar"><Avatar seed={initial.name} name={name} url={picture === initial.picture ? avatar : picture || undefined}/></span>
          <input hidden type="file" ref={file} accept="image/jpeg,image/png,image/webp" onChange={e => {
            const item = e.target.files?.[0]
            e.target.value = ''
            if (item) void choose(item)
          }}/>
          <button type="button" onClick={() => file.current?.click()}>{uiText("更换头像", "Change avatar")}</button>
          <button type="button" disabled={!picture} onClick={() => { setPicture(''); alert('') }}>{uiText("使用默认头像", "Use default avatar")}</button>
        </div>
        <label>{uiText("显示名", "Display name")}<input required autoFocus value={name} onChange={e => edit(e.target.value)}/></label>
        <p className="caption">{uiText("保存后，其他设备也会显示新资料。", "Other devices will display your saved profile.")}</p>
        {(invalid || error) && <p role="alert" className="warning">{invalid || error}</p>}
        <footer><button type="button" onClick={close}>{uiText("取消", "Cancel")}</button>
          <button type="submit" className="primary" disabled={name.trim() === initial.name && picture.trim() === initial.picture}>
            {busy ? uiText('正在保存…', "Saving…") : uiText('保存', "Save")}</button></footer>
      </fieldset>
    </form>
  </Modal>
}
function AccountDeviceRow({item, name, children}: {item: AccountDevice; name: string; children?: ReactNode}) {
  const icon = item.deviceIcon ?? (item.kind === 'windows' ? 'windows' : item.kind === 'mac' ? 'mac' :
    item.formFactor === 'tablet' ? 'ipad' : item.formFactor === 'phone' ? 'iphone' : item.kind === 'mobile' ? 'mobile' : 'computer')
  return <section><DeviceBadge id={item.id} icon={icon}/><div><strong>{name}</strong></div>
    <span>{item.createdAt ? new Date(item.createdAt).toLocaleDateString(uiLanguage) + uiText(' 登记', " Register") : uiText('已登记', "Registered")}</span>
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
  return <Modal label={uiText("允许哪些设备访问这台 Windows", "Allow devices to access this PC")} close={close}>
    {busy ? <p>{uiText("正在读取账号设备…", "Loading account devices…")}</p> : error ? <p role="alert">{error}</p> :
      !state?.profile ? <p>{uiText("请先登录 Corptie Cloud 账号。", "Sign in to Corptie Cloud first.")}</p> :
      !devices.length ? <p>{uiText("请先在 Mac、iPhone 或 iPad 登录同一账号。", "Sign in with the same account on your Mac, iPhone or iPad first.")}</p> :
      <><p>{uiText("选中的设备可以查看本机所有项目和会话，并执行任务。未勾选的设备将失去这台电脑的云端授权。", "Selected devices can view all local projects and sessions and run tasks. Other devices lose cloud access to this PC.")}</p>
        <div className="group">{devices.map(item => {
          const name = item.displayName + ' · ' + item.id.slice(0, 8)
          return <AccountDeviceRow key={item.id} item={item} name={name}>
            <input type="checkbox" aria-label={name} checked={selected.includes(item.id)}
              onChange={e => choose(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))}/>
          </AccountDeviceRow>
        })}</div>
        <p className="caption">{uiText("下一步选择可浏览和新建项目的目录。已有项目不受这个目录限制。", "Next, choose folders to browse and create projects in. Existing projects are unaffected.")}</p></>}
    <footer><button onClick={close}>{uiText("取消", "Cancel")}</button>
      <button className="primary" disabled={busy || !!error || !state?.profile || !ids.length}
        onClick={() => submit(ids)}>{uiText("选择目录", "Select folder")}</button></footer>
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
    <h3 className="subheading account-heading">{uiText("账号设备", "Account devices")}{available && ' · ' + devices.length}
      {manage && <button type="button" onClick={manage}>{uiText("管理设备", "Manage devices")}<span aria-hidden="true"> ›</span></button>}</h3>
    <div className="group">
      {available && (preview ? devices.slice(0,3) : devices).map(item =>
        <AccountDeviceRow key={item.id} item={item} name={label(item)}>
          {!preview && <button disabled={busy || !!state.issue} onClick={() => confirm({ revision, item })}>{uiText("撤销设备", "Revoke device")}</button>}
        </AccountDeviceRow>)}
      {!available ? <section>{uiText("请刷新账号后核对设备。", "Refresh the account to verify devices.")}</section> : !devices.length && <section>{uiText("暂无已登记设备", "No registered devices")}</section>}
    </div>
    <p className="caption">{preview && devices.length > 3 && uiText('仅显示前 3 台。', "First 3 devices shown.")}{uiText("在「设备接入」中允许同账号设备访问这台 Windows。撤销登记会断开该设备的云端连接。", "Allow devices on this account to access this PC under Devices. Revocation disconnects cloud access.")}</p>
    {revoke?.revision === revision && <Confirm title={uiText("撤销设备", "Revoke device")} close={() => confirm(undefined)}
      confirm={() => void run({ op: 'revoke', revision, id: revoke.item.id })}>
      {uiText("撤销「", "Revoke 「")}{label(revoke.item)}{uiText("」的 Cloud 授权并中断它的远程连接？", "」 Cloud access and disconnect its remote session?")}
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
        {profile && <button className="primary" disabled={busy || state?.issue === 'unconfirmed' || state?.issue === 'offline'} onClick={() => select({ revision: state!.revision, op: 'edit' })}>{uiText("编辑资料", "Edit profile")}</button>}
        {!profile && <button disabled={busy} className="primary" onClick={() => void run({ op: 'login' })}>
          {busy ? uiText('正在连接…', "Connecting…") : uiText('登录 Corptie Cloud', "Sign in to Corptie Cloud")}</button>}
        <IconButton label={uiText("刷新账号", "Refresh account")} disabled={busy} onClick={refresh}><RefreshCw size={15}/></IconButton>
      </section>
    </div>
    {error && <p className="warning" role="alert">{error}<button disabled={busy} onClick={refresh}>{uiText("重试", "Retry")}</button></p>}
    {!profile && <p className="caption">{uiText("登录后可管理账号设备，在「设备接入」中开启这台电脑的云端访问。", "Sign in to manage devices and enable cloud access to this PC under Devices.")}</p>}
    {profile && state && <>
      {children}
      <h3 className="subheading">{uiText("账号与安全", "Account and security")}</h3>
      <div className="group account-security">
        <section><Cloud size={18}/>{uiText("云端资料", "Cloud data")}<button onClick={() => select({ revision: state.revision, op: 'scope' })}>{uiText("查看保管范围", "View stored data")}<span aria-hidden="true"> ›</span></button></section>
        <section><Lock size={18}/>{uiText("登录密码", "Sign-in password")}<button disabled={busy || state.issue === 'offline'}
          onClick={() => void run({op:'recover',revision:state.revision})}>{uiText("重置密码", "Reset password")}</button></section>
        {profile.createdAt && Number.isFinite(Date.parse(profile.createdAt)) &&
          <section><CalendarDays size={18}/>{uiText("注册时间", "Registered")}<span>{new Date(profile.createdAt).toLocaleDateString(uiLanguage,{dateStyle:'long'})}</span></section>}
      </div>
    </>}
    <DeviceList preview manage={manage}/>
    {state && canLogout && <button className="logout" disabled={busy} onClick={() => select({ revision: state.revision, op: 'logout' })}>{profile ? uiText('退出登录', "Sign out") : uiText('清除本机登录信息', "Clear local sign-in")}</button>}
    {action && action.revision === state?.revision && (action.op === 'scope' ?
      <Modal label={uiText("云端保管范围", "What the cloud stores")} close={close}>
        <p>{uiText("个人资料包括显示名和头像，使用同一账号登录后可在各设备查看。", "Your profile includes your display name and avatar and is visible on devices signed in to this account.")}</p>
        <p>{uiText("Cloud 维护账号标识、登录邮箱、验证状态和注册时间，密码由登录服务单独管理。", "Cloud maintains your account ID, email, verification and registration date. The sign-in service manages passwords separately.")}</p>
        <p>{uiText("Cloud 登记设备名称、类型、登记时间和授权记录，可在“管理设备”中撤销。", "Cloud records device names, types, registration dates and permissions. Revoke access in Manage devices.")}</p>
        <p className="caption">{uiText("项目文件、会话、记忆、模型服务密钥和局域网配对不随账号资料同步。", "Project files, sessions, memories, model API keys and local network pairings do not sync with your account profile.")}</p>
      </Modal> : action.op === 'edit' && profile ?
      <Edit initial={profile} revision={action.revision} close={close}/> :
      <Confirm title={uiText("退出登录", "Sign out")} close={close} confirm={() => void run({ op: 'logout', revision: action.revision })}>
        {uiText("退出此客户端的 Corptie Cloud 账号？局域网配对和未发送的草稿将保留。", "Sign out of Corptie Cloud on this client? LAN pairings and unsent drafts will be retained.")}
      </Confirm>)}
  </>
}

export function CloudDevices({ account }: { account: () => void }) {
  const { profile, busy, error, refresh } = useAccount()
  return <>
    <div className="device-actions">
      <button disabled={busy} onClick={account}>{profile ? uiText('我的账号', "My account") : uiText('登录账号', "Sign in")}</button>
      <button disabled={busy} onClick={refresh}>{uiText("刷新账号设备", "Refresh account devices")}</button>
    </div>
    {error && <p className="warning" role="alert">{error}</p>}
    <DeviceList/>
  </>
}
