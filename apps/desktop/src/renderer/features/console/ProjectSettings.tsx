import {useOperationResult} from '../../app/Notifications'
import {useRef,useState} from 'react'
import type {Project,Session} from '../../../bridge/api'
import {rawID,scopeOf,type Device} from '../../../bridge/devices'
import type {ProjectOperation,ProjectResult} from '../../../main/projectActions'
import {Modal,Status,explain,useLoad} from '../../ui/common'

type Detail = Extract<ProjectResult,{kind:'info'}>['info']
type Preview = Extract<ProjectResult,{kind:'preview'}>['page']
type Selected = Extract<ProjectOperation,{op:'submit'}>['selected']
type Receipt = Extract<ProjectResult,{kind:'progress'}>['receipt']
const state = {pending:'正在清理',deleted:'已删除',retained:'已保留',attention:'需要处理'}
type Props = {projects:Project[]; devices:Device[]; initial?:string; archive?:Session; close:()=>void; refresh:()=>void}

export function ProjectSettings({projects,devices,initial,archive,close,refresh}:Props) {
  const [id,select] = useState(initial || projects[0]?.id)
  const [busy,lock] = useState(false)
  const [dirty,mark] = useState(false)
  const [discard,ask] = useState(false)
  const current = projects.find(p=>p.id===id)
  const device = devices.find(d=>d.scope===scopeOf(id ?? ''))
  return <Modal label={archive?'清理归档会话':'项目管理'} close={()=>{if(!busy) dirty ? ask(true) : close()}}>
    <div className="operation-panel">
      {discard && <section><strong>放弃未保存的项目信息？</strong><footer>
        <button onClick={()=>ask(false)}>继续编辑</button><button onClick={close}>放弃修改</button>
      </footer></section>}
      {!archive && <label>项目与设备<select value={id} disabled={busy || dirty} onChange={e=>select(e.target.value)}>
        {projects.map(p=><option key={p.id} value={p.id}>{p.name} · {p.device?.name || devices.find(d=>d.scope===scopeOf(p.id))?.name}</option>)}
      </select></label>}
      {current && device ? <ProjectDetail key={current.id} device={device} project={current} archive={archive}
        close={close} refresh={refresh} lock={lock} busy={busy || discard} mark={mark} dirty={dirty}/> : <p role="alert">项目或授权已变化，请重新选择。</p>}
    </div>
  </Modal>
}
function ProjectDetail({project,device,archive,refresh,lock,busy,mark,dirty,close}:{
  close:()=>void;
  project:Project;device:Device;archive?:Session;refresh:()=>void;lock:(on:boolean)=>void;busy:boolean;mark:(on:boolean)=>void;dirty:boolean
}) {
  const [revision,bump] = useState(0)
  const [message,note] = useState('')
  const [cleanup,show] = useState(!!archive)
  const [special,select] = useState<'branch'|'delete'>()
  const [confirmName,typeName] = useState('')
  const [unknown,freeze] = useState(false)
  const [error,fail] = useState('')
  const [pending,remember] = useState<{requestId:string;selected:Selected;receipt?:Receipt}>()
  useOperationResult(error || message,error ? 'error' : message ? 'success' : undefined)
  const inFlight = useRef(false)
  const call = (op:ProjectOperation) => window.desktop.projectAction(rawID(project.id),op,device.scope)
  const retry = () => bump(n=>n+1)
  const {value,error:loadingError} = useLoad(()=>call({op:'read'}),JSON.stringify([project.id,revision]))
  const run = async (action:ProjectOperation) => {
    if (inFlight.current || busy) return
    lock(true);inFlight.current=true
    fail('');note('')
    if (action.op === 'submit') remember({requestId:action.requestId,selected:action.selected})
    try {
      const result = await call(action)
      if (result.kind === 'deleted') { refresh(); close(); return }
      if (result.kind === 'saved') {
        select(undefined)
        note(action.op === 'switch' ? '已切换维护分支至 '+action.maintenance.branch : result.state ? '修复结果 · '+result.state : '项目已更新')
        mark(false)
        retry()
        refresh()
      } else if (result.kind === 'progress') {
        remember(prior=>prior && {...prior,receipt:result.receipt})
        if (result.receipt.finished) refresh()
      }
    } catch(e) {
      const uncertain = /UNCERTAIN|CONNECTION_FAILED|INVALID_RESPONSE|TIMEOUT/.test(String(e))
      if (action.op === 'submit' && !uncertain) remember(undefined)
      if (uncertain && ['switch','deleteProject'].includes(action.op)) freeze(true)
      fail(uncertain?'尚未确认主机处理结果，请核对原请求后再操作。':explain(e))
    } finally {inFlight.current=false;lock(false)}
  }
  if (value?.kind !== 'info') return <Status error={loadingError} retry={retry}/>
  const info = value.info
  const label = info.project.name
  return <fieldset disabled={busy}>
    <strong>{device.name} · {label}</strong>
    {info.project.maintenanceBranch && <small>维护分支 · {info.project.maintenanceBranch}</small>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="warning">{error}</p>}
    {unknown ? <button onClick={()=>{select(undefined);freeze(false);fail('');retry();refresh()}}>重新读取项目状态</button>
    : special === 'branch' ? <MaintenanceBranch call={call} run={run} cancel={()=>select(undefined)}/>
    : special === 'delete' && info.project.deletionImpact ? <>
      <strong>删除项目「{label}」</strong>
      <p>项目下有 {info.project.deletionImpact.tasks} 个任务会话，含 {info.project.deletionImpact.archived} 个归档会话。删除项目会移除项目记录和关联配置，此操作无法撤销。</p>
      <label>输入完整项目名称确认<input value={confirmName} onChange={e=>typeName(e.target.value)}/></label>
      <footer><button onClick={()=>select(undefined)}>取消</button>
        <button disabled={confirmName !== label || !info.actions.delete?.available} onClick={()=>void run({op:'deleteProject',confirmed:true,
          requestId:crypto.randomUUID(),expectedImpact:info.project.deletionImpact!.stamp,name:label})}>确认删除项目</button></footer>
    </> : pending ? <>
      <strong>{pending.receipt?.finished?'清理已结束':'等待主机确认'} · {pending.selected.length} 项</strong>
      <small>请求编号 {pending.requestId}</small>
      {pending.receipt?.items.map(row=><section key={row.logicalSessionId}>
        <strong>{pending.selected.find(t=>t.logicalSessionId===row.logicalSessionId)?.title}</strong>
        <small>{state[row.state]} · {row.logicalSessionId} {row.reason}</small>
      </section>)}
      {!pending.receipt?.finished ? <button onClick={()=>void run({op:'progress',requestId:pending.requestId,
        owners:pending.selected.map(t=>t.logicalSessionId)})}>查询原请求进度</button> :
        !archive && <button onClick={()=>{remember(undefined);fail('')}}>重新预检剩余会话</button>}
    </> : cleanup ? <>
      {!archive && <button onClick={()=>{show(false);fail('')}}>返回项目信息</button>}
      <Cleanup {...{archive,label,call,run}}/>
    </> : <>
      <EditProject key={revision} {...{info,run,mark,dirty}}/>
      {info.project.maintenanceEditable && info.actions.edit.available && <button disabled={dirty}
        onClick={()=>{select('branch');fail('');note('')}}>管理维护分支…</button>}
      {device.projectDeletion && info.project.deletionImpact && <button disabled={dirty || !info.actions.delete?.available}
        onClick={()=>{typeName('');select('delete');fail('');note('')}}>查看项目删除影响…</button>}
      {device.sessionCleanup && <button disabled={dirty} onClick={()=>{show(true);fail('');note('')}}>预检活动会话批量清理</button>}
    </>}
  </fieldset>
}
type Run = (op:ProjectOperation)=>Promise<void>
function EditProject({info,run,mark,dirty}:{info:Detail;run:Run;mark:(on:boolean)=>void;dirty:boolean}) {
  const {name,description,tags}=info.project
  const before={name,description,tags}
  const [draft,change] = useState(before)
  const [repair,ask] = useState(false)
  function edit(next:typeof before) {
    mark(JSON.stringify(next)!==JSON.stringify(before))
    change(next)
  }
  return <>
    <fieldset disabled={repair || !info.actions.edit.available}>
      <label>项目名称<input value={draft.name} maxLength={512} onChange={e=>edit({...draft,name:e.target.value})}/></label>
      <label>项目说明<textarea rows={4} maxLength={16000} value={draft.description} onChange={e=>edit({...draft,description:e.target.value})}/></label>
      <label>标签，每行一个<textarea rows={2} value={draft.tags.join('\n')}
        onChange={e=>edit({...draft,tags:e.target.value.split('\n')})}/></label>
      <footer><button disabled={!dirty} onClick={()=>edit(before)}>撤销修改</button>
        <button disabled={!dirty || !draft.name.trim() || draft.tags.length>100 || draft.tags.some(t=>t.length>128)}
          onClick={()=>void run({op:'update',before,patch:{...draft,name:draft.name.trim(),
            tags:[...new Set(draft.tags.map(t=>t.trim()).filter(Boolean))]},requestId:crypto.randomUUID(),confirmed:true})}>保存项目信息</button></footer>
    </fieldset>
    {info.actions.repairLocalState?.available && (repair ? <section>
      <p>将由目标主机修复「{name}」的本地状态。</p>
      <footer><button onClick={()=>ask(false)}>取消</button><button onClick={()=>void run({op:'repair',name,requestId:crypto.randomUUID(),confirmed:true})}>确认修复</button></footer>
    </section> : <button disabled={dirty} onClick={()=>ask(true)}>修复项目本地状态</button>)}
  </>
}

function Cleanup({archive,label,call,run}:{archive?:Session;label:string;call:(op:ProjectOperation)=>Promise<ProjectResult>;run:Run}) {
  const [cursor,move] = useState<string>()
  const [version,bump] = useState(0)
  const [ids,choose] = useState(new Set<string>())
  const [typed,write] = useState('')
  const [review,inspect] = useState(false)
  const reset = (next?:string) => {move(next);choose(new Set());write('');inspect(false);bump(n=>n+1)}
  const {value,error} = useLoad(()=>call({op:'cleanup',cursor,target:archive ? {
    logicalSessionId:rawID(archive.logicalSessionId!),sessionId:rawID(archive.id)}:undefined}),JSON.stringify([archive?.id,cursor,version]))
  if (value?.kind !== 'preview') return <Status error={error} retry={()=>reset(cursor)}/>
  const page:Preview = value.page
  const selected = page.items.flatMap(row=>ids.has(row.logicalSessionId) && row.sessionId && row.stamp && row.title &&
    !row.pinned && row.state==='eligible' ? [{logicalSessionId:row.logicalSessionId,sessionId:row.sessionId,stamp:row.stamp,title:row.title}] : [])
  const phrase = archive ? selected[0]?.title : label
  return <>
    <strong>{archive?'归档会话删除预检':'活动会话批量清理预检'}</strong>
    {!page.items.length && <p>没有可检查的会话。</p>}
    {page.items.filter(row=>!review || ids.has(row.logicalSessionId)).map(row=><section key={row.logicalSessionId}>
      <button aria-pressed={ids.has(row.logicalSessionId)} disabled={review || row.state!=='eligible' || row.pinned}
        onClick={()=>{const next=new Set(ids);if(!next.delete(row.logicalSessionId)) next.add(row.logicalSessionId);choose(next)}}>
        {ids.has(row.logicalSessionId)?'已选 · ':''}{row.title || row.logicalSessionId}
      </button>
      <small>{row.logicalSessionId} · {row.pinned?'已置顶，保留':row.reason || '可选，主机将在执行前复核'}</small>
    </section>)}
    {review ? <>
      <p className="warning">将永久删除选中的 {selected.length} 个会话及其执行记录，并按主机策略处理关联文件和专用工作树。无法撤销。</p>
      <label>输入{archive?'会话':'项目'}名称「{phrase}」以确认<input value={typed} autoComplete="off" onChange={e=>write(e.target.value)}/></label>
      <footer><button onClick={()=>{inspect(false);write('')}}>返回选择</button>
        <button disabled={!selected.length || typed!==phrase} onClick={()=>void run({op:'submit',intent:archive?'single':'batch',name:label,
          requestId:crypto.randomUUID(),selected,confirmed:true})}>确认永久删除所选会话</button></footer>
    </> : <footer>
      {cursor && <button disabled={!!ids.size} onClick={()=>reset()}>回到第一页</button>}
      {page.next && <button disabled={!!ids.size} onClick={()=>reset(page.next!)}>下一页</button>}
      <button onClick={()=>reset(cursor)}>重新预检</button>
      <button disabled={!selected.length} onClick={()=>inspect(true)}>复核所选 {selected.length} 项</button>
    </footer>}
  </>
}

type Choice = Extract<ProjectOperation,{op:'switchPreview'}>['maintenance']
function MaintenanceBranch({call,run,cancel}:{call:(op:ProjectOperation)=>Promise<ProjectResult>;run:Run;cancel:()=>void}) {
  const [mode,choose] = useState<Choice['mode']>('local')
  const [selected,pick] = useState('')
  const [name,rename] = useState('')
  const [review,inspect] = useState<{maintenance:Choice;result:Extract<ProjectResult,{kind:'switchPreview'}>['result']}>()
  const [pending,wait] = useState(false)
  const [error,fail] = useState('')
  const [version,bump] = useState(0)
  const data = useLoad(()=>call({op:'branches'}),String(version))
  if (data.value?.kind !== 'branches') return <><Status error={data.error} retry={()=>bump(v=>v+1)}/><button onClick={cancel}>返回</button></>
  const opts = data.value.options
  if (!opts.git) return <><p>此项目没有可用的 Git 仓库。</p><button onClick={cancel}>返回</button></>
  if (review) {
    const {result,maintenance} = review
    return <section>
      <strong>{result.from} → {result.to}</strong>
      <p>涉及 {result.sessionCount} 个会话、{result.planCount} 个集成计划和 {result.followCount} 个跟随项。项目讨论的工作目录可能随之更换。</p>
      <footer><button onClick={()=>inspect(undefined)}>返回选择</button>
        <button onClick={()=>void run({op:'switch',previewId:result.previewId,maintenance,requestId:crypto.randomUUID(),confirmed:true})}>
          确认{maintenance.mode === 'create' ? '创建并切换' : '切换'}维护分支</button></footer>
    </section>
  }
  const branches = opts.branches.filter(row=>!row.disabledReason && !opts.taskBranches?.includes(row.name))
  const source = branches.find(row=>row.name===selected)
  const remote = mode === 'remote' && opts.remotes.filter(r=>selected.startsWith(r+'/')).sort((a,b)=>b.length-a.length)[0]
  const remoteHead = opts.remoteTips?.[selected]
  const next = name.trim()
  const choice:Choice|undefined = mode === 'remote'
    ? remote && remoteHead && next ? {mode,branch:next,remote,remoteBranch:selected.slice(remote.length+1),expectedHead:remoteHead} : undefined
    : !source ? undefined : mode === 'local' ? {mode,branch:selected,expectedHead:source.headOid}
      : next ? {mode,branch:next,base:selected,expectedHead:source.headOid} : undefined
  async function preview(maintenance:Choice) {
    wait(true);fail('')
    try {
      const value = await call({op:'switchPreview',maintenance})
      if (value.kind === 'switchPreview') inspect({maintenance,result:value.result})
    } catch (e) { fail(explain(e)) }
    finally {wait(false)}
  }
  return <fieldset disabled={pending}>
    <div className="segmented">{([['local','已有分支'],['create','新建分支'],['remote','跟踪远端']] as const).map(([key,label])=>
      <button key={key} aria-pressed={key===mode} onClick={()=>{choose(key);pick('');rename('');fail('')}}>{label}</button>)}</div>
    <label>{mode === 'create' ? '起点' : '分支'}<select value={selected} onChange={e=>pick(e.target.value)}>
      <option value="">请选择</option>
      {(mode==='remote' ? opts.remoteBranches : branches.map(row=>row.name)).map(b=><option key={b} value={b}>{b}</option>)}
    </select></label>
    {mode!=='local' && <label>本地分支名<input value={name} maxLength={512} onChange={e=>rename(e.target.value)}/></label>}
    {error && <p role="alert">{error}</p>}
    <footer><button onClick={cancel}>返回</button><button disabled={!choice || choice.branch===opts.maintenanceBranch}
      onClick={()=>choice && void preview(choice)}>{pending ? '预检中…' : '预览影响'}</button></footer>
  </fieldset>
}
