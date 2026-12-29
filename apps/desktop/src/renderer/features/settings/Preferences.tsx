import { roleName, roleNameHint } from '../../../bridge/roleName'
import { useState } from 'react'
import type { Control, Host } from '../../../bridge/api'
import type { PreferenceAction, PreferenceReply, ProxySettings, RoleSettings } from '../../../main/preferences'
import { explain, Field, Status, useLoad } from '../../ui/common'
import { usePages } from '../management/Panel'

type Context = { host: Host; revision: number; retry: () => void }
type Write = (action: PreferenceAction, saved?: (id: string) => void) => Promise<void>
type Editor = { busy: boolean; save: Write }
type Section = 'roles' | 'mcps' | 'proxy' | 'gateway' | 'memory'

function useWrite({ host, retry }: Context) {
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [done, saved] = useState(false)
  const save: Write = async (input, complete) => {
    if (busy || !host.online || host.readOnly || host.demo) return
    lock(true)
    fail('')
    saved(false)
    try {
      const result = await window.desktop.preferences(host.scope, input)
      if (!result.saved) throw Error('TARGET_CHANGED')
      complete?.(result.saved)
      saved(true)
      retry()
    } catch (e) { fail(explain(e)) } finally { lock(false) }
  }
  return { save, busy, notice: error ? <p role="alert" className="warning">{error}</p> :
    <p role="status" className="caption">{busy ? '正在保存…' : done ? '已保存' : ''}</p> }
}
export { useWrite }

function Switch({ label, enabled, disabled, toggle }: {
  label: string; enabled: boolean; disabled: boolean; toggle: (enabled: boolean) => void
}) {
  return <input aria-label={label} type="checkbox" role="switch" checked={enabled}
    disabled={disabled} onChange={e => toggle(e.currentTarget.checked)}/>
}

type Server = NonNullable<PreferenceReply['mcps']>[number]
function Servers({ rows, role, busy, save }: { rows: Server[]; role?: RoleSettings } & Editor) {
  return <><h3 className="subheading">{role ? '角色关联的 MCP' : '主机 MCP 服务'}</h3>
    <div className="group">{rows.map(m => <section key={m.id}>
      <div><strong>{m.name}</strong>{role && !m.enabled && <span>主机未启用</span>}</div>
      <Switch label={m.name} enabled={role ? role.mcpIds.includes(m.id) : m.enabled}
        disabled={busy} toggle={enabled => void save({ op: 'mcp', id: m.id, enabled, roleId: role?.id })}/>
    </section>)}{!rows.length && <section>还没有安装 MCP 服务</section>}</div>
    <p className="caption">{role ? '角色关联与会话授权分别管理。' : '关闭会影响此设备上的所有会话。'}请在会话详情中管理具体调用权限。</p>
  </>
}

function Skills({ scope, selected, change }: { scope: string; selected: string[]; change: (next: string[]) => void }) {
  const list = usePages<Control>(cursor => window.desktop.control(scope, 'skills', cursor), scope)
  return <><h3 className="subheading">关联技能 · {selected.length}</h3><div className="group">
    {list.items.map(row => <section key={row.id}><div>{row.name}</div>
      <Switch label={row.name} enabled={selected.includes(row.id)} disabled={false}
        toggle={on => change(on ? [...selected, row.id] : selected.filter(id => id !== row.id))}/></section>)}
    {list.value && !list.items.length && <section>还没有安装技能</section>}
  </div>{list.footer}</>
}

function RoleForm({ scope, role, save, busy, choose, rows }: Editor & {
  scope: string; role?: RoleSettings; choose: (id: string) => void; rows: Server[]
}) {
  const [name, rename] = useState(role?.name ?? '')
  const [description, describe] = useState(role?.description ?? '')
  const [systemPrompt, prompt] = useState(role?.systemPrompt ?? '')
  const [skillIds, select] = useState(role?.skillIds ?? [])
  const valid = roleName.test(name)
  const dirty = !role || name !== role.name || description !== role.description || systemPrompt !== role.systemPrompt ||
    skillIds.length !== role.skillIds.length || skillIds.some(id => !role.skillIds.includes(id))
  return <>
    <form onSubmit={event => {
      event.preventDefault()
      if (!valid || !dirty || busy) return
      const fields = { name, description, systemPrompt, skillIds }
      void save(role ? { ...fields, op: 'saveRole', id: role.id, expectedUpdatedAt: role.updatedAt,
        expectedSkillIds: role.skillIds } : { ...fields, op: 'newRole' }, choose)
    }}>
      <fieldset className="preference-form" disabled={busy}>
        <label>角色名称<input maxLength={100} value={name} onChange={e => rename(e.target.value)}/></label>
        {!valid && <small>{roleNameHint}</small>}
        <label>简介<textarea rows={2} maxLength={8192} value={description} onChange={e => describe(e.target.value)}/></label>
        <label>系统提示词<textarea rows={6} maxLength={65536} value={systemPrompt} onChange={e => prompt(e.target.value)}/></label>
        <Skills scope={scope} selected={skillIds} change={select}/>
        <div className="device-actions">
          <button type="button" onClick={() => choose('')}>返回角色列表</button>
          <button type="submit" className="primary" disabled={!dirty || !valid}>{role ? '保存角色' : '创建角色'}</button>
        </div>
      </fieldset>
    </form>
    {role && <Servers rows={rows} role={role} busy={busy || dirty} save={save}/>}
    {dirty && role && <p className="caption">请先保存角色再修改 MCP 关联。</p>}
  </>
}

function RoleEditor({ ctx, selected, choose, ...props }: { ctx: Context; selected: string; choose: (id: string) => void } & Editor) {
  const { value, error } = useLoad(async () => {
    const scope = ctx.host.scope
    if (selected === '+') return { role: undefined, rows: [] }
    const [role, list] = await Promise.all([window.desktop.preferences(scope, { op: 'role', id: selected }),
      window.desktop.preferences(scope, { op: 'mcps' })])
    if (!role.role || !list.mcps) throw Error('TARGET_CHANGED')
    return { role: role.role, rows: list.mcps }
  }, JSON.stringify([ctx.host.scope, ctx.revision, selected]))
  if (!value) return <Status error={error} retry={ctx.retry}/>
  return <RoleForm {...value} {...props} scope={ctx.host.scope} choose={choose}/>
}

function Roles({ ctx, ...editor }: { ctx: Context } & Editor) {
  const [selected, choose] = useState('')
  const [q, search] = useState('')
  const list = usePages<Control>(cursor => window.desktop.control(ctx.host.scope, 'agents', cursor), ctx.host.scope + ctx.revision)
  if (selected) return <RoleEditor ctx={ctx} selected={selected} choose={choose} {...editor}/>
  const rows = list.items.filter(item => item.name.toLowerCase().includes(q.trim().toLowerCase()))
  return <><div className="device-actions">
    <Field value={q} onChange={search} label="搜索角色"/><button className="primary" onClick={() => choose('+')}>新建角色</button></div>
    <div className="group">
      {rows.map(row => <button key={row.id} className="action-row" onClick={() => choose(row.id)}>
        {row.name}<span>编辑</span></button>)}
      {list.value && !rows.length && <section>{q ? '没有匹配的角色' : '还没有角色'}</section>}
    </div>{list.footer}</>
}

const proxyNames = { codex: 'Codex', choiceParser: '选项解析', pty: '终端' }
function ProxyForm({ profile, busy, save }: { profile: ProxySettings } & Editor) {
  const [draft, update] = useState(profile)
  return <form onSubmit={e => { e.preventDefault(); void save({ op: 'saveProxy', profile: draft }) }}>
    <fieldset className="preference-form" disabled={busy}>
      <label className="navigation-labels">{proxyNames[profile.id]}
        <Switch label={proxyNames[profile.id]} enabled={draft.enabled} disabled={busy} toggle={enabled => update({ ...draft, enabled })}/>
      </label>
      {(['httpProxy','httpsProxy','allProxy','noProxy'] as const).map(key => <label key={key}>
        {key === 'noProxy' ? '绕过代理' : key.slice(0, -5).toUpperCase() + ' 代理'}
        {profile[key] === undefined ? <small>受保护的值保持不变</small> :
          <input maxLength={2048} autoComplete="off" value={draft[key]} onChange={e => update({ ...draft, [key]: e.target.value })}/>}
      </label>)}
      <button type="submit" disabled={JSON.stringify(draft) === JSON.stringify(profile)}>保存代理</button>
    </fieldset>
  </form>
}

type Entry = NonNullable<PreferenceReply['memory']>['items'][number]
function MemoryRow({ item, busy, save }: { item: Entry } & Editor) {
  const [mode, choose] = useState<'edit' | 'revoke' | 'reject' | null>(null)
  const [text, edit] = useState(item.content)
  const fields = { id: item.id, expectedVersion: item.version }
  return <section><div className="memory-row">
    <span>{item.kind}</span>
    {mode === 'edit' ? <textarea rows={4} aria-label="记忆内容" maxLength={32768} value={text} onChange={e => edit(e.target.value)}/> :
      <p>{item.content}</p>}
    <div className="device-actions">{mode ? <>
      <button disabled={busy} onClick={() => { choose(null); edit(item.content) }}>取消</button>
      {mode === 'edit' ? <button disabled={busy || !text.trim() || text === item.content}
        onClick={() => void save({ ...fields, op: 'edit', content: text })}>保存修改</button> :
        <button disabled={busy} onClick={() => void save({ ...fields, op: 'review', action: mode })}>
          {mode === 'reject' ? '确认拒绝' : '确认撤销'}</button>}
    </> : <>
      {item.reviewable && <button disabled={busy} onClick={() => void save({ ...fields, op: 'review', action: 'confirm' })}>确认</button>}
      <button disabled={busy} onClick={() => choose('edit')}>编辑</button>
      <button disabled={busy} onClick={() => choose(item.reviewable ? 'reject' : 'revoke')}>{item.reviewable ? '拒绝' : '撤销'}</button>
    </>}</div>
  </div></section>
}

function Memory({ ctx, ...editor }: { ctx: Context } & Editor) {
  const [query, search] = useState('')
  const [filter, apply] = useState('')
  const [status, select] = useState<'active' | 'candidate'>('active')
  const page = usePages<Entry>(async cursor => {
    const { memory } = await window.desktop.preferences(ctx.host.scope, { op: 'memory', status, query: filter, cursor: cursor ?? undefined })
    if (!memory) throw Error('TARGET_CHANGED')
    return memory
  }, JSON.stringify([ctx.host.scope, ctx.revision, filter, status]))
  return <><div className="segmented">{(['active','candidate'] as const).map(key =>
    <button key={key} aria-pressed={status === key} onClick={() => select(key)}>{key === 'active' ? '生效中' : '待确认'}</button>)}</div>
    <form className="device-actions" onSubmit={e => { e.preventDefault(); apply(query.trim()) }}>
      <Field value={query} onChange={s => { search(s.slice(0,256)); if (!s.trim()) apply('') }} label="搜索全局记忆"/>
      <button type="submit">搜索</button>
    </form>
    <div className="group">{page.items.map(item => <MemoryRow key={item.id + ':' + item.version} item={item} {...editor}/>)}
      {page.value && !page.items.length && <section>暂无匹配的记忆</section>}</div>{page.footer}</>
}

function HostSettings({ section, ctx, ...editor }: { section: 'mcps'|'gateway'|'proxy'; ctx: Context } & Editor) {
  const { value, error } = useLoad(() => window.desktop.preferences(ctx.host.scope, { op: section }), String(ctx.revision))
  if (!value) return <Status error={error} retry={ctx.retry}/>
  if (value.mcps) return <Servers rows={value.mcps} {...editor}/>
  if (value.gateway) return <><p className="caption">已信任工作区 · {value.gateway.trustedWorkspaceCount}</p>
    <div className="group">{value.gateway.bots.map(row => <section key={row.id}>
      <div><strong>{row.name}</strong><span>{row.connected ? '已连接' : row.running ? '连接中' : '未运行'}</span></div>
      <Switch label={row.name} enabled={row.enabled} disabled={editor.busy}
        toggle={enabled => void editor.save({ op: 'bot', id: row.id, enabled })}/>
    </section>)}{!value.gateway.bots.length && <section>尚未配置网关机器人</section>}</div></>
  if (!value.proxy?.length) return <p className="caption">主机未提供代理配置</p>
  return <><p className="caption">填写不含登录凭据的代理地址。受保护的字段仅在主机管理。</p>
    {value.proxy.map(profile => <ProxyForm key={profile.id} profile={profile} {...editor}/>)}</>
}

export function Preferences({ section, title, ...ctx }: { section: Section; title: string } & Context) {
  const { busy, save, notice } = useWrite(ctx)
  const host = ctx.host
  const props = { ctx, busy, save }
  return <><h1>{title}</h1><p className="caption">当前直连来源 · {host.name}</p>
    {host.demo || !host.online || host.readOnly ? <p role="status">请连接有管理权限的主机。</p> : <>
      {notice}
      {section === 'roles' ? <Roles {...props}/> : section === 'memory' ? <Memory {...props}/> :
        <HostSettings section={section} {...props}/>}
    </>}
  </>
}
