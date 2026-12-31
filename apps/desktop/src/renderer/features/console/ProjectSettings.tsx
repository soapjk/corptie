import { uiText } from '../../../bridge/locale'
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
const state = {pending:uiText('正在清理', "Cleaning up"),deleted:uiText('已删除', "Deleted"),retained:uiText('已保留', "Kept"),attention:uiText('需要处理', "Needs attention")}
type Props = {projects:Project[]; devices:Device[]; initial?:string; archive?:Session; close:()=>void; refresh:()=>void}

export function ProjectSettings({projects,devices,initial,archive,close,refresh}:Props) {
  const [id,select] = useState(initial || projects[0]?.id)
  const [busy,lock] = useState(false)
  const [dirty,mark] = useState(false)
  const [discard,ask] = useState(false)
  const current = projects.find(p=>p.id===id)
  const device = devices.find(d=>d.scope===scopeOf(id ?? ''))
  return <Modal label={archive?uiText('清理归档会话', "Clean up archived sessions"):uiText('项目管理', "Manage projects")} close={()=>{if(!busy) dirty ? ask(true) : close()}}>
    <div className="operation-panel">
      {discard && <section><strong>{uiText("放弃未保存的项目信息？", "Discard unsaved project changes?")}</strong><footer>
        <button onClick={()=>ask(false)}>{uiText("继续编辑", "Keep editing")}</button><button onClick={close}>{uiText("放弃修改", "Discard changes")}</button>
      </footer></section>}
      {!archive && <label>{uiText("项目与设备", "Project and device")}<select value={id} disabled={busy || dirty} onChange={e=>select(e.target.value)}>
        {!current && <option value={id} disabled>{uiText('原项目已不可用', 'Original project unavailable')}</option>}
        {projects.map(p=><option key={p.id} value={p.id}>{p.name} · {p.device?.name || devices.find(d=>d.scope===scopeOf(p.id))?.name}</option>)}
      </select></label>}
      {current && device ? <ProjectDetail key={current.id} device={device} project={current} archive={archive}
        close={close} refresh={refresh} lock={lock} busy={busy || discard} mark={mark} dirty={dirty}/> : <p role="alert">{uiText("项目或授权已变化，请重新选择。", "Project or permissions changed. Choose again.")}</p>}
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
        note(action.op === 'switch' ? uiText('已切换维护分支至 ', "Maintenance branch changed to ")+action.maintenance.branch : result.state ? uiText('修复结果 · ', "Repair result · ")+result.state : uiText('项目已更新', "Project updated"))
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
      fail(uncertain?uiText('尚未确认主机处理结果，请核对原请求后再操作。', "Host result unknown. Check the original request before proceeding."):explain(e))
    } finally {inFlight.current=false;lock(false)}
  }
  if (value?.kind !== 'info') return <Status error={loadingError} retry={retry}/>
  const info = value.info
  const label = info.project.name
  return <fieldset disabled={busy}>
    <strong>{device.name} · {label}</strong>
    {info.project.maintenanceBranch && <small>{uiText("维护分支 ·", "Maintenance branch ·")} {info.project.maintenanceBranch}</small>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="warning">{error}</p>}
    {unknown ? <button onClick={()=>{select(undefined);freeze(false);fail('');retry();refresh()}}>{uiText("重新读取项目状态", "Reload project status")}</button>
    : special === 'branch' ? <MaintenanceBranch call={call} run={run} cancel={()=>select(undefined)}/>
    : special === 'delete' && info.project.deletionImpact ? <>
      <strong>{uiText("删除项目「", "Delete project 「")}{label}」</strong>
      <p>{uiText("项目下有", "This project has ")} {info.project.deletionImpact.tasks} {uiText("个任务会话，含", " task sessions, including ")} {info.project.deletionImpact.archived} {uiText("个归档会话。删除项目会移除项目记录和关联配置，此操作无法撤销。", " archived. Deletion permanently removes the project record and settings.")}</p>
      <label>{uiText("输入完整项目名称确认", "Enter the full project name to confirm")}<input value={confirmName} onChange={e=>typeName(e.target.value)}/></label>
      <footer><button onClick={()=>select(undefined)}>{uiText("取消", "Cancel")}</button>
        <button disabled={confirmName !== label || !info.actions.delete?.available} onClick={()=>void run({op:'deleteProject',confirmed:true,
          requestId:crypto.randomUUID(),expectedImpact:info.project.deletionImpact!.stamp,name:label})}>{uiText("确认删除项目", "Confirm project deletion")}</button></footer>
    </> : pending ? <>
      <strong>{pending.receipt?.finished?uiText('清理已结束', "Cleanup finished"):uiText('等待主机确认', "Awaiting host confirmation")} · {pending.selected.length} {uiText("项", " items")}</strong>
      <small>{uiText("请求编号", "Request ID")} {pending.requestId}</small>
      {pending.receipt?.items.map(row=><section key={row.logicalSessionId}>
        <strong>{pending.selected.find(t=>t.logicalSessionId===row.logicalSessionId)?.title}</strong>
        <small>{state[row.state]} · {row.logicalSessionId} {row.reason}</small>
      </section>)}
      {!pending.receipt?.finished ? <button onClick={()=>void run({op:'progress',requestId:pending.requestId,
        owners:pending.selected.map(t=>t.logicalSessionId)})}>{uiText("查询原请求进度", "Check original request")}</button> :
        !archive && <button onClick={()=>{remember(undefined);fail('')}}>{uiText("重新预检剩余会话", "Check remaining sessions again")}</button>}
    </> : cleanup ? <>
      {!archive && <button onClick={()=>{show(false);fail('')}}>{uiText("返回项目信息", "Back to project")}</button>}
      <Cleanup {...{archive,label,call,run}}/>
    </> : <>
      <EditProject key={revision} {...{info,run,mark,dirty}}/>
      {info.project.maintenanceEditable && info.actions.edit.available && <button disabled={dirty}
        onClick={()=>{select('branch');fail('');note('')}}>{uiText("管理维护分支…", "Manage maintenance branch…")}</button>}
      {device.projectDeletion && info.project.deletionImpact && <button disabled={dirty || !info.actions.delete?.available}
        onClick={()=>{typeName('');select('delete');fail('');note('')}}>{uiText("查看项目删除影响…", "Review deletion impact…")}</button>}
      {device.sessionCleanup && <button disabled={dirty} onClick={()=>{show(true);fail('');note('')}}>{uiText("预检活动会话批量清理", "Review active session cleanup")}</button>}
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
      <label>{uiText("项目名称", "Project name")}<input value={draft.name} maxLength={512} onChange={e=>edit({...draft,name:e.target.value})}/></label>
      <label>{uiText("项目说明", "Project description")}<textarea rows={4} maxLength={16000} value={draft.description} onChange={e=>edit({...draft,description:e.target.value})}/></label>
      <label>{uiText("标签，每行一个", "Tags, one per line")}<textarea rows={2} value={draft.tags.join('\n')}
        onChange={e=>edit({...draft,tags:e.target.value.split('\n')})}/></label>
      <footer><button disabled={!dirty} onClick={()=>edit(before)}>{uiText("撤销修改", "Undo changes")}</button>
        <button disabled={!dirty || !draft.name.trim() || draft.tags.length>100 || draft.tags.some(t=>t.length>128)}
          onClick={()=>void run({op:'update',before,patch:{...draft,name:draft.name.trim(),
            tags:[...new Set(draft.tags.map(t=>t.trim()).filter(Boolean))]},requestId:crypto.randomUUID(),confirmed:true})}>{uiText("保存项目信息", "Save project")}</button></footer>
    </fieldset>
    {info.actions.repairLocalState?.available && (repair ? <section>
      <p>{uiText("将由目标主机修复「", "The host will repair local state for 「")}{name}{uiText("」的本地状态。", "」.")}</p>
      <footer><button onClick={()=>ask(false)}>{uiText("取消", "Cancel")}</button><button onClick={()=>void run({op:'repair',name,requestId:crypto.randomUUID(),confirmed:true})}>{uiText("确认修复", "Confirm repair")}</button></footer>
    </section> : <button disabled={dirty} onClick={()=>ask(true)}>{uiText("修复项目本地状态", "Repair project state")}</button>)}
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
    <strong>{archive?uiText('归档会话删除预检', "Review archived session deletion"):uiText('活动会话批量清理预检', "Review active session cleanup")}</strong>
    {!page.items.length && <p>{uiText("没有可检查的会话。", "No sessions to check.")}</p>}
    {page.items.filter(row=>!review || ids.has(row.logicalSessionId)).map(row=><section key={row.logicalSessionId}>
      <button aria-pressed={ids.has(row.logicalSessionId)} disabled={review || row.state!=='eligible' || row.pinned}
        onClick={()=>{const next=new Set(ids);if(!next.delete(row.logicalSessionId)) next.add(row.logicalSessionId);choose(next)}}>
        {ids.has(row.logicalSessionId)?uiText('已选 · ', "Selected · "):''}{row.title || row.logicalSessionId}
      </button>
      <small>{row.logicalSessionId} · {row.pinned?uiText('已置顶，保留', "Pinned, retained"):
        row.reason==='SESSION_HAS_LOCAL_DRAFT' ? uiText('有未发送的草稿，保留', "Unsent draft, retained") :
        row.reason || uiText('可选，主机将在执行前复核', "Eligible, subject to a final host check")}</small>
    </section>)}
    {review ? <>
      <p className="warning">{uiText("将永久删除选中的", "Permanently delete ")} {selected.length} {uiText("个会话及其执行记录，并按主机策略处理关联文件和专用工作树。无法撤销。", " sessions and their execution records. The host will handle related files and dedicated worktrees. This cannot be undone.")}</p>
      <label>{uiText("输入", "Input")}{archive?uiText('会话', "Session"):uiText('项目', "Project")}{uiText("名称「", " name 「")}{phrase}{uiText("」以确认", "」 to confirm")}<input value={typed} autoComplete="off" onChange={e=>write(e.target.value)}/></label>
      <footer><button onClick={()=>{inspect(false);write('')}}>{uiText("返回选择", "Back to selection")}</button>
        <button disabled={!selected.length || typed!==phrase} onClick={()=>void run({op:'submit',intent:archive?'single':'batch',name:label,
          requestId:crypto.randomUUID(),selected,confirmed:true})}>{uiText("确认永久删除所选会话", "Permanently delete selected sessions")}</button></footer>
    </> : <footer>
      {cursor && <button disabled={!!ids.size} onClick={()=>reset()}>{uiText("回到第一页", "First page")}</button>}
      {page.next && <button disabled={!!ids.size} onClick={()=>reset(page.next!)}>{uiText("下一页", "Next page")}</button>}
      <button onClick={()=>reset(cursor)}>{uiText("重新预检", "Check again")}</button>
      <button disabled={!selected.length} onClick={()=>inspect(true)}>{uiText("复核所选", "Review selected ")} {selected.length} {uiText("项", " items")}</button>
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
  if (data.value?.kind !== 'branches') return <><Status error={data.error} retry={()=>bump(v=>v+1)}/><button onClick={cancel}>{uiText("返回", "Back")}</button></>
  const opts = data.value.options
  if (!opts.git) return <><p>{uiText("此项目没有可用的 Git 仓库。", "No Git repository available for this project.")}</p><button onClick={cancel}>{uiText("返回", "Back")}</button></>
  if (review) {
    const {result,maintenance} = review
    return <section>
      <strong>{result.from} → {result.to}</strong>
      <p>{uiText("涉及", "Affects ")} {result.sessionCount} {uiText("个会话、", " sessions, ")}{result.planCount} {uiText("个集成计划和", " integration plans and ")} {result.followCount} {uiText("个跟随项。项目讨论的工作目录可能随之更换。", " linked items. The discussion folder may change.")}</p>
      <footer><button onClick={()=>inspect(undefined)}>{uiText("返回选择", "Back to selection")}</button>
        <button onClick={()=>void run({op:'switch',previewId:result.previewId,maintenance,requestId:crypto.randomUUID(),confirmed:true})}>
          {uiText("确认", "Confirm")}{maintenance.mode === 'create' ? uiText('创建并切换', "Create and switch") : uiText('切换', "Switch")}{uiText("维护分支", "Maintenance branch")}</button></footer>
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
    <div className="segmented">{([['local',uiText('已有分支', "Existing branch")],['create',uiText('新建分支', "New branch")],['remote',uiText('跟踪远端', "Track remote")]] as const).map(([key,label])=>
      <button key={key} aria-pressed={key===mode} onClick={()=>{choose(key);pick('');rename('');fail('')}}>{label}</button>)}</div>
    <label>{mode === 'create' ? uiText('起点', "Starting point") : uiText('分支', "Branch")}<select value={selected} onChange={e=>pick(e.target.value)}>
      <option value="">{uiText("请选择", "Select")}</option>
      {(mode==='remote' ? opts.remoteBranches : branches.map(row=>row.name)).map(b=><option key={b} value={b}>{b}</option>)}
    </select></label>
    {mode!=='local' && <label>{uiText("本地分支名", "Local branch name")}<input value={name} maxLength={512} onChange={e=>rename(e.target.value)}/></label>}
    {error && <p role="alert">{error}</p>}
    <footer><button onClick={cancel}>{uiText("返回", "Back")}</button><button disabled={!choice || choice.branch===opts.maintenanceBranch}
      onClick={()=>choice && void preview(choice)}>{pending ? uiText('预检中…', "Checking…") : uiText('预览影响', "Preview impact")}</button></footer>
  </fieldset>
}
