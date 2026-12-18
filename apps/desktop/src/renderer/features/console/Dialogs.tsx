import { useEffect, useState } from 'react'
import { MessageSquare, Folder, ChevronRight } from 'lucide-react'
import type { Draft, Hit, Project, Sandbox } from '../../../bridge/api'
import { Modal, Status, useLoad } from '../../ui/common'

export function Find({ query, pick }: { query: string; pick: (row: Hit) => void }) {
  const [cursor, setCursor] = useState<string | null>(null)
  const [prior, setPrior] = useState<Hit[]>([])
  const [ready, start] = useState(false)
  useEffect(() => {
    const handle = setTimeout(() => start(true), 180)
    return () => clearTimeout(handle)
  }, [])
  const result = useLoad(() => ready ? window.desktop.search(query, cursor) :
    Promise.resolve({ items: [], nextCursor: null }), JSON.stringify([ready, query, cursor]))
  const items = prior.concat(result.value?.items ?? [])
  return <div className="results scroller" aria-label="搜索结果">
    {items.map(row =>
      <button key={row.id} onClick={() => pick(row)} disabled={!row.sessionId && row.kind !== 'project'}>
        {row.sessionId ? <MessageSquare size={15}/> : <Folder size={15}/>}
        <span><strong>{row.title}</strong><small>{row.snippet}</small></span><ChevronRight size={13}/>
      </button>)}
    {!ready || !result.value ? <Status error={result.error}/> : !items.length && <p>没有匹配的项目、会话或消息</p>}
    {result.value?.nextCursor && <button onClick={() => { setPrior(items); setCursor(result.value!.nextCursor) }}>加载更多</button>}
  </div>
}

export function Create({ project, close, submit, retry }: {
  project?: Project; close: () => void; submit: (input: Omit<Draft,'requestId'>, permission?: Sandbox) => void; retry?: Draft
}) {
  const [permission, setPermission] = useState<Sandbox>()
  const [title, setTitle] = useState(retry?.title ?? '')
  const [agent, setAgent] = useState(retry?.agentId ?? '')
  const [provider, setProvider] = useState(retry?.providerId ?? '')
  const [model, setModel] = useState(retry?.model ?? '')
  const [version, reload] = useState(0)
  const api = window.desktop
  const projectId = project?.id ?? null
  const { value: options, error: loadError } = useLoad(() => api.catalog(projectId, provider || undefined),
    JSON.stringify([projectId, provider, version]))
  const available = options?.providers.filter(p => p.available !== false) ?? []
  const active = provider || available.find(p => p.id === options?.defaultProviderId)?.id || available[0]?.id
  const role = agent || options?.agents[0]?.id
  const canCreate = !!title.trim() && available.some(p => p.id === active) && options?.agents.some(a => a.id === role)
  function create() {
    if (!options || !canCreate || !role || !active) return
    submit({ title: title.trim(), agentId: role, projectId, providerId: active,
      model: model || undefined, priority: options.priorities.includes('normal') ? 'normal' : options.priorities[0] }, permission)
  }
  return <Modal close={close} label={project ? '新建会话 · ' + project.name : '新建聊天'}>
    <form onSubmit={e => { e.preventDefault(); create() }}>
      <fieldset>
        <label>名称<input autoFocus required maxLength={180} value={title} onChange={e => setTitle(e.target.value)} placeholder="会话名称"/></label>
        {!options ? <Status error={loadError} retry={() => { setProvider(''); reload(x => x + 1) }}/> : <>
          <label>角色<select value={role ?? ''} onChange={e => setAgent(e.target.value)}>
            {options.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>Provider<select value={active ?? ''} onChange={e => { setProvider(e.target.value); setModel('') }}>
            {options.providers.map(p => <option key={p.id} value={p.id} disabled={p.available === false}>{p.name}{p.available === false ? ' · 不可用' : ''}</option>)}</select></label>
          <label>模型<select disabled={!options.models.length} value={model} onChange={e => setModel(e.target.value)}><option value="">跟随设备默认设置</option>
            {options.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <div className="initial-permission">
            <span>初始权限</span>
            <div className="segmented" role="group" aria-label="初始权限">
              {([[undefined,'设备默认'],['read-only','只读'],['workspace-write','工作区写入'],['danger-full-access','完全访问']] as const)
                .map(([value, label]) => <button key={label} type="button" aria-pressed={permission === value}
                  onClick={() => setPermission(value)}>{label}</button>)}
            </div>
            {permission === 'danger-full-access' && <p role="alert" className="warning">允许访问工作区外的文件，并关闭操作审批。</p>}
          </div>
          {(!role || !active) && <p className="warning">目标设备暂时没有可用的角色或 Provider。</p>}
        </>}
        <footer><button type="button" onClick={close}>取消</button><button className="primary" disabled={!canCreate}>创建</button></footer>
      </fieldset>
    </form>
  </Modal>
}
