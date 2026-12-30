import { uiText } from '../../../bridge/locale'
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
  return { save, busy, error, notice: error ? <p role="alert" className="warning">{error}</p> :
    <p role="status" className="caption">{busy ? uiText('正在保存…', "Saving…") : done ? uiText('已保存', "Saved") : ''}</p> }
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
  return <><h3 className="subheading">{role ? uiText('角色关联的 MCP', "MCPs linked to role") : uiText('主机 MCP 服务', "Host MCP services")}</h3>
    <div className="group">{rows.map(m => <section key={m.id}>
      <div><strong>{m.name}</strong>{role && !m.enabled && <span>{uiText("主机未启用", "Disabled on host")}</span>}</div>
      {ctx && <InstallationDetails host={ctx.host} id={m.id} kind="mcp" refresh={ctx.retry}/>}
      <Switch label={m.name} enabled={role ? role.mcpIds.includes(m.id) : m.enabled}
        disabled={busy} toggle={enabled => void save({ op: 'mcp', id: m.id, enabled, roleId: role?.id })}/>
    </section>)}{!rows.length && <section>{uiText("还没有安装 MCP 服务", "No MCP services installed")}</section>}</div>
    <p className="caption">{role ? uiText('角色关联与会话授权分别管理。', "Role assignment and session authorization are separate.") : uiText('关闭会影响此设备上的所有会话。', "Disabling affects all sessions on this device.")}{uiText("请在会话详情中管理具体调用权限。", "Manage tool access in session details.")}</p>
  </>
}

function Skills({ scope, selected, change }: { scope: string; selected: string[]; change: (next: string[]) => void }) {
  const list = usePages<Control>(cursor => window.desktop.control(scope, 'skills', cursor), scope)
  return <><h3 className="subheading">{uiText("关联技能 ·", "Linked Skills ·")} {selected.length}</h3><div className="group">
    {list.items.map(row => <section key={row.id}><div>{row.name}</div>
      <Switch label={row.name} enabled={selected.includes(row.id)} disabled={false}
        toggle={on => change(on ? [...selected, row.id] : selected.filter(id => id !== row.id))}/></section>)}
    {list.value && !list.items.length && <section>{uiText("还没有安装技能", "No Skills installed")}</section>}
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
        <div className="role-avatars" role="group" aria-label={uiText("角色头像", "Role avatar")}>
          {roleAvatars.map(entry=><button type="button" key={entry.reference} aria-pressed={entry.reference===avatarReference}
            aria-label={entry.name} title={entry.name} onClick={()=>avatar(entry.reference)}>
            <span className="badge"><Avatar seed={entry.reference} name={entry.name} url={entry.url}/></span>
          </button>)}
        </div>
        {assist && <FormAssist scope={scope} formType="agent" values={{name,description,systemPrompt}}
          apply={fields=>{if('systemPrompt' in fields){rename(fields.name);describe(fields.description);prompt(fields.systemPrompt)}}}/>}
        <label>{uiText("角色名称", "Role name")}<input maxLength={100} value={name} onChange={e => rename(e.target.value)}/></label>
        {!valid && <small>{roleNameHint}</small>}
        <label>{uiText("简介", "Description")}<textarea rows={2} maxLength={8192} value={description} onChange={e => describe(e.target.value)}/></label>
        <label>{uiText("系统提示词", "System prompt")}<textarea rows={6} maxLength={65536} value={systemPrompt} onChange={e => prompt(e.target.value)}/></label>
        <Skills scope={scope} selected={skillIds} change={select}/>
        <div className="device-actions">
          <button type="button" onClick={() => dirty && (role || name || description || systemPrompt || avatarReference || skillIds.length) ?
            leave(true) : choose('')}>{uiText("返回角色列表", "Back to roles")}</button>
          {leaving && <Modal label={uiText("放弃未保存的角色修改", "Discard unsaved role changes")} close={()=>leave(false)}><div className="operation-panel">
            <p>{uiText("返回列表会丢失当前表单中的修改。", "Going back will discard edits to this form.")}</p><footer>
              <button type="button" onClick={()=>leave(false)}>{uiText("继续编辑", "Keep editing")}</button>
              <button type="button" onClick={()=>choose('')}>{uiText("放弃修改", "Discard changes")}</button>
            </footer></div></Modal>}
          {role && !dirty && <button type="button" onClick={() => remove(!deleting)}>{deleting ? uiText('取消删除', "Cancel deletion") : uiText('删除角色…', "Delete role…")}</button>}
          {role && deleting && !dirty && <><span>{uiText("保留历史会话并解除角色关联，删除后无法恢复。", "Past sessions will be retained and unlinked. Role deletion is permanent.")}</span>
            <button type="button" onClick={() => void save({ op:'deleteRole', id:role.id, expectedUpdatedAt:role.updatedAt, confirmed:true }, () => choose(''))}>{uiText("确认删除「", "Confirm deletion of 「")}{role.name}」</button></>}
          <button type="submit" className="primary" disabled={!dirty || !valid}>{role ? uiText('保存角色', "Save role") : uiText('创建角色', "Create role")}</button>
        </div>
      </fieldset>
    </form>
    {role && <Servers rows={rows} role={role} busy={busy || dirty} save={save}/>}
    {dirty && role && <p className="caption">{uiText("请先保存角色再修改 MCP 关联。", "Save the role before changing MCP assignments.")}</p>}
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
    <Field value={q} onChange={search} label={uiText("搜索角色", "Search roles")}/><button className="primary" onClick={() => choose('+')}>{uiText("新建角色", "New role")}</button></div>
    <div className="group">
      {rows.map(row => <button key={row.id} className="action-row" onClick={() => choose(row.id)}>
        <span className="badge"><Avatar seed={row.id} name={row.name} url={roleAvatar(row.avatarReference)}/></span>{row.name}<span>{uiText("编辑", "Edit")}</span></button>)}
      {list.value && !rows.length && <section>{q ? uiText('没有匹配的角色', "No matching roles") : uiText('还没有角色', "No roles")}</section>}
    </div>{list.footer}</>
}

const proxyNames = { codex: 'Codex', choiceParser: uiText('选项解析', "Option parsing"), pty: uiText('终端', "Terminal") }
function ProxyForm({ profile, busy, save }: { profile: ProxySettings } & Editor) {
  const [draft, update] = useState(profile)
  return <form onSubmit={e => { e.preventDefault(); void save({ op: 'saveProxy', profile: draft }) }}>
    <fieldset className="preference-form" disabled={busy}>
      <label className="navigation-labels">{proxyNames[profile.id]}
        <Switch label={proxyNames[profile.id]} enabled={draft.enabled} disabled={busy} toggle={enabled => update({ ...draft, enabled })}/>
      </label>
      {(['httpProxy','httpsProxy','allProxy','noProxy'] as const).map(key => <label key={key}>
        {key === 'noProxy' ? uiText('绕过代理', "Bypass proxy") : key.slice(0, -5).toUpperCase() + uiText(' 代理', " Proxy")}
        {profile[key] === undefined ? <small>{uiText("受保护的值保持不变", "Protected values stay unchanged")}</small> :
          <input maxLength={2048} autoComplete="off" value={draft[key]} onChange={e => update({ ...draft, [key]: e.target.value })}/>}
      </label>)}
      <button type="submit" disabled={JSON.stringify(draft) === JSON.stringify(profile)}>{uiText("保存代理", "Save proxy")}</button>
    </fieldset>
  </form>
}

type Entry = NonNullable<PreferenceReply['memory']>['items'][number]
type NewMemory = Extract<PreferenceAction,{op:'newMemory'}>
type MemoryScope = Pick<NewMemory,'ownerId'|'ownerType'|'sourceSessionId'>
const kinds = {fact:uiText('事实', "Fact"),lesson:uiText('经验', "Lessons"),procedure:uiText('流程', "Procedures"),preference:uiText('偏好', "Preference"),feedback:uiText('反馈', "Feedback"),dev_experience:uiText('开发经验', "Development experience"),episodic:uiText('事件', "Events")}
type Kind = keyof typeof kinds
const memoryEvents = new Map(Object.entries({
  remember:uiText('新增记忆', "Add memory"),create:uiText('新增记忆', "Add memory"),update:uiText('编辑记忆', "Edit memory"),rollback:uiText('回滚修改', "Roll back edit"),confirm:uiText('确认记忆', "Confirm memory"),reject:uiText('拒绝记忆', "Reject memory"),restore:uiText('恢复召回', "Resume recall"),
  revoke:uiText('停用召回', "Disable recall"),consolidate:uiText('合并记忆', "Merge memories"),rollback_consolidation:uiText('撤销合并', "Undo merge"),supersede:uiText('已由合并记录替代', "Replaced by merged memory"),
  user:uiText('用户添加', "Added by user"),extracted:uiText('自动提取', "Extracted automatically"),pre_compaction:uiText('压缩前保存', "Saved before compaction"),consolidated:uiText('合并生成', "Merged"),agent:uiText('角色添加', "Added by role"),manual:uiText('手动添加', "Added manually")
}))
function MemoryHistory({ctx,item,busy,save}:{ctx:Context;item:Entry}&Editor) {
  const [choice,choose] = useState('')
  const fields = {id:item.id,expectedVersion:item.version}
  const {value,error} = useLoad(() => window.desktop.preferences(ctx.host.scope,{op:'memoryHistory',...fields}),
    JSON.stringify([ctx.host.scope,item.id,item.version,ctx.revision]))
  if (!value?.audit) return <Status error={error} retry={ctx.retry}/>
  return <div className="group">
    {value.audit.history.length === 0 && <section>{uiText("暂无历史记录", "No history yet")}</section>}
    {value.audit.history.map(a => <section key={a.id}><div>
      <strong>{memoryEvents.get(a.action) ?? a.action} · {new Date(a.createdAt).toLocaleString()}</strong>
      {a.canUndoMerge && (choice !== a.id ?
        <button disabled={busy} onClick={() => choose(a.id)}>{uiText("撤销合并…", "Undo merge…")}</button> : <>
          <p>{uiText("恢复合并前的各条记忆，并停用这条合并记忆。", "Restore the original memories and disable this merged memory.")}</p>
          <div className="device-actions">
            <button disabled={busy} onClick={() => choose('')}>{uiText("取消", "Cancel")}</button>
            <button disabled={busy} onClick={() => void save({op:'undoMerge',...fields,auditId:a.id,confirmed:true})}>{uiText("确认撤销合并", "Confirm undo merge")}</button>
          </div>
        </>)}
      {a.previousContent != null && (choice !== a.id ?
        <button disabled={busy} onClick={() => choose(a.id)}>{uiText("查看修改前的内容", "View before edit")}</button> : <>
          <p>{a.previousContent}</p>
          <small>{uiText("将恢复这次修改前的内容、分类、信任和召回设置，保留历史记录。", "Restore previous content, category, trust and recall settings. History is retained.")}</small>
          <div className="device-actions">
            <button disabled={busy} onClick={() => choose('')}>{uiText("取消", "Cancel")}</button>
            <button disabled={busy} onClick={() => void save({op:'rollbackMemory',...fields,auditId:a.id,confirmed:true})}>{uiText("确认回滚", "Confirm rollback")}</button>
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
    <span>{kinds[item.kind as Kind] ?? item.kind} · v{item.version} {item.trustLevel === 'trusted' ? uiText('· 已信任', "· Trusted") : item.trustLevel === 'untrusted' ? uiText('· 未信任', "· Untrusted") : ''}{item.sourceType && ' · ' + (memoryEvents.get(item.sourceType) ?? item.sourceType)}</span>
    {mode === 'edit' ? <textarea rows={4} aria-label={uiText("记忆内容", "Memory content")} maxLength={32768} value={text} onChange={e => edit(e.target.value)}/> :
      <p>{item.content}</p>}
    <div className="device-actions">{mode ? <>
      <button disabled={busy} onClick={() => { choose(null); edit(item.content) }}>{uiText("取消", "Cancel")}</button>
      {mode === 'edit' ? <button disabled={busy || !text.trim() || text === item.content}
        onClick={() => void save({ ...fields, op: 'edit', content: text })}>{uiText("保存修改", "Save edits")}</button> :
        mode === 'restore' ? <button disabled={busy} onClick={() => void save({...fields, op:'restoreMemory', confirmed:true})}>{uiText("确认恢复召回", "Confirm resuming recall")}</button> :
        <button disabled={busy} onClick={() => void save({ ...fields, op: 'review', action: mode })}>
          {mode === 'reject' ? uiText('确认拒绝', "Confirm rejection") : uiText('确认停用召回', "Confirm disabling recall")}</button>}
    </> : item.revoked ? <button disabled={busy} onClick={() => choose('restore')}>{uiText("恢复召回…", "Resume recall…")}</button> : <>
      {ctx.host.local && <button aria-expanded={history} disabled={busy} onClick={() => show(!history)}>{uiText("修改历史", "Edit history")}</button>}
      {item.reviewable && <button disabled={busy} onClick={() => void save({ ...fields, op: 'review', action: 'confirm' })}>{uiText("确认", "Confirm")}</button>}
      <button disabled={busy} onClick={() => choose('edit')}>{uiText("编辑", "Edit")}</button>
      <button disabled={busy} onClick={() => choose(item.reviewable ? 'reject' : 'revoke')}>{item.reviewable ? uiText('拒绝', "Reject") : uiText('停用召回', "Disable recall")}</button>
    </>}</div>
    {history && !mode && <MemoryHistory {...{ctx,item,busy,save}}/>}
  </div></section>
}

function MemoryJobs({ ctx }: { ctx: Context }) {
  const { value, error } = useLoad(() => window.desktop.preferences(ctx.host.scope, { op:'memoryJobs' }), ctx.host.scope + ctx.revision)
  if (!value) return <Status error={error} retry={ctx.retry}/>
  return <div className="group">
    {!value.jobs?.length && <section>{uiText("暂无提取任务", "No extraction tasks")}</section>}
    {value.jobs?.map(j => <section key={j.id}><div><strong>{label(j.status)}</strong><span>{j.id}</span></div>
      <time>{new Date(j.updatedAt).toLocaleString()}</time></section>)}
  </div>
}

function NewMemoryEditor({owner,busy,save,close}:{owner:MemoryScope;close:()=>void}&Editor) {
  const [kind,select] = useState<Kind>('fact')
  const [text,edit] = useState('')
  const [requestId,next] = useState(() => crypto.randomUUID())
  return <div className="group"><section><div className="memory-row">
    <select disabled={busy} aria-label={uiText("新记忆类型", "New memory type")} value={kind} onChange={e => {select(e.target.value as Kind);next(crypto.randomUUID())}}>
      {(Object.keys(kinds) as Kind[]).map(k => <option value={k} key={k}>{kinds[k]}</option>)}
    </select>
    <textarea disabled={busy} aria-label={uiText("新记忆内容", "New memory content")} maxLength={32768} rows={4} value={text}
      onChange={e => {edit(e.target.value);next(crypto.randomUUID())}}/>
    <div className="device-actions"><button disabled={busy} onClick={close}>{uiText("取消", "Cancel")}</button>
      <button disabled={busy || !text.trim()} onClick={() => void save({op:'newMemory',...owner,content:text,kind,requestId},close)}>{uiText("保存记忆", "Save memory")}</button></div>
  </div></section></div>
}

type OwnerType = MemoryScope['ownerType']|'all'
const ownerNames = {all:uiText('全部范围', "All scopes"),global:uiText('全局', "Global"),project:uiText('项目', "Project"),workerSession:uiText('任务', "Task"),agent:uiText('角色', "Roles")}
function MergeMemories({items,save,busy,close,error}:{items:Entry[];close:()=>void;error:string}&Editor) {
  const [selection,select] = useState<Set<string>>(() => new Set())
  const [text,edit] = useState('')
  const [requestId,next] = useState(() => crypto.randomUUID())
  const selected = items.filter(row => selection.has(row.id))
  const first = selected[0]
  const [review,preview] = useState(false)
  const [attempted,mark] = useState(false)
  return <Modal label={uiText("合并记忆", "Merge memories")} close={() => { if (!busy) close() }}>
    <div className="operation-panel"><fieldset disabled={busy}>
      <p>{uiText("从当前已加载的记忆中选择同一范围、同一类型的 2 至 20 条。原记录将被替代，来源会保留，可在修改历史中撤销合并。", "Select 2–20 loaded memories with the same scope and type. Originals are replaced but sources are retained. Undo in edit history.")}</p>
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
      <label>{uiText("合并后的内容", "Merged content")}<textarea rows={5} readOnly={review} value={text} maxLength={32768}
        onChange={e => { edit(e.target.value); next(crypto.randomUUID()) }}/></label>
      {error && attempted && <p className="warning" role="alert">{error} {uiText("请刷新后核对原记录。", "Refresh to verify original records.")}</p>}
      <div className="device-actions">
        <button onClick={() => review ? preview(false) : close()}>{review ? uiText('返回编辑', "Back to editing") : uiText('取消', "Cancel")}</button>
        {review ? <button disabled={selected.length !== selection.size || selected.length < 2}
          onClick={() => { mark(true); void save({op:'mergeMemory',requestId,confirmed:true,content:text,
            sources:selected.map(row => ({id:row.id,expectedVersion:row.version}))},close) }}>{uiText("确认合并", "Confirm merge")} {selected.length} {uiText("条记忆", " memories")}</button> :
          <button disabled={selected.length < 2 || !text.trim()} onClick={() => preview(true)}>{uiText("复核合并", "Review merge")}</button>}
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
    <button disabled={creating} aria-pressed={jobs} onClick={() => show(!jobs)}>{jobs ? uiText('返回记忆', "Back to memories") : uiText('提取任务', "Extraction tasks")}</button>
    {!jobs && <select disabled={creating} aria-label={uiText("记忆范围", "Memory scope")} value={scope} onChange={e => {chooseScope(e.target.value as OwnerType);choose('')}}>
      {(Object.keys(ownerNames) as OwnerType[]).filter(k => local || k === 'agent' || k === 'all')
        .map(k => <option key={k} value={k}>{ownerNames[k]}</option>)}</select>}
    {!jobs && !['global','all'].includes(scope) && <select disabled={creating} aria-label={uiText("所属对象", "Owner")} value={selected} onChange={e => choose(e.target.value)}>
      <option value="">{uiText("选择", "Select")}{ownerNames[scope]}</option>{owners.items.map(r => <option key={r.id} value={r.id}>{r.name} · {r.id}</option>)}
    </select>}
    {eligible.length > 1 && <button disabled={editor.busy} onClick={() => merging(eligible)}>{uiText("合并记忆…", "Merge memories…")}</button>}
    {!jobs && local && owner && !creating && <button disabled={editor.busy} onClick={() => create(true)}>{uiText("新增记忆", "Add memory")}</button>}
  </div>{jobs ? <MemoryJobs ctx={ctx}/> : <>{owners.footer}
    {local && owner && creating && <NewMemoryEditor owner={owner} {...editor} close={() => create(false)}/>}
    <div className="segmented">{(['active','candidate','revoked'] as const).filter(k => local || k !== 'revoked').map(key =>
    <button key={key} aria-pressed={status === key} onClick={() => select(key)}>{key === 'active' ? uiText('生效中', "Active") : key === 'candidate' ? uiText('待确认', "Awaiting confirmation") : uiText('已停用', "Disabled")}</button>)}</div>
    <form className="device-actions memory-controls" onSubmit={e => { e.preventDefault(); apply(query.trim()) }}>
      <Field value={query} onChange={s => { search(s.slice(0,256)); if (!s.trim()) apply('') }} label={uiText("搜索记忆", "Search memories")}/>
      {local && <>
        <select aria-label={uiText("记忆类型", "Memory type")} value={kind} onChange={e => chooseKind(e.target.value as typeof kind)}>
          <option value="">{uiText("所有类型", "All types")}</option>
          {(Object.keys(kinds) as Kind[]).map(k => <option key={k} value={k}>{kinds[k]}</option>)}
          <option value="skill">{uiText("技能", "Skill")}</option>
        </select>
        <select aria-label={uiText("信任状态", "Trust")} value={trust} onChange={e => chooseTrust(e.target.value as typeof trust)}>
          <option value="">{uiText("所有信任状态", "All trust levels")}</option><option value="trusted">{uiText("已信任", "Trusted")}</option><option value="untrusted">{uiText("未信任", "Untrusted")}</option>
        </select>
      </>}
      <button type="submit">{uiText("搜索", "Search")}</button>
    </form>
    <div className="group">{page.items.map(item => <MemoryRow ctx={ctx} key={item.id + ':' + item.version} item={item} {...editor}/>)}
      {page.value && !page.items.length && <section>{scope !== 'all' && !owner ? uiText('请先选择', "Select first") + ownerNames[scope] : uiText('暂无匹配的记忆', "No matching memories")}</section>}</div>{page.footer}</>}</>
}

function HostSettings({ section, ctx, ...editor }: { section: 'mcps'|'gateway'|'proxy'; ctx: Context } & Editor) {
  const { value, error } = useLoad(() => window.desktop.preferences(ctx.host.scope, { op: section }), String(ctx.revision))
  if (!value) return <Status error={error} retry={ctx.retry}/>
  if (value.mcps) return <><LocalPackage host={ctx.host} kind="mcp" refresh={ctx.retry}/>
    <Servers rows={value.mcps} ctx={ctx} {...editor}/></>
  if (value.gateway) return <><AddGatewayBot key={ctx.host.scope} host={ctx.host} refresh={ctx.retry}/>
    {value.gateway.folders && ctx.host.local && ctx.host.controlWrite ?
      <GatewayFolders key={ctx.host.scope+'/'+value.gateway.folders.revision} host={ctx.host} folders={value.gateway.folders} refresh={ctx.retry}/> :
      <p className="caption">{uiText("已信任工作区 ·", "Trusted workspaces ·")} {value.gateway.trustedWorkspaceCount}</p>}
    <div className="group">{value.gateway.bots.map(row => <section key={row.id}>
      <div><strong>{row.name}</strong><span>{!row.enabled ? uiText('已停用', "Disabled") : row.pairing?.connectionFailed ? uiText('连接失败，请检查本机配置', "Connection failed. Check local settings") : row.connected ? uiText('已连接', "Connected") : row.running ? uiText('连接中', "Connecting") : uiText('未运行', "Not running")}</span></div>
      <BotBindings key={ctx.host.scope+'/'+row.id+'/'+row.pairing?.revision} bot={row} host={ctx.host} refresh={ctx.retry}/>
      <Switch label={row.name} enabled={row.enabled} disabled={editor.busy}
        toggle={enabled => void editor.save({ op: 'bot', id: row.id, enabled })}/>
    </section>)}{!value.gateway.bots.length && <section>{uiText("尚未配置网关机器人", "No gateway bots configured")}</section>}</div></>
  if (!value.proxy?.length) return <p className="caption">{uiText("主机未提供代理配置", "No proxy settings available from host")}</p>
  return <><p className="caption">{uiText("填写不含登录凭据的代理地址。受保护的字段仅在主机管理。", "Enter a proxy URL without credentials. Protected fields are managed on the host.")}</p>
    {value.proxy.map(profile => <ProxyForm key={profile.id} profile={profile} {...editor}/>)}</>
}

export function Preferences({ section, ...ctx }: { section: Section } & Context) {
  const { busy, save, notice, error } = useWrite(ctx)
  const host = ctx.host
  const props = { ctx, busy, save }
  return <><p className="caption">{uiText("当前直连来源 ·", "Current direct connection ·")} {host.name}</p>
    {host.demo || !host.online || host.readOnly ? <p role="status">{uiText("请连接有管理权限的主机。", "Connect to a host with management access.")}</p> : <>
      {notice}
      {section === 'roles' ? <Roles {...props}/> : section === 'memory' ? <Memory key={host.scope} error={error} {...props}/> :
        <HostSettings section={section} {...props}/>}
    </>}
  </>
}
