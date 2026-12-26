import { roleName, roleNameHint } from '../../../bridge/roleName'
import { useEffect, useMemo, useState } from 'react'
import { MessageSquare, Folder, ChevronRight, ChevronDown, Cpu, UserRound, Boxes } from 'lucide-react'
import type { Draft, Hit, Project, Sandbox } from '../../../bridge/api'
import { explain, Field, Modal, Status, useLoad } from '../../ui/common'

import type { Device } from '../../../bridge/devices'
import { rawID, scoped, scopeOf } from '../../../bridge/devices'
import { chooseHost, chooseProject, chooseRole, resolveRole, type Creation } from '../../../client/creation'
import { DeviceBadge } from '../../ui/DeviceBadge'
import type { ChatBot } from './outline'
import { searchRow } from './inventory'
import { useDevices } from './Devices'

export function Find({ query, pick }: { query: string; pick: (row: Hit) => void }) {
  const { active, revision } = useDevices()
  const [ready, start] = useState(false)
  useEffect(() => {
    const handle = setTimeout(() => start(true), 180)
    return () => clearTimeout(handle)
  }, [])
  return <div className="results scroller" aria-label="搜索结果">
    {!ready ? <Status/> : active.map(device => <section key={device.scope + '-' + revision}>
      {!device.demo && <h3>{device.name}</h3>}
      {device.search === false ? <p>此设备未开放搜索。</p> :
        <SearchPage {...{ query, pick, device }}/>}
    </section>)}
  </div>
}
function SearchPage({ query, pick, device }: { query: string; pick: (row: Hit) => void; device: Device }) {
  const [retry, reload] = useState(0)
  const [cursor, setCursor] = useState<string | null>(null)
  const [prior, setPrior] = useState<Hit[]>([])
  const result = useLoad(() => window.desktop.search(query, cursor, device.scope),
    JSON.stringify([device.scope, query, cursor, retry]))
  const items = prior.concat((result.value?.items ?? []).map(row => searchRow(device, row)))
  return <>
    {items.map(row =>
      <button key={row.id} onClick={() => pick(row)} disabled={!row.sessionId && row.kind !== 'project'}>
        {row.sessionId ? <MessageSquare size={15}/> : <Folder size={15}/>}
        <span><strong>{row.title}</strong><small>{row.snippet}</small></span><ChevronRight size={13}/>
      </button>)}
    {!result.value ? <Status error={result.error} retry={() => reload(n => n + 1)}/> : !items.length && <p>没有匹配的项目、会话或消息</p>}
    {result.value?.nextCursor && result.value.nextCursor !== cursor && <button onClick={() => {
      setPrior(items); setCursor(result.value!.nextCursor)
    }}>加载更多</button>}
  </>
}

export function Create({ target, changeTarget, devices, projects, bots, close, submit, retry }: {
  target: Creation; changeTarget: (target: Creation) => void
  devices: Device[]; projects: Project[]; bots: ChatBot[]
  close: () => void; submit: (input: Omit<Draft,'requestId'>, message: string) => void
  retry?: { draft: Draft; message: string }
}) {
  const { scope, project, awaitingProject } = target
  const device = devices.find(d => d.scope === scope)
  const task = !!project || !!awaitingProject
  const eligible = useMemo(() => devices.filter(d => task ? d.tasks : d.chat), [devices, task])
  const connected = eligible.some(d => d.scope === scope)
  const withDraft = device && !device.readOnly && device.messages !== false
  const [permission, setPermission] = useState<Sandbox | undefined>(retry?.draft.sandbox)
  const [message, write] = useState(retry?.message ?? '')
  const [taskTitle] = useState(() => retry?.draft.projectId ? retry.draft.title : '新任务_' + crypto.randomUUID().slice(0, 6))
  const [chatTitle] = useState(() => retry?.draft.projectId === null ? retry.draft.title : '新对话')
  const [provider, setProvider] = useState(retry?.draft.providerId ?? '')
  const [model, setModel] = useState(retry?.draft.model ?? '')
  const [version, reload] = useState(0)
  const [restored, setRestored] = useState(retry?.draft.agentId)
  const selection = restored && !target.roleId ? { ...target, roleId: restored } : target
  const projectId = project ? rawID(project.id) : null
  const ready = connected && !awaitingProject
  useEffect(() => window.desktop.onEvent(event => {
    if (event.kind === 'inventoryChanged' && event.scope === scope && event.changes) reload(x => x + 1)
  }), [scope])
  const { value: options, error: loadError } = useLoad(() => ready
    ? window.desktop.catalog(projectId, provider || undefined, scope) : Promise.resolve(null),
    JSON.stringify([scope, ready, projectId, provider, version]))
  const available = options?.providers.filter(p => p.available !== false) ?? []
  const active = provider || available.find(p => p.id === options?.defaultProviderId)?.id || available[0]?.id
  const role = resolveRole(selection, options)
  const choices = useMemo(() => {
    const choices: (ChatBot & { unavailable?: boolean })[] = options ? options.agents.map(a => ({ ...a, id: scoped(scope, a.id),
      deviceName: eligible.length > 1 ? device?.name : undefined })) : []
    const allowed = new Set(choices.map(a => a.id))
    const hosts = new Set(eligible.map(d => d.scope))
    for (const bot of bots) {
      const host = scopeOf(bot.id)
      if (!hosts.has(host)) continue
      if (host !== scope || awaitingProject) choices.push(bot)
      else if (options && project && !allowed.has(bot.id)) choices.push({ ...bot, unavailable: true })
    }
    return choices
  }, [bots, eligible, device, scope, project, awaitingProject, options])
  const selectedRole = awaitingProject ? selection.roleId : role
  const supportsPermissions = device?.demo || available.find(p => p.id === active)?.supportsPermissions === true
  const canCreate = ready && !!role && available.some(p => p.id === active) && (!model || options?.models.some(m => m.id === model))
  function change(next: Creation) {
    if (scope !== next.scope || project?.id !== next.project?.id || awaitingProject !== next.awaitingProject) {
      setProvider('')
      setPermission(undefined)
      setModel('')
    }
    setRestored(undefined)
    changeTarget(next)
  }
  function create() {
    if (!canCreate || !role || !active || (!withDraft && message)) return
    submit({ title: task ? taskTitle : chatTitle, agentId: role, projectId, providerId: active,
      model: model || undefined, sandbox: supportsPermissions ? permission : undefined }, withDraft ? message : '')
  }
  return <Modal close={close} label={project ? '新建会话 · ' + project.name : task ? '新建会话' : '新建聊天'}>
    <form className="creation" onSubmit={e => { e.preventDefault(); create() }}>
      <fieldset>
        {(withDraft || !device || !!message) && <textarea aria-label="首条消息草稿" aria-describedby="draft-hint" value={message}
          onChange={e => write(e.target.value)} placeholder={task ? '输入一些文字…' : '这次想聊什么？'}/>}
        <div className="creation-options">
          {(eligible.length > 1 || !connected) && <label title="设备" className="creation-host">
            {device && <DeviceBadge id={device.id} icon={device.deviceIcon} side={16}/>}
            <select aria-label="设备" value={connected ? scope : ''} onChange={e => change(chooseHost(selection, e.target.value))}>
              {!connected && <option value="" disabled>设备不可用</option>}
              {eligible.map(d => <option key={d.scope} value={d.scope}>{d.name}</option>)}
            </select><ChevronDown size={12}/></label>}
          <label title="项目"><Folder size={14}/><select aria-label="项目" value={project?.id ?? (task ? 'waiting' : '')}
            onChange={e => {
              const picked = projects.find(p => p.canCreate && p.id === e.target.value)
              if (picked || !e.target.value) change(chooseProject(selection, picked))
            }}>
            {awaitingProject && <option value="waiting" disabled>请选择项目</option>}
            {device?.chat && <option value="">普通聊天</option>}
            {projects.filter(p => p.canCreate).map(p => <option key={p.id} value={p.id}>{p.name}{p.device && ' · ' + p.device.name}</option>)}
          </select><ChevronDown size={12}/></label>
          <label title="BOT"><UserRound size={14}/><select aria-label="BOT" value={selectedRole ? scoped(scope, selectedRole) : ''}
            onChange={e => change(chooseRole(selection, e.target.value))}>
            {!selectedRole && <option value="" disabled>{selection.roleId && options ? 'BOT 不可用，请重选' : '请选择 BOT'}</option>}
            {choices.map(a => <option key={a.id} value={a.id} disabled={a.unavailable}>
              {a.name}{a.deviceName && ' · ' + a.deviceName}{a.unavailable && ' · 此项目不可用'}
            </option>)}
          </select><ChevronDown size={12}/></label>
        </div>
        {!connected ? <p role="alert" className="warning">目标设备未连接或无创建权限，草稿已保留。</p>
          : awaitingProject ? <p className="caption">请选择项目后再创建任务会话。</p>
          : !options ? <Status error={loadError} retry={() => { setProvider(''); reload(x => x + 1) }}/> : <>
          <div className="creation-options">
            <label title="Provider"><Boxes size={14}/><select aria-label="Provider" value={active ?? ''} onChange={e => { setProvider(e.target.value); setModel('') }}>
              {options.providers.map(p => <option key={p.id} value={p.id} disabled={p.available === false}>{p.name}{p.available === false ? ' · 不可用' : ''}</option>)}
            </select><ChevronDown size={12}/></label>
            <label title="模型"><Cpu size={14}/><select aria-label="模型" disabled={!options.models.length} value={model} onChange={e => setModel(e.target.value)}>
              <option value="">设备默认模型</option>
              {options.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select><ChevronDown size={12}/></label>
          </div>
          {supportsPermissions ? <div className="initial-permission">
            <span>初始权限</span>
            <div className="segmented" role="group" aria-label="初始权限">
              {([[undefined,'设备默认'],['read-only','只读'],['workspace-write','工作区写入'],['danger-full-access','完全访问']] as const)
                .map(([value, label]) => <button key={label} type="button" aria-pressed={permission === value}
                  onClick={() => setPermission(value)}>{label}</button>)}
            </div>
            {permission === 'danger-full-access' && <p role="alert" className="warning">允许访问工作区外的文件，并关闭操作审批。</p>}
          </div> : <p className="caption">当前执行引擎不支持更改权限。</p>}
          {(!role || !active) && <p className="warning">请选择目标设备上可用的 BOT 和 Provider。</p>}
        </>}
        {connected && device && eligible.length === 1 && !device.demo && <p className="caption">创建到 · {device.name}</p>}
        {!withDraft && message && <p className="warning">目标设备不支持消息，请先移除草稿或切换设备。</p>}
        <footer>{withDraft && <span id="draft-hint" className="caption">消息将保留为草稿，创建后再发送。</span>}
          <button type="button" onClick={close}>取消</button>
          <button className="primary" disabled={!canCreate || (!withDraft && !!message)}>创建</button>
        </footer>
      </fieldset>
    </form>
  </Modal>
}

export function NewProject({ close, created }: {
  close: () => void; created: (project: { id: string; name: string }) => void
}) {
  const [revision, reload] = useState(0)
  const { value: roles, error } = useLoad(() => window.desktop.localRoles(), String(revision))
  const [name, rename] = useState('')
  const [role, choose] = useState('')
  const [newRole, type] = useState('')
  const [busy, wait] = useState(false)
  const [message, report] = useState('')
  const selected = role || roles?.[0]?.id
  async function run(add: boolean) {
    wait(true)
    report('')
    try {
      if (add) {
        choose(await window.desktop.localRole(newRole))
        type('')
        reload(n => n + 1)
      } else if (selected) {
        const project = await window.desktop.localProject(name.trim(), selected)
        if (project) created(project)
      }
    } catch (e) { report(explain(e)) }
    finally { wait(false) }
  }
  return <Modal label="新建本机项目" close={() => { if (!busy) close() }}>
    <form className="creation" onSubmit={e => { e.preventDefault(); if (name.trim() && selected && !busy) void run(false) }}>
      <fieldset disabled={busy}>
        <Field label="项目名称" autoFocus value={name} onChange={rename}/>
        {!roles ? <Status error={error} retry={() => reload(n => n + 1)}/> : <>
          {roles.length > 0 && <div className="creation-options"><label><UserRound size={14}/>
            <select aria-label="项目角色" value={selected} onChange={e => choose(e.target.value)}>
              {roles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select><ChevronDown size={12}/></label></div>}
          <Field label={roles.length ? '新角色名称（可选）' : '请先创建项目角色'} value={newRole} onChange={type}/>
          {newRole && !roleName.test(newRole) && <small className="warning">{roleNameHint}</small>}
          <button type="button" disabled={!roleName.test(newRole)} onClick={() => run(true)}>添加角色</button>
        </>}
        <p className="caption">选择电脑上的项目文件夹。角色只保存可复用的配置。</p>
        {message && <p role="alert" className="warning">{message}</p>}
        <footer><button type="button" onClick={close}>取消</button>
          <button className="primary" disabled={!name.trim() || !selected || !roles}>选择文件夹并创建</button></footer>
      </fieldset>
    </form>
  </Modal>
}
