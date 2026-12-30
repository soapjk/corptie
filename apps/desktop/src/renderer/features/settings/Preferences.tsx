import { FormAssist } from '../../ui/FormAssist'
import { AddGatewayBot, GatewayFolders, BotBindings, InstallationDetails, LocalPackage } from './LocalTools'
import { roleAvatar,roleAvatars } from '../../../bridge/roleAvatar'
import { roleName, roleNameHint } from '../../../bridge/roleName'
import { useState } from 'react'
import type { Control, Host } from '../../../bridge/api'
import type { PreferenceAction, PreferenceReply, ProxySettings, RoleSettings } from '../../../main/preferences'
import { Avatar, explain, Field, Modal, Status, useLoad } from '../../ui/common'
import { usePages, label } from '../management/Panel'

type Context = { host: Host; revision: number; retry: () => void }
type Write = (action: PreferenceAction, saved?: (id: string) => void) => Promise<void>
type Editor = { busy: boolean; save: Write }
export type Section = 'roles' | 'mcps' | 'proxy' | 'gateway' | 'memory'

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
  return { save, busy, error, notice: error ? <p role="alert" className="warning">{error}</p> :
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
function Servers({ rows, role, busy, save, ctx }: { rows: Server[]; role?: RoleSettings; ctx?:Context } & Editor) {
  return <><h3 className="subheading">{role ? '角色关联的 MCP' : '主机 MCP 服务'}</h3>
    <div className="group">{rows.map(m => <section key={m.id}>
      <div><strong>{m.name}</strong>{role && !m.enabled && <span>主机未启用</span>}</div>
      {ctx && <InstallationDetails host={ctx.host} id={m.id} kind="mcp" refresh={ctx.retry}/>}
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

function RoleForm({ scope, role, save, busy, choose, rows, assist }: Editor & {
  assist:boolean;
  scope: string; role?: RoleSettings; choose: (id: string) => void; rows: Server[]
}) {
  const [deleting, remove] = useState(false)
  const [leaving,leave] = useState(false)
  const [avatarReference,avatar] = useState(role?.avatarReference)
  const [name, rename] = useState(role?.name ?? '')
  const [description, describe] = useState(role?.description ?? '')
  const [systemPrompt, prompt] = useState(role?.systemPrompt ?? '')
  const [skillIds, select] = useState(role?.skillIds ?? [])
  const valid = roleName.test(name)
  const dirty = !role || avatarReference!==role.avatarReference || name !== role.name || description !== role.description || systemPrompt !== role.systemPrompt ||
    skillIds.length !== role.skillIds.length || skillIds.some(id => !role.skillIds.includes(id))
  return <>
    <form onSubmit={event => {
      event.preventDefault()
      if (!valid || !dirty || busy) return
      const fields = { name, description, systemPrompt, skillIds, ...(avatarReference && avatarReference!==role?.avatarReference && {avatarReference}) }
      void save(role ? { ...fields, op: 'saveRole', id: role.id, expectedUpdatedAt: role.updatedAt,
        expectedSkillIds: role.skillIds } : { ...fields, op: 'newRole' }, choose)
    }}>
      <fieldset className="preference-form" disabled={busy}>
        <div className="role-avatars" role="group" aria-label="角色头像">
          {roleAvatars.map(entry=><button type="button" key={entry.reference} aria-pressed={entry.reference===avatarReference}
            aria-label={entry.name} title={entry.name} onClick={()=>avatar(entry.reference)}>
            <span className="badge"><Avatar seed={entry.reference} name={entry.name} url={entry.url}/></span>
          </button>)}
        </div>
        {assist && <FormAssist scope={scope} formType="agent" values={{name,description,systemPrompt}}
          apply={fields=>{if('systemPrompt' in fields){rename(fields.name);describe(fields.description);prompt(fields.systemPrompt)}}}/>}
        <label>角色名称<input maxLength={100} value={name} onChange={e => rename(e.target.value)}/></label>
        {!valid && <small>{roleNameHint}</small>}
        <label>简介<textarea rows={2} maxLength={8192} value={description} onChange={e => describe(e.target.value)}/></label>
        <label>系统提示词<textarea rows={6} maxLength={65536} value={systemPrompt} onChange={e => prompt(e.target.value)}/></label>
        <Skills scope={scope} selected={skillIds} change={select}/>
        <div className="device-actions">
          <button type="button" onClick={() => dirty && (role || name || description || systemPrompt || avatarReference || skillIds.length) ?
            leave(true) : choose('')}>返回角色列表</button>
          {leaving && <Modal label="放弃未保存的角色修改" close={()=>leave(false)}><div className="operation-panel">
            <p>返回列表会丢失当前表单中的修改。</p><footer>
              <button type="button" onClick={()=>leave(false)}>继续编辑</button>
              <button type="button" onClick={()=>choose('')}>放弃修改</button>
            </footer></div></Modal>}
          {role && !dirty && <button type="button" onClick={() => remove(!deleting)}>{deleting ? '取消删除' : '删除角色…'}</button>}
          {role && deleting && !dirty && <><span>保留历史会话并解除角色关联，删除后无法恢复。</span>
            <button type="button" onClick={() => void save({ op:'deleteRole', id:role.id, expectedUpdatedAt:role.updatedAt, confirmed:true }, () => choose(''))}>确认删除「{role.name}」</button></>}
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
  return <RoleForm key={ctx.host.scope+'/'+selected} {...value} {...props} scope={ctx.host.scope} choose={choose}
    assist={!!ctx.host.local && !!ctx.host.controls && !!ctx.host.controlWrite}/>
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
        <span className="badge"><Avatar seed={row.id} name={row.name} url={roleAvatar(row.avatarReference)}/></span>{row.name}<span>编辑</span></button>)}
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
type NewMemory = Extract<PreferenceAction,{op:'newMemory'}>
type MemoryScope = Pick<NewMemory,'ownerId'|'ownerType'|'sourceSessionId'>
const kinds = {fact:'事实',lesson:'经验',procedure:'流程',preference:'偏好',feedback:'反馈',dev_experience:'开发经验',episodic:'事件'}
type Kind = keyof typeof kinds
const memoryEvents = new Map(Object.entries({
  remember:'新增记忆',create:'新增记忆',update:'编辑记忆',rollback:'回滚修改',confirm:'确认记忆',reject:'拒绝记忆',restore:'恢复召回',
  revoke:'停用召回',consolidate:'合并记忆',rollback_consolidation:'撤销合并',supersede:'已由合并记录替代',
  user:'用户添加',extracted:'自动提取',pre_compaction:'压缩前保存',consolidated:'合并生成',agent:'角色添加',manual:'手动添加'
}))
function MemoryHistory({ctx,item,busy,save}:{ctx:Context;item:Entry}&Editor) {
  const [choice,choose] = useState('')
  const fields = {id:item.id,expectedVersion:item.version}
  const {value,error} = useLoad(() => window.desktop.preferences(ctx.host.scope,{op:'memoryHistory',...fields}),
    JSON.stringify([ctx.host.scope,item.id,item.version,ctx.revision]))
  if (!value?.audit) return <Status error={error} retry={ctx.retry}/>
  return <div className="group">
    {value.audit.history.length === 0 && <section>暂无历史记录</section>}
    {value.audit.history.map(a => <section key={a.id}><div>
      <strong>{memoryEvents.get(a.action) ?? a.action} · {new Date(a.createdAt).toLocaleString()}</strong>
      {a.canUndoMerge && (choice !== a.id ?
        <button disabled={busy} onClick={() => choose(a.id)}>撤销合并…</button> : <>
          <p>恢复合并前的各条记忆，并停用这条合并记忆。</p>
          <div className="device-actions">
            <button disabled={busy} onClick={() => choose('')}>取消</button>
            <button disabled={busy} onClick={() => void save({op:'undoMerge',...fields,auditId:a.id,confirmed:true})}>确认撤销合并</button>
          </div>
        </>)}
      {a.previousContent != null && (choice !== a.id ?
        <button disabled={busy} onClick={() => choose(a.id)}>查看修改前的内容</button> : <>
          <p>{a.previousContent}</p>
          <small>将恢复这次修改前的内容、分类、信任和召回设置，保留历史记录。</small>
          <div className="device-actions">
            <button disabled={busy} onClick={() => choose('')}>取消</button>
            <button disabled={busy} onClick={() => void save({op:'rollbackMemory',...fields,auditId:a.id,confirmed:true})}>确认回滚</button>
          </div>
        </>)}
    </div></section>)}
  </div>
}
function MemoryRow({ ctx, item, busy, save }: { ctx:Context; item: Entry } & Editor) {
  const [history,show] = useState(false)
  const [mode, choose] = useState<'edit' | 'revoke' | 'reject' | 'restore' | null>(null)
  const [text, edit] = useState(item.content)
  const fields = { id: item.id, expectedVersion: item.version }
  return <section><div className="memory-row">
    <span>{kinds[item.kind as Kind] ?? item.kind} · v{item.version} {item.trustLevel === 'trusted' ? '· 已信任' : item.trustLevel === 'untrusted' ? '· 未信任' : ''}{item.sourceType && ' · ' + (memoryEvents.get(item.sourceType) ?? item.sourceType)}</span>
    {mode === 'edit' ? <textarea rows={4} aria-label="记忆内容" maxLength={32768} value={text} onChange={e => edit(e.target.value)}/> :
      <p>{item.content}</p>}
    <div className="device-actions">{mode ? <>
      <button disabled={busy} onClick={() => { choose(null); edit(item.content) }}>取消</button>
      {mode === 'edit' ? <button disabled={busy || !text.trim() || text === item.content}
        onClick={() => void save({ ...fields, op: 'edit', content: text })}>保存修改</button> :
        mode === 'restore' ? <button disabled={busy} onClick={() => void save({...fields, op:'restoreMemory', confirmed:true})}>确认恢复召回</button> :
        <button disabled={busy} onClick={() => void save({ ...fields, op: 'review', action: mode })}>
          {mode === 'reject' ? '确认拒绝' : '确认停用召回'}</button>}
    </> : item.revoked ? <button disabled={busy} onClick={() => choose('restore')}>恢复召回…</button> : <>
      {ctx.host.local && <button aria-expanded={history} disabled={busy} onClick={() => show(!history)}>修改历史</button>}
      {item.reviewable && <button disabled={busy} onClick={() => void save({ ...fields, op: 'review', action: 'confirm' })}>确认</button>}
      <button disabled={busy} onClick={() => choose('edit')}>编辑</button>
      <button disabled={busy} onClick={() => choose(item.reviewable ? 'reject' : 'revoke')}>{item.reviewable ? '拒绝' : '停用召回'}</button>
    </>}</div>
    {history && !mode && <MemoryHistory {...{ctx,item,busy,save}}/>}
  </div></section>
}

function MemoryJobs({ ctx }: { ctx: Context }) {
  const { value, error } = useLoad(() => window.desktop.preferences(ctx.host.scope, { op:'memoryJobs' }), ctx.host.scope + ctx.revision)
  if (!value) return <Status error={error} retry={ctx.retry}/>
  return <div className="group">
    {!value.jobs?.length && <section>暂无提取任务</section>}
    {value.jobs?.map(j => <section key={j.id}><div><strong>{label(j.status)}</strong><span>{j.id}</span></div>
      <time>{new Date(j.updatedAt).toLocaleString()}</time></section>)}
  </div>
}

function NewMemoryEditor({owner,busy,save,close}:{owner:MemoryScope;close:()=>void}&Editor) {
  const [kind,select] = useState<Kind>('fact')
  const [text,edit] = useState('')
  const [requestId,next] = useState(() => crypto.randomUUID())
  return <div className="group"><section><div className="memory-row">
    <select disabled={busy} aria-label="新记忆类型" value={kind} onChange={e => {select(e.target.value as Kind);next(crypto.randomUUID())}}>
      {(Object.keys(kinds) as Kind[]).map(k => <option value={k} key={k}>{kinds[k]}</option>)}
    </select>
    <textarea disabled={busy} aria-label="新记忆内容" maxLength={32768} rows={4} value={text}
      onChange={e => {edit(e.target.value);next(crypto.randomUUID())}}/>
    <div className="device-actions"><button disabled={busy} onClick={close}>取消</button>
      <button disabled={busy || !text.trim()} onClick={() => void save({op:'newMemory',...owner,content:text,kind,requestId},close)}>保存记忆</button></div>
  </div></section></div>
}

type OwnerType = MemoryScope['ownerType']|'all'
const ownerNames = {all:'全部范围',global:'全局',project:'项目',workerSession:'任务',agent:'角色'}
function MergeMemories({items,save,busy,close,error}:{items:Entry[];close:()=>void;error:string}&Editor) {
  const [selection,select] = useState<Set<string>>(() => new Set())
  const [text,edit] = useState('')
  const [requestId,next] = useState(() => crypto.randomUUID())
  const selected = items.filter(row => selection.has(row.id))
  const first = selected[0]
  const [review,preview] = useState(false)
  const [attempted,mark] = useState(false)
  return <Modal label="合并记忆" close={() => { if (!busy) close() }}>
    <div className="operation-panel"><fieldset disabled={busy}>
      <p>从当前已加载的记忆中选择同一范围、同一类型的 2 至 20 条。原记录将被替代，来源会保留，可在修改历史中撤销合并。</p>
      {(review ? selected : items).map(row => <section key={row.id}>
        <label><input type="checkbox" checked={selection.has(row.id)}
          disabled={review || (!!first && (row.ownerId !== first.ownerId || row.ownerType !== first.ownerType || row.kind !== first.kind)) ||
            (selection.size >= 20 && !selection.has(row.id))}
          onChange={e => {
            const changed = new Set(selection)
            if (e.currentTarget.checked) changed.add(row.id)
            else changed.delete(row.id)
            select(changed)
            next(crypto.randomUUID())
          }}/>{row.content}</label>
        <small>{ownerNames[row.ownerType as MemoryScope['ownerType']] ?? row.ownerType} · {row.ownerId} · v{row.version}</small>
      </section>)}
      <label>合并后的内容<textarea rows={5} readOnly={review} value={text} maxLength={32768}
        onChange={e => { edit(e.target.value); next(crypto.randomUUID()) }}/></label>
      {error && attempted && <p className="warning" role="alert">{error} 请刷新后核对原记录。</p>}
      <div className="device-actions">
        <button onClick={() => review ? preview(false) : close()}>{review ? '返回编辑' : '取消'}</button>
        {review ? <button disabled={selected.length !== selection.size || selected.length < 2}
          onClick={() => { mark(true); void save({op:'mergeMemory',requestId,confirmed:true,content:text,
            sources:selected.map(row => ({id:row.id,expectedVersion:row.version}))},close) }}>确认合并 {selected.length} 条记忆</button> :
          <button disabled={selected.length < 2 || !text.trim()} onClick={() => preview(true)}>复核合并</button>}
      </div>
    </fieldset></div>
  </Modal>
}
function Memory({ ctx, error, ...editor }: { ctx: Context; error:string } & Editor) {
  const [query, search] = useState('')
  const [filter, apply] = useState('')
  const [jobs, show] = useState(false)
  const [scope,chooseScope] = useState<OwnerType>('all')
  const [selected,choose] = useState('')
  const [kind,chooseKind] = useState<Kind|'skill'|''>('')
  const [trust,chooseTrust] = useState<'trusted'|'untrusted'|''>('')
  const [creating,create] = useState(false)
  const local = !!ctx.host.local
  const owners = usePages<{id:string;name:string;sourceSessionId?:string}>(async cursor => {
    const server = ctx.host.scope
    if (scope === 'agent') return window.desktop.control(server,'agents',cursor)
    if (scope === 'project') return window.desktop.projects(cursor,server)
    if (scope === 'workerSession') {
      const page = await window.desktop.sessions(cursor,false,server)
      return {nextCursor:page.nextCursor,items:page.items.flatMap(s => s.workerSessionId && !s.summaryOnly &&
        !s.shadowOwnerSessionId && s.sessionPurpose !== 'coordinationShadow' && (!s.logicalSessionId || s.logicalSessionId === s.workerSessionId)
        ? [{id:s.workerSessionId,name:s.title,sourceSessionId:s.id}] : [])}
    }
    return {items:[],nextCursor:null}
  },JSON.stringify([ctx.host.scope,scope]))
  const target = owners.items.find(o => o.id === selected)
  const owner:MemoryScope|undefined = scope === 'global' ? {ownerType:'global',ownerId:'user:local'} :
    scope === 'all' || !target ? undefined : {ownerType:scope,ownerId:target.id,sourceSessionId:target.sourceSessionId}
  const [merge,merging] = useState<Entry[]>()
  const [status, select] = useState<'active' | 'candidate' | 'revoked'>('active')
  const page = usePages<Entry>(async cursor => {
    if (scope !== 'all' && !owner) return {items:[],nextCursor:null}
    const { memory } = await window.desktop.preferences(ctx.host.scope, { op: 'memory', status, query: filter,
      owner:local && owner ? {ownerType:owner.ownerType,ownerId:owner.ownerId} : undefined,
      roleId:local ? undefined : owner?.ownerId,kind:kind || undefined,trustLevel:trust || undefined,cursor: cursor ?? undefined })
    if (!memory) throw Error('TARGET_CHANGED')
    return memory
  }, JSON.stringify([ctx.host.scope,ctx.revision,filter,status,scope,owner,kind,trust]))
  const eligible = !creating && !jobs && local && status === 'active'
    ? page.items.filter(row => row.trustLevel === 'trusted' && row.ownerId && !row.reviewable && !row.revoked) : []
  return <>{merge && <MergeMemories items={merge} error={error} {...editor} close={() => merging(undefined)}/>}
  <div className="device-actions memory-controls">
    <button disabled={creating} aria-pressed={jobs} onClick={() => show(!jobs)}>{jobs ? '返回记忆' : '提取任务'}</button>
    {!jobs && <select disabled={creating} aria-label="记忆范围" value={scope} onChange={e => {chooseScope(e.target.value as OwnerType);choose('')}}>
      {(Object.keys(ownerNames) as OwnerType[]).filter(k => local || k === 'agent' || k === 'all')
        .map(k => <option key={k} value={k}>{ownerNames[k]}</option>)}</select>}
    {!jobs && !['global','all'].includes(scope) && <select disabled={creating} aria-label="所属对象" value={selected} onChange={e => choose(e.target.value)}>
      <option value="">选择{ownerNames[scope]}</option>{owners.items.map(r => <option key={r.id} value={r.id}>{r.name} · {r.id}</option>)}
    </select>}
    {eligible.length > 1 && <button disabled={editor.busy} onClick={() => merging(eligible)}>合并记忆…</button>}
    {!jobs && local && owner && !creating && <button disabled={editor.busy} onClick={() => create(true)}>新增记忆</button>}
  </div>{jobs ? <MemoryJobs ctx={ctx}/> : <>{owners.footer}
    {local && owner && creating && <NewMemoryEditor owner={owner} {...editor} close={() => create(false)}/>}
    <div className="segmented">{(['active','candidate','revoked'] as const).filter(k => local || k !== 'revoked').map(key =>
    <button key={key} aria-pressed={status === key} onClick={() => select(key)}>{key === 'active' ? '生效中' : key === 'candidate' ? '待确认' : '已停用'}</button>)}</div>
    <form className="device-actions memory-controls" onSubmit={e => { e.preventDefault(); apply(query.trim()) }}>
      <Field value={query} onChange={s => { search(s.slice(0,256)); if (!s.trim()) apply('') }} label="搜索记忆"/>
      {local && <>
        <select aria-label="记忆类型" value={kind} onChange={e => chooseKind(e.target.value as typeof kind)}>
          <option value="">所有类型</option>
          {(Object.keys(kinds) as Kind[]).map(k => <option key={k} value={k}>{kinds[k]}</option>)}
          <option value="skill">技能</option>
        </select>
        <select aria-label="信任状态" value={trust} onChange={e => chooseTrust(e.target.value as typeof trust)}>
          <option value="">所有信任状态</option><option value="trusted">已信任</option><option value="untrusted">未信任</option>
        </select>
      </>}
      <button type="submit">搜索</button>
    </form>
    <div className="group">{page.items.map(item => <MemoryRow ctx={ctx} key={item.id + ':' + item.version} item={item} {...editor}/>)}
      {page.value && !page.items.length && <section>{scope !== 'all' && !owner ? '请先选择' + ownerNames[scope] : '暂无匹配的记忆'}</section>}</div>{page.footer}</>}</>
}

function HostSettings({ section, ctx, ...editor }: { section: 'mcps'|'gateway'|'proxy'; ctx: Context } & Editor) {
  const { value, error } = useLoad(() => window.desktop.preferences(ctx.host.scope, { op: section }), String(ctx.revision))
  if (!value) return <Status error={error} retry={ctx.retry}/>
  if (value.mcps) return <><LocalPackage host={ctx.host} kind="mcp" refresh={ctx.retry}/>
    <Servers rows={value.mcps} ctx={ctx} {...editor}/></>
  if (value.gateway) return <><AddGatewayBot key={ctx.host.scope} host={ctx.host} refresh={ctx.retry}/>
    {value.gateway.folders && ctx.host.local && ctx.host.controlWrite ?
      <GatewayFolders key={ctx.host.scope+'/'+value.gateway.folders.revision} host={ctx.host} folders={value.gateway.folders} refresh={ctx.retry}/> :
      <p className="caption">已信任工作区 · {value.gateway.trustedWorkspaceCount}</p>}
    <div className="group">{value.gateway.bots.map(row => <section key={row.id}>
      <div><strong>{row.name}</strong><span>{!row.enabled ? '已停用' : row.pairing?.connectionFailed ? '连接失败，请检查本机配置' : row.connected ? '已连接' : row.running ? '连接中' : '未运行'}</span></div>
      <BotBindings key={ctx.host.scope+'/'+row.id+'/'+row.pairing?.revision} bot={row} host={ctx.host} refresh={ctx.retry}/>
      <Switch label={row.name} enabled={row.enabled} disabled={editor.busy}
        toggle={enabled => void editor.save({ op: 'bot', id: row.id, enabled })}/>
    </section>)}{!value.gateway.bots.length && <section>尚未配置网关机器人</section>}</div></>
  if (!value.proxy?.length) return <p className="caption">主机未提供代理配置</p>
  return <><p className="caption">填写不含登录凭据的代理地址。受保护的字段仅在主机管理。</p>
    {value.proxy.map(profile => <ProxyForm key={profile.id} profile={profile} {...editor}/>)}</>
}

export function Preferences({ section, ...ctx }: { section: Section } & Context) {
  const { busy, save, notice, error } = useWrite(ctx)
  const host = ctx.host
  const props = { ctx, busy, save }
  return <><p className="caption">当前设备 · {host.name}</p>
    {host.demo || !host.online || host.readOnly ? <p role="status">请连接有管理权限的主机。</p> : <>
      {notice}
      {section === 'roles' ? <Roles {...props}/> : section === 'memory' ? <Memory key={host.scope} error={error} {...props}/> :
        <HostSettings section={section} {...props}/>}
    </>}
  </>
}
