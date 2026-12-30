import { FormAssist } from '../../ui/FormAssist'
import { SandboxOptions } from '../../ui/SessionPermissions'
import { DraftImages, ImagePicker, imageIssue } from '../conversation/Composer'
import { useEffect, useMemo, useRef, useState } from 'react'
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
  close: () => void; submit: (input: Omit<Draft,'requestId'>, message: string, sendFirst: boolean, files:File[]) => void
  retry?: { draft: Draft; message: string; files:File[] }
}) {
  const { scope, project, awaitingProject, parent } = target
  const device = devices.find(d => d.scope === scope)
  const task = !!project || !!awaitingProject
  const eligible = useMemo(() => devices.filter(d => task ? d.tasks : d.chat), [devices, task])
  const connected = eligible.some(d => d.scope === scope)
  const withDraft = device && !device.readOnly && device.messages !== false
  const [permission, setPermission] = useState<Sandbox | undefined>(retry?.draft.sandbox)
  const [message, write] = useState(retry?.message ?? '')
  const [files,setFiles] = useState<File[]>(retry?.files ?? [])
  const messageInput = useRef<HTMLTextAreaElement>(null)
  const [issue,warn] = useState('')
  const hasDraft = !!message.trim() || files.length > 0
  function attach(incoming:File[]) {
    if (!withDraft || !incoming.length) return
    const message = imageIssue(files,incoming)
    warn(message)
    if (!message) setFiles(files.concat(incoming))
  }
  const [taskTitle,renameTask] = useState(() => retry?.draft.projectId ? retry.draft.title : '新任务_' + crypto.randomUUID().slice(0, 6))
  const [chatTitle] = useState(() => retry?.draft.projectId === null ? retry.draft.title : '新对话')
  const [provider, setProvider] = useState(retry?.draft.providerId ?? '')
  const [model, setModel] = useState(retry?.draft.model ?? '')
  const [version, reload] = useState(0)
  const [restored, setRestored] = useState(retry?.draft.agentId)
  const selection = restored && !target.roleId ? { ...target, roleId: restored } : target
  const projectId = project ? rawID(project.id) : null
  const [discussionMode, discuss] = useState(!!retry?.draft.discussion)
  const discussion = !!(projectId && device?.projectDiscussion && discussionMode)
  const ready = connected && !awaitingProject
  useEffect(() => window.desktop.onEvent(event => {
    if (event.kind === 'inventoryChanged' && event.scope === scope && event.changes) reload(x => x + 1)
  }), [scope])
  const { value: options, error: loadError } = useLoad(() => ready
    ? discussion && projectId ? window.desktop.discussionCatalog(projectId, scope) : window.desktop.catalog(projectId, provider || undefined, scope) : Promise.resolve(null),
    JSON.stringify([scope, ready, projectId, provider, version, discussion]))
  const available = options?.providers.filter(p => p.available !== false) ?? []
  const active = provider || available.find(p => p.id === options?.defaultProviderId)?.id || available[0]?.id
  const role = resolveRole(selection, options)
  const choices = useMemo(() => {
    const choices: ChatBot[] = options ? options.agents.map(a => ({ ...a, id: scoped(scope, a.id),
      deviceName: eligible.length > 1 ? device?.name : undefined })) : []
    const hosts = new Set(eligible.map(d => d.scope))
    for (const bot of bots) {
      const host = scopeOf(bot.id)
      if (!hosts.has(host) || (parent && host !== scope)) continue
      if (host !== scope || awaitingProject) choices.push(bot)
    }
    return choices
  }, [bots, eligible, device, scope, awaitingProject, options, parent])
  const selectedRole = awaitingProject ? selection.roleId : role
  const supportsPermissions = device?.demo || available.find(p => p.id === active)?.supportsPermissions === true
  const canCreate = ready && (!parent || (options?.taskHierarchyCapabilities?.createChild && taskTitle.trim() && scopeOf(parent.id)===scope)) && !!role && available.some(p => p.id === active) && (!model || options?.models.some(m => m.id === model))
  function change(next: Creation) {
    if (parent && (next.scope !== scope || next.project?.id !== project?.id || next.parent?.id !== parent.id)) return
    if (files.length && (scope !== next.scope || project?.id !== next.project?.id)) {
      warn('切换设备或项目前，请先移除草稿中的图片。')
      return
    }
    if (scope !== next.scope || project?.id !== next.project?.id || awaitingProject !== next.awaitingProject) {
      setProvider('')
      setPermission(undefined)
      discuss(false)
      setModel('')
    }
    setRestored(undefined)
    changeTarget(next)
  }
  function create(sendFirst = false) {
    if (!canCreate || !role || !active || (!withDraft && hasDraft)) return
    submit({ ...(parent && {parentLogicalSessionId:rawID(parent.id)}), ...(discussion && { discussion: true as const }), title: discussion ? '项目讨论' : task ? taskTitle.trim() : chatTitle, agentId: role, projectId, providerId: active,
      model: discussion ? undefined : model || undefined, sandbox: !discussion && supportsPermissions ? permission : undefined }, withDraft ? message : '', sendFirst, files)
  }
  return <Modal close={close} label={parent ? '创建子任务 · '+parent.title : project ? '新建会话 · ' + project.name : task ? '新建会话' : '新建聊天'}>
    <form className="creation" onDragOver={e => e.preventDefault()} onDrop={e => {e.preventDefault(); attach([...e.dataTransfer.files])}} onSubmit={e => { e.preventDefault(); create() }}>
      <fieldset>
        {parent && <><label>子任务标题<input value={taskTitle} maxLength={512} onChange={e=>renameTask(e.target.value)}/></label>
          {device?.local && device.controls && device.controlWrite && connected &&
            <FormAssist key={scope+'/'+parent.id} scope={scope} formType="workerSession" values={{title:taskTitle}}
              apply={fields=>{ if('title' in fields)renameTask(fields.title) }}/>}
          {options && !options.taskHierarchyCapabilities?.createChild && <p role="alert">目标主机没有开放子任务创建。</p>}</>}
        {!parent && projectId && device?.projectDiscussion && <div className="segmented" role="group" aria-label="会话类型">
          {(['项目任务','项目讨论'] as const).map((title, i) =>
            <button key={title} type="button" aria-pressed={discussion === !!i} onClick={() => {
              discuss(!!i); setProvider(''); setModel(''); setPermission(undefined)
            }}>{title}</button>)}
        </div>}
        {(withDraft || !device || !!message) && <textarea ref={messageInput} maxLength={16000} aria-label="首条消息草稿" aria-describedby="draft-hint" value={message}
          onPaste={e => {if (e.clipboardData.files.length) {e.preventDefault();attach([...e.clipboardData.files])}}}
          onChange={e => write(e.target.value)} placeholder={task ? '输入一些文字…' : '这次想聊什么？'}/>}
        {files.length > 0 && <div className="draft-files"><DraftImages files={files} disabled={false}
          change={next => { setFiles(next); warn('') }}/></div>}
        {issue && <p role="alert" className="warning">{issue}</p>}
        <div className="creation-options">
          {(eligible.length > 1 || !connected) && <label title="设备" className="creation-host">
            {device && <DeviceBadge id={device.id} icon={device.deviceIcon} side={16}/>}
            <select disabled={!!parent} aria-label="设备" value={connected ? scope : ''} onChange={e => change(chooseHost(selection, e.target.value))}>
              {!connected && <option value="" disabled>设备不可用</option>}
              {eligible.map(d => <option key={d.scope} value={d.scope}>{d.name}</option>)}
            </select><ChevronDown size={12}/></label>}
          <label title="项目"><Folder size={14}/><select disabled={!!parent} aria-label="项目" value={project?.id ?? (task ? 'waiting' : '')}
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
            {choices.map(a => <option key={a.id} value={a.id}>
              {a.name}{a.deviceName && ' · ' + a.deviceName}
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
            <label hidden={discussion} title="模型"><Cpu size={14}/><select aria-label="模型" disabled={discussion || !options.models.length} value={model} onChange={e => setModel(e.target.value)}>
              <option value="">设备默认模型</option>
              {options.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select><ChevronDown size={12}/></label>
          </div>
          {discussion ? null : supportsPermissions ? <div className="initial-permission">
            <span>初始权限</span>
            <SandboxOptions initial value={permission} change={setPermission}/>
            {permission === 'danger-full-access' && <p role="alert" className="warning">允许访问工作区外的文件，并关闭操作审批。</p>}
          </div> : <p className="caption">当前执行引擎不支持更改权限。</p>}
          {(!role || !active) && <p className="warning">请选择目标设备上可用的 BOT 和 Provider。</p>}
        </>}
        {connected && device && eligible.length === 1 && !device.demo && <p className="caption">创建到 · {device.name}</p>}
        {!withDraft && hasDraft && <p className="warning">目标设备不支持消息，请先移除草稿或切换设备。</p>}
        <footer>{withDraft && <ImagePicker disabled={!connected || files.length >= 8} attach={attach} editor={messageInput} fail={warn}/>}{withDraft && <span id="draft-hint" className="caption">仅创建会保留草稿。</span>}
          <button type="button" onClick={close}>取消</button>
          <button className={hasDraft ? undefined : 'primary'} disabled={!canCreate || (!withDraft && hasDraft)}>创建</button>
          {withDraft && hasDraft && <button type="button" className="primary" disabled={!canCreate}
            onClick={() => create(true)}>创建并发送</button>}
        </footer>
      </fieldset>
    </form>
  </Modal>
}

export type PendingProject = { name:string; scope:string; requestId:string; path?:string }
export function NewProject({ devices, pending, remember, close, created }: {
  devices: Device[]; pending?:PendingProject; remember:(pending?:PendingProject)=>void
  close: () => void; created: (device:Device,project: Project) => void
}) {
  const [scope, select] = useState(pending?.scope ?? devices[0]?.scope)
  const device = devices.find(d => d.scope === scope)
  const [name, rename] = useState(pending?.name ?? '')
  const [path, change] = useState<string | undefined>(pending?.path)
  const [busy, wait] = useState(false)
  const locked = useRef(false)
  const [message, report] = useState('')
  const [revision,bump] = useState(0)
  const [count,more] = useState(50)
  const [query,search] = useState('')
  const remote = device && !device.local && !pending
  const {value,error} = useLoad(async () => {
    if (!remote) return
    return window.desktop.projectDirectory(path ? {op:'browse',path} : {op:'roots'},scope)
  }, JSON.stringify([scope,remote,path,revision]))
  const page = value?.kind === 'directory' ? value.page : undefined
  const listed = page?.directories ?? (value?.kind === 'roots' ? value.roots : [])
  const names = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    return q ? listed.filter(n => n.toLocaleLowerCase().includes(q)) : listed
  },[listed,query])
  const navigate = (next?:string) => { change(next); search(''); more(50); report('') }
  async function run() {
    if (locked.current || !device || !name.trim() || (!pending && !device.local && (!page || page.gitRestriction))) return
    locked.current = true
    wait(true)
    report('')
    const attempt = pending ?? {scope,name:name.trim(),requestId:crypto.randomUUID(),path:page?.path}
    const {requestId,name:chosen} = attempt
    try {
      const result = pending ? await window.desktop.projectDirectory({op:'receipt',name:chosen,requestId},scope) :
        device.local ? await window.desktop.localProject(chosen,requestId,scope) :
        await window.desktop.projectDirectory({op:'create',name:chosen,path:page!.path,requestId,confirmed:true},scope)
      if (result?.kind === 'created') {
        remember()
        created(device,result.project)
      } else if (result?.kind === 'unknown') remember(attempt)
      else if (result?.kind === 'rejected') { remember(); report(explain(new Error(result.code))) }
    } catch (e) { report(explain(e)) }
    finally { locked.current = false; wait(false) }
  }
  return <Modal label="新建项目" close={() => { if (!busy) close() }}>
    <div className="operation-panel">
      <fieldset disabled={busy || !!pending}>
        <label>目标设备<select value={scope} onChange={e => {select(e.target.value);navigate()}}>
          {!device && <option value={scope}>原设备已断开</option>}
          {devices.map(d => <option key={d.scope} value={d.scope}>{d.name}{d.local ? ' · 本机' : ' · 远端'}</option>)}
        </select></label>
        <label>项目名称<input autoFocus value={name} maxLength={100} onChange={e=>rename(e.target.value)}/></label>
        {device?.local && device.controls && device.controlWrite && !pending && <FormAssist key={scope} scope={scope}
          formType="project" values={{name}} apply={fields=>{if('name' in fields)rename(fields.name)}}/>}
        {device?.local && !pending && <p className="caption">在系统选择器中选择电脑上的项目文件夹。取消选择不会创建项目。</p>}
        {remote && <section>
          <div className="session-tools">
            <strong className="clip" title={path}>{path ?? '主机授权的目录'}</strong>
            {path && <button onClick={()=>navigate(page?.parent ?? undefined)}>上一级</button>}
            <button onClick={()=>bump(v=>v+1)}>刷新目录</button>
          </div>
          {!value ? <Status error={error}/> : <>
            {page?.gitRestriction && <p className="warning">请选择仓库的主工作树根目录。
              {page.gitRestriction.mainPath && <button onClick={()=>navigate(page.gitRestriction?.mainPath)}>转到主工作树</button>}</p>}
            {listed.length > 10 && <Field label="筛选当前目录" value={query} onChange={q=>{search(q);more(50)}}/>}
            <div className="scroller project-directory">
              {names.slice(0,count).map(n => <button className="nav-row" key={n} title={n}
                onClick={()=>navigate(page ? page.path.replace(/\/$/,'')+'/'+n : n)}><Folder size={15}/><span className="clip">{n}</span></button>)}
              {count < names.length && <button onClick={()=>more(count+50)}>显示更多目录</button>}
              {!names.length && <small>{query ? '未匹配到目录' : page ? '没有子目录' : '此设备没有共享项目目录'}</small>}
            </div>
          </>}
        </section>}
      </fieldset>
      {pending && <section role="status">「{pending.name}」的创建结果尚未确认。查询原回执不会再次创建项目。
        {pending.path && <span className="clip" title={pending.path}>{pending.path}</span>}
        <small>请求编号 {pending.requestId}</small></section>}
      {!device && <p className="warning">原设备已离线或授权已变化，请先核对目标设备的项目列表。</p>}
      {message && <p role="alert" className="warning">{message}</p>}
      <footer>
        {pending && <button disabled={busy} onClick={()=>{remember();close()}}>已核对项目列表，结束查询</button>}
        <button disabled={busy} onClick={close}>{pending ? '稍后核对' : '取消'}</button>
        <button className="primary" disabled={busy || !name.trim() || !device || (!pending && !device.local && (!page || !!page.gitRestriction))}
          onClick={()=>void run()}>{pending ? '查询原回执' : device?.local ? '选择文件夹并创建' : '在此目录创建项目'}</button>
      </footer>
    </div>
  </Modal>
}
