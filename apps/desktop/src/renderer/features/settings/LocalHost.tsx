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
        notify(input.op==='removeAccount'?'已移除账号。':input.op==='renameAccount'?'账号名称已保存。':'已核对导入结果，请选择要使用的账号。')
        changed()
      }
    } catch(e) {
      edit(undefined)
      report(explain(e)+' 请先刷新账号列表核对状态。')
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
    <h3 className="subheading">Codex 账号</h3>
    <div className="group">
      <section><UserRound size={18}/><div><strong>{state?.pending ? '等待浏览器授权' : '在本机登录 Codex'}</strong>
        <span>使用官方授权页。完成后将在本机启用该账号。</span></div>
        {state?.pending ? <>
          <button disabled={busy} onClick={() => run('cancelLogin')}>取消</button>
          <button disabled={busy} onClick={() => run('account')}>检查登录结果</button>
        </> : <button className="primary" disabled={busy} onClick={() => run('login')}>登录 Codex</button>}
      </section>
      {state?.canImport && <section><div><strong>已有官方登录文件</strong>
        <span>手动选择本机 auth.json 文件，导入后由你决定何时启用。</span></div>
        <button disabled={busy || state.pending} onClick={()=>void manage({op:'importAccount',revision:state.revision,id:null})}>导入账号</button>
      </section>}
      {state?.accounts.map(row => <section key={row.id}>
        <div><strong>{row.alias || row.name}</strong>
          {row.alias && row.alias!==row.name && <span>{row.name}</span>}
          <span>{row.listingOnly ? '原生环境' : !row.ready || row.loginRequired ? '需要重新授权' :
            row.current && state.enabled ? '使用中' : '可以启用'}{row.sessions>0 && ' · 已绑定 '+row.sessions+' 个会话'}</span>
          <div className="session-tools">
            {state.canRename && <button disabled={busy || state.pending} onClick={()=>edit(row)}>重命名</button>}
            {state.canImport && row.canLogin && <button disabled={busy || state.pending}
              onClick={()=>void manage({op:'importAccount',id:row.id,revision:state.revision})}>更新凭据</button>}
            {row.canDelete && !row.current && <button disabled={busy || state.pending}
              onClick={()=>void manage({op:'removeAccount',id:row.id,revision:state.revision,listingOnly:row.listingOnly})}>
              {row.listingOnly?'从列表移除':'移除账号'}</button>}
          </div>
        </div>
        {row.ready && (!row.current || !state.enabled) && <button disabled={busy || state.pending}
          onClick={() => run('select', row.id)}>设为当前账号</button>}
        {row.canLogin && <button disabled={busy || state.pending} onClick={() => run('login', row.id)}>重新授权</button>}
      </section>)}
    </div>
    {state && editing && <Modal label="重命名 Codex 账号" close={()=>{if(!busy)edit(undefined)}}>
      <form className="operation-panel" onSubmit={event=>{
        event.preventDefault()
        const name=String(new FormData(event.currentTarget).get('name')).trim()
        if(name)void manage({op:'renameAccount',id:editing.id,revision:state.revision,name})
      }}>
        <label>账号名称<input name="name" required maxLength={80} defaultValue={editing.alias || editing.name}/></label>
        <footer><button type="button" disabled={busy} onClick={()=>edit(undefined)}>取消</button>
          <button type="submit" className="primary" disabled={busy}>保存名称</button></footer>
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
      <div><strong>{cloud ? '同账号云端访问' : writable ? '远程任务与项目 · SSH' : '停机只读浏览'}</strong>
        <span>{cloud ? state?.connected ? '已上线，同账号设备自动连接' :
          state?.update === 'client' ? '请更新本机 Corptie' : state?.update === 'cloud' ? '请更新 Corptie Cloud' :
          state?.enabled ? '正在连接同账号设备…' : '登录 Corptie Cloud 后自动连接同账号设备。' :
          scope === 'workspace' ? (state?.unavailable ? '本机 SSH 连接服务不可用。' : '首次使用需配置 Windows OpenSSH，可能需要管理员确认并重启 SSH 服务。') :
          state?.unavailable ? '原目录不可用，已暂停共享。请核对目录后重新启用。' :
          state?.enabled ? state.roots.join('、') :
            '应用退出后，已授权设备仍可通过 SSH 浏览指定目录。'}</span></div>
      {scope === 'workspace' && <button disabled={busy} onClick={() => run('enable')}>配置 OpenSSH</button>}
      {state?.enabled && scope === 'directory' && <button disabled={busy} onClick={() => run('invite')}>生成授权码</button>}
      {state && scope === 'directory' && <button disabled={busy} onClick={() => run(state.enabled || state.unavailable ? 'disable' : 'enable')}>
        {state.enabled || state.unavailable ? '关闭并撤销授权' : '选择目录并启用'}</button>}
    </section>
    {invite && <section><div><strong>授权码 · {new Date(invite.expires).toLocaleTimeString()} 到期</strong>
      <span>{invite.code}</span></div><button onClick={() => window.desktop.copy(invite.code)}>复制</button></section>}
    {error && <Status error={error} retry={() => run('status')}/>}
  </>
}

export function LocalHost() {
  return <>
    <h3 className="subheading">本机与远程访问</h3>
    <div className="group">
      <section><Laptop size={18}/><div><strong>本机后端已连接</strong>
        <span>随 Corptie 启动和退出。云端访问无需 OpenSSH。</span></div></section>
      <Access scope="cloud"/>
      <Access scope="workspace"/>
      <Access scope="directory"/>
    </div>
    <p className="caption">同账号设备会自动互连。远程操作连接可管理项目、资源、工作区文件和设置，使用当前 Windows 账户的权限。停机只读浏览仅限指定目录。</p>
  </>
}
