import { uiText } from '../../../bridge/locale'
import { useEffect, useRef, useState } from 'react'
import { FolderOpen, Laptop, Monitor, UserRound } from 'lucide-react'
import type { Desktop, LoginState, ShareScope, Sharing } from '../../../bridge/api'
import type {EngineSetup} from '../../../bridge/engineSetup'
import { explain, Modal, Status } from '../../ui/common'

export function CodexAccounts({ changed }: { changed: () => void }) {
  const [state, set] = useState<LoginState>()
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  const [editing,edit]=useState<LoginState['accounts'][number]>()
  const [note,notify]=useState('')
  const changing=useRef(false)
  async function manage(input:EngineSetup) {
    if(busy || changing.current)return
    changing.current=true
    wait(true);report('');notify('')
    try {
      const result=await window.desktop.engineSetup(input)
      if(result==='updated'){
        edit(undefined)
        set(await window.desktop.codex('account'))
        notify(input.op==='removeAccount'?uiText('已移除账号。', "Account removed."):input.op==='renameAccount'?uiText('账号名称已保存。', "Account name saved."):uiText('已核对导入结果，请选择要使用的账号。', "Import checked. Choose the account to use."))
        changed()
      }
    } catch(e) {
      edit(undefined)
      report(explain(e)+uiText(' 请先刷新账号列表核对状态。', " Refresh the account list to confirm status."))
    } finally {changing.current=false;wait(false)}
  }
  async function run(...args: Parameters<Desktop['codex']>) {
    if (busy || changing.current) return
    wait(true)
    report('')
    notify('')
    try {
      const next = await window.desktop.codex(...args)
      set(next)
      if (args[0] === 'select' || (state?.pending && !next.pending)) changed()
    } catch (e) {
      report(explain(e))
      if (state?.pending) set({ ...state, pending: false })
    } finally { wait(false) }
  }
  useEffect(() => { void run('account') }, [])
  useEffect(() => {
    if (!state?.pending || busy) return
    const check = () => void run('account')
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [state, busy])
  return <>
    <h3 className="subheading">{uiText("Codex 账号", "Codex accounts")}</h3>
    <div className="group">
      <section><UserRound size={18}/><div><strong>{state?.pending ? uiText('等待浏览器授权', "Waiting for browser authorization") : uiText('在本机登录 Codex', "Sign in to Codex here")}</strong>
        <span>{uiText("使用官方授权页。完成后将在本机启用该账号。", "Use the official authorization page. This account will be enabled locally on completion.")}</span></div>
        {state?.pending ? <>
          <button disabled={busy} onClick={() => run('cancelLogin')}>{uiText("取消", "Cancel")}</button>
          <button disabled={busy} onClick={() => run('account')}>{uiText("检查登录结果", "Check sign-in")}</button>
        </> : <button className="primary" disabled={busy} onClick={() => run('login')}>{uiText("登录 Codex", "Sign in to Codex")}</button>}
      </section>
      {state?.canImport && <section><div><strong>{uiText("已有官方登录文件", "Existing official sign-in file")}</strong>
        <span>{uiText("手动选择本机 auth.json 文件，导入后由你决定何时启用。", "Select a local auth.json file. Choose when to enable the imported account.")}</span></div>
        <button disabled={busy || state.pending} onClick={()=>void manage({op:'importAccount',revision:state.revision,id:null})}>{uiText("导入账号", "Import account")}</button>
      </section>}
      {state?.accounts.map(row => <section key={row.id}>
        <div><strong>{row.alias || row.name}</strong>
          {row.alias && row.alias!==row.name && <span>{row.name}</span>}
          <span>{row.listingOnly ? uiText('原生环境', "Native environment") : !row.ready || row.loginRequired ? uiText('需要重新授权', "Reauthorization required") :
            row.current && state.enabled ? uiText('使用中', "Active") : uiText('可以启用', "Ready to enable")}{row.sessions>0 && uiText(' · 已绑定 ', " · Bound to ")+row.sessions+uiText(' 个会话', " sessions")}</span>
          <div className="session-tools">
            {state.canRename && <button disabled={busy || state.pending} onClick={()=>edit(row)}>{uiText("重命名", "Rename")}</button>}
            {state.canImport && row.canLogin && <button disabled={busy || state.pending}
              onClick={()=>void manage({op:'importAccount',id:row.id,revision:state.revision})}>{uiText("更新凭据", "Update credentials")}</button>}
            {row.canDelete && !row.current && <button disabled={busy || state.pending}
              onClick={()=>void manage({op:'removeAccount',id:row.id,revision:state.revision,listingOnly:row.listingOnly})}>
              {row.listingOnly?uiText('从列表移除', "Remove from list"):uiText('移除账号', "Remove account")}</button>}
          </div>
        </div>
        {row.ready && (!row.current || !state.enabled) && <button disabled={busy || state.pending}
          onClick={() => run('select', row.id)}>{uiText("设为当前账号", "Set current account")}</button>}
        {row.canLogin && <button disabled={busy || state.pending} onClick={() => run('login', row.id)}>{uiText("重新授权", "Reauthorize")}</button>}
      </section>)}
    </div>
    {state && editing && <Modal label={uiText("重命名 Codex 账号", "Rename Codex account")} close={()=>{if(!busy)edit(undefined)}}>
      <form className="operation-panel" onSubmit={event=>{
        event.preventDefault()
        const name=String(new FormData(event.currentTarget).get('name')).trim()
        if(name)void manage({op:'renameAccount',id:editing.id,revision:state.revision,name})
      }}>
        <label>{uiText("账号名称", "Account name")}<input name="name" required maxLength={80} defaultValue={editing.alias || editing.name}/></label>
        <footer><button type="button" disabled={busy} onClick={()=>edit(undefined)}>{uiText("取消", "Cancel")}</button>
          <button type="submit" className="primary" disabled={busy}>{uiText("保存名称", "Save name")}</button></footer>
      </form>
    </Modal>}
    {note && <p role="status">{note}</p>}
    {error && <Status error={error} retry={() => run('account')}/>}
  </>
}

export function Access({ scope }: { scope: ShareScope | 'cloud' }) {
  const cloud = scope === 'cloud'
  const writable = scope !== 'directory'
  const [state, set] = useState<Sharing>()
  const [invite, offer] = useState<{ code: string; expires: number }>()
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  async function run(action: 'status' | 'enable' | 'disable' | 'invite') {
    if (busy) return
    wait(true)
    report('')
    try {
      if (action === 'invite') { if (scope === 'directory') offer(await window.desktop.invitation(scope)) }
      else {
        const result = await window.desktop.sharing(scope, action)
        if (result) { set(result); offer(undefined) }
      }
    } catch (e) { report(explain(e)) }
    finally { wait(false) }
  }
  useEffect(() => {
    let active = true
    const read = () => void window.desktop.sharing(scope, 'status')
      .then(s => { if (active && s) set(s) }).catch(e => { if (active) report(explain(e)) })
    read()
    const off = cloud ? window.desktop.onEvent(e => { if (e.kind === 'cloudSharingChanged') read() }) : undefined
    return () => { active = false; off?.() }
  }, [scope, cloud])
  useEffect(() => {
    if (!invite) return
    const timer = setTimeout(() => offer(undefined), Math.max(0, invite.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [invite])
  return <>
    <section>{writable ? <Monitor size={18}/> : <FolderOpen size={18}/>}
      <div><strong>{cloud ? uiText('同账号云端访问', "Cloud access for this account") : writable ? uiText('远程任务与项目 · SSH', "Remote tasks and projects · SSH") : uiText('停机只读浏览', "Offline read-only browsing")}</strong>
        <span>{cloud ? state?.connected ? uiText('已上线，同账号设备自动连接', "Online, same-account devices connect automatically") :
          state?.update === 'client' ? uiText('请更新本机 Corptie', "Update Corptie on this PC") : state?.update === 'cloud' ? uiText('请更新 Corptie Cloud', "Update Corptie Cloud") :
          state?.enabled ? uiText('正在连接同账号设备…', "Connecting to devices on this account…") : uiText('登录 Corptie Cloud 后自动连接同账号设备。', "Sign in to Corptie Cloud to connect devices automatically.") :
          scope === 'workspace' ? (state?.unavailable ? uiText('本机 SSH 连接服务不可用。', "Local SSH service unavailable.") : uiText('首次使用需配置 Windows OpenSSH，可能需要管理员确认并重启 SSH 服务。', "First use requires Windows OpenSSH setup, which may require administrator approval and an SSH service restart.")) :
          state?.unavailable ? uiText('原目录不可用，已暂停共享。请核对目录后重新启用。', "Sharing paused. Verify the original folder and enable sharing again.") :
          state?.enabled ? state.roots.join('、') :
            uiText('应用退出后，已授权设备仍可通过 SSH 浏览指定目录。', "Authorized devices can browse selected folders via SSH after the app exits.")}</span></div>
      {scope === 'workspace' && <button disabled={busy} onClick={() => run('enable')}>{uiText("配置 OpenSSH", "Configure OpenSSH")}</button>}
      {state?.enabled && scope === 'directory' && <button disabled={busy} onClick={() => run('invite')}>{uiText("生成授权码", "Generate code")}</button>}
      {state && scope === 'directory' && <button disabled={busy} onClick={() => run(state.enabled || state.unavailable ? 'disable' : 'enable')}>
        {state.enabled || state.unavailable ? uiText('关闭并撤销授权', "Disable and revoke access") : uiText('选择目录并启用', "Choose folder and enable")}</button>}
    </section>
    {invite && <section><div><strong>{uiText("授权码 ·", "Authorization code ·")} {new Date(invite.expires).toLocaleTimeString()} {uiText("到期", "Expires")}</strong>
      <span>{invite.code}</span></div><button onClick={() => window.desktop.copy(invite.code)}>{uiText("复制", "Copy")}</button></section>}
    {error && <Status error={error} retry={() => run('status')}/>}
  </>
}

export function LocalHost() {
  return <>
    <h3 className="subheading">{uiText("本机与远程访问", "Local and remote access")}</h3>
    <div className="group">
      <section><Laptop size={18}/><div><strong>{uiText("本机后端已连接", "Local backend connected")}</strong>
        <span>{uiText("随 Corptie 启动和退出。云端访问无需 OpenSSH。", "Starts and stops with Corptie. Cloud access does not require OpenSSH.")}</span></div></section>
      <Access scope="cloud"/>
      <Access scope="workspace"/>
      <Access scope="directory"/>
    </div>
    <p className="caption">{uiText("同账号设备会自动互连。远程操作连接可管理项目、资源、工作区文件和设置，使用当前 Windows 账户的权限。停机只读浏览仅限指定目录。", "Devices on the same account connect automatically. Remote access can manage projects, resources, workspace files and settings with the current Windows account permissions. Offline browsing is limited to selected folders.")}</p>
  </>
}
