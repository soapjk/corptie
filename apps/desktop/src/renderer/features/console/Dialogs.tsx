import { roleName, roleNameHint } from '../../../bridge/roleName'
import { useEffect, useState } from 'react'
import { MessageSquare, Folder, ChevronRight, ChevronDown, Cpu, UserRound, Boxes } from 'lucide-react'
import type { Draft, Hit, Project, Sandbox } from '../../../bridge/api'
import { explain, Field, Modal, Status, useLoad } from '../../ui/common'

import type { Device } from '../../../bridge/devices'
import { rawID } from '../../../bridge/devices'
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

export function Create({ project, device, close, submit, retry, initialRoleId }: {
  device: Device
  initialRoleId?: string
  project?: Project; close: () => void; submit: (input: Omit<Draft,'requestId'>, message: string) => void
  retry?: { draft: Draft; message: string }
}) {
  const [permission, setPermission] = useState<Sandbox | undefined>(retry?.draft.sandbox)
  const withDraft = !device.readOnly && device.messages !== false
  const [message, write] = useState(withDraft ? retry?.message ?? '' : '')
  const [title] = useState(() => retry?.draft.title ?? (project ? '新任务_' + crypto.randomUUID().slice(0, 6) : '新对话'))
  const [agent, setAgent] = useState(initialRoleId ?? retry?.draft.agentId ?? '')
  const [provider, setProvider] = useState(retry?.draft.providerId ?? '')
  const [model, setModel] = useState(retry?.draft.model ?? '')
  const [version, reload] = useState(0)
  const api = window.desktop
  const projectId = project ? rawID(project.id) : null
  const { value: options, error: loadError } = useLoad(() => api.catalog(projectId, provider || undefined, device.scope),
    JSON.stringify([device.scope, projectId, provider, version]))
  const available = options?.providers.filter(p => p.available !== false) ?? []
  const active = provider || available.find(p => p.id === options?.defaultProviderId)?.id || available[0]?.id
  const role = agent ? options?.agents.find(a => a.id === agent)?.id : options?.agents[0]?.id
  const supportsPermissions = device.demo || available.find(p => p.id === active)?.supportsPermissions === true
  const canCreate = available.some(p => p.id === active) && options?.agents.some(a => a.id === role)
  function create() {
    if (!options || !canCreate || !role || !active) return
    submit({ title, agentId: role, projectId, providerId: active,
      model: model || undefined, sandbox: supportsPermissions ? permission : undefined }, withDraft ? message : '')
  }
  return <Modal close={close} label={project ? '新建会话 · ' + project.name : '新建聊天'}>
    <form className="creation" onSubmit={e => { e.preventDefault(); create() }}>
      <fieldset>
        {withDraft && <textarea aria-label="首条消息草稿" aria-describedby="draft-hint" value={message}
          onChange={e => write(e.target.value)} placeholder={project ? '输入一些文字…' : '这次想聊什么？'}/>}
        {!options ? <Status error={loadError} retry={() => { setProvider(''); reload(x => x + 1) }}/> : <>
          <div className="creation-options">
            <label title="BOT"><UserRound size={14}/><select aria-label="BOT" value={role ?? ''} onChange={e => setAgent(e.target.value)}>
              {!role && <option value="" disabled>请选择 BOT</option>}
              {options.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select><ChevronDown size={12}/></label>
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
        {!device.demo && <p className="caption">创建到 · {device.name}</p>}
        <footer>{withDraft && <span id="draft-hint" className="caption">消息将保留为草稿，创建后再发送。</span>}
          <button type="button" onClick={close}>取消</button>
          <button className="primary" disabled={!canCreate}>创建</button>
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
