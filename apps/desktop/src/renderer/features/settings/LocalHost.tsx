import { useEffect, useState } from 'react'
import { FolderOpen, Laptop, Monitor, UserRound } from 'lucide-react'
import type { Desktop, LoginState, ShareScope, Sharing } from '../../../bridge/api'
import { explain, Status } from '../../ui/common'

export function CodexAccounts({ changed }: { changed: () => void }) {
  const [state, set] = useState<LoginState>()
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  async function run(...args: Parameters<Desktop['codex']>) {
    if (busy) return
    wait(true)
    report('')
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
      {state?.accounts.map(row => <section key={row.id}>
        <div><strong>{row.name}</strong><span>{!row.ready ? '需要重新授权' :
          row.current && state.enabled ? '使用中' : '可以启用'}</span></div>
        {row.ready && (!row.current || !state.enabled) && <button disabled={busy || state.pending}
          onClick={() => run('select', row.id)}>设为当前账号</button>}
        {row.canLogin && <button disabled={busy || state.pending} onClick={() => run('login', row.id)}>重新授权</button>}
      </section>)}
    </div>
    {error && <Status error={error} retry={() => run('account')}/>}
  </>
}

function Access({ scope }: { scope: ShareScope }) {
  const writable = scope === 'workspace'
  const [state, set] = useState<Sharing>()
  const [invite, offer] = useState<{ code: string; expires: number }>()
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  async function run(action: 'status' | 'enable' | 'disable' | 'invite') {
    if (busy) return
    wait(true)
    report('')
    try {
      if (action === 'invite') offer(await window.desktop.invitation(scope))
      else {
        const result = await window.desktop.sharing(scope, action)
        if (result) { set(result); offer(undefined) }
      }
    } catch (e) { report(explain(e)) }
    finally { wait(false) }
  }
  useEffect(() => { void run('status') }, [scope])
  useEffect(() => {
    if (!invite) return
    const timer = setTimeout(() => offer(undefined), Math.max(0, invite.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [invite])
  return <>
    <section>{writable ? <Monitor size={18}/> : <FolderOpen size={18}/>}
      <div><strong>{writable ? '远程任务与项目' : '停机只读浏览'}</strong>
        <span>{state?.unavailable ? '原目录不可用，已暂停共享。请核对目录后重新启用。' :
          state?.enabled ? state.roots.join('、') : writable ? '运行 Corptie 时允许已授权设备使用本机后端。' :
            '应用退出后，已授权设备仍可通过 SSH 浏览指定目录。'}</span></div>
      {state?.enabled && <button disabled={busy} onClick={() => run('invite')}>生成授权码</button>}
      {state && <button disabled={busy} onClick={() => run(state.enabled || state.unavailable ? 'disable' : 'enable')}>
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
        <span>随 Corptie 启动和退出。远程访问需要 Windows OpenSSH Server。</span></div></section>
      <Access scope="workspace"/>
      <Access scope="directory"/>
    </div>
    <p className="caption">两项授权分别管理。关闭会撤销该项的设备授权。远程执行使用当前 Windows 账户的权限。</p>
  </>
}
