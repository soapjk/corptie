import { uiText } from '../../../bridge/locale'
import { useRef, useState } from 'react'
import type { Control, Project, Session } from '../../../bridge/api'
import type { ContextOperation, ContextResult } from '../../../main/contextActions'
import { rawID,scopeOf } from '../../../bridge/devices'
import { explain,Field,Modal,Status,useLoad } from '../../ui/common'
import { label } from '../../ui/status'
import { usePages } from '../management/Panel'

type Model = Extract<ContextResult,{kind:'context'}>
type Action = Exclude<ContextOperation,{op:'read'}>
const names = {project:uiText('项目', "Project"),session:uiText('会话', "Session"),workerSession:uiText('任务', "Task"),agent:uiText('角色', "Roles"),webURL:uiText('网页', "Web page"),localFile:uiText('本机文件', "Local file")}
type Type = keyof typeof names
type Props = {item:Session;projects:Project[];sessions:Session[];choose:(row:Session)=>void;close:()=>void}

export default function ContextPanel({item,projects,sessions,choose,close}:Props) {
  const scope = scopeOf(item.id)
  const [revision,bump] = useState(0)
  const [message,note] = useState('')
  const [busy,working] = useState(false)
  const [proposal,ask] = useState<{action:Action;detail:string}>()
  const [mode,select] = useState<'list'|'add'|'provider'>('list')
  const locked = useRef(false)
  const {value,error} = useLoad(async()=>{
    const data = await window.desktop.contextAction(item.id,{op:'read'})
    if (data.kind !== 'context') throw Error('TARGET_CHANGED')
    return data
  },JSON.stringify([item.id,revision]))
  const reload = ()=>{ask(undefined);bump(v=>v+1)}
  function confirm(detail:string,action:Action) { note('');ask({action,detail}) }
  async function submit(action:Action) {
    if (locked.current) return
    locked.current = true
    working(true)
    note('')
    try {
      const result = await window.desktop.contextAction(item.id,action)
      if (result.kind === 'cancelled') return
      if (result.kind === 'waiting') note(uiText('已安排在当前轮结束后切换。', "Switch scheduled after this turn."))
      else if (result.kind === 'switched') note(result.ready ? uiText('引擎已切换。', "Engine switched.") : uiText('已切换，工具仍在准备。', "Switched. Tools are still starting."))
      else note(uiText('已更新会话上下文。', "Session context updated."))
      select('list')
    } catch (e) { note(explain(e) + uiText(' 请核对刷新后的结果。', " Check the refreshed result.")) }
    finally { locked.current = false;working(false);reload() }
  }
  const allowed = sessions.filter(s=>scopeOf(s.id) === scope && !s.summaryOnly && !s.shadowOwnerSessionId &&
    s.sessionPurpose !== 'coordinationShadow' && s.id !== item.id && (!item.logicalSessionId || item.logicalSessionId !== s.logicalSessionId))
  return <Modal label={uiText("上下文与引擎", "Context and engine")} close={()=>{if (!busy) close()}}>
    <div className="operation-panel">
      <strong className="clip" title={item.title}>{item.device?.name} · {item.title}</strong>
      {!value ? <Status error={error} retry={reload}/> : <>
        <fieldset disabled={busy || !!proposal}>
          <div className="segmented">
            <button aria-pressed={mode === 'list'} onClick={()=>select('list')}>{uiText("已有引用", "References")}</button>
            {value.references && <button aria-pressed={mode === 'add'} onClick={()=>select('add')}>{uiText("新增引用", "Add reference")}</button>}
            {value.providers && <button aria-pressed={mode === 'provider'} onClick={()=>select('provider')}>{uiText("执行引擎", "Provider")}</button>}
          </div>
          {mode === 'list' && (!value.references ? <p>{uiText("主机未能读取引用，请刷新后重试。", "Could not read references. Refresh to retry.")}</p> :
            !value.references.length ? <p>{uiText("尚未添加上下文引用。", "No context references yet.")}</p> : value.references.map(ref=>{
              const id = {referenceId:ref.referenceId,updatedAt:ref.updatedAt}
              const target = ref.targetId && allowed.find(s=>ref.targetType === 'session' ? rawID(s.id) === ref.targetId :
                ref.targetType === 'workerSession' && s.workerSessionId && rawID(s.workerSessionId) === ref.targetId)
              const change = {item:id,before:value.before,requestId:crypto.randomUUID(),confirmed:true as const}
              return <section key={ref.referenceId}>
                <strong>{ref.displayName}</strong>
                <small>{names[ref.targetType]} · {ref.enabled ? uiText('已启用', "Enabled") : uiText('已停用', "Disabled")} · {label(ref.status)}</small>
                {ref.targetId && <small>{ref.targetId}</small>}
                <div className="session-tools">
                  {target && <button onClick={()=>{close();choose(target)}}>{uiText("转到会话", "Go to session")}</button>}
                  <button onClick={()=>void window.desktop.copy(ref.targetId ?? ref.displayName).then(()=>note(uiText('已复制', "Copied")),()=>note(uiText('复制失败', "Copy failed")))}>
                    {ref.targetId ? uiText('复制编号', "Copy ID") : uiText('复制名称', "Copy name")}</button>
                  <button onClick={()=>confirm((ref.enabled ? uiText('停用', "Disable") : uiText('启用', "Enable"))+uiText('引用「', "Reference 「")+ref.displayName+'」',
                    {op:'toggle',...change,enabled:!ref.enabled})}>{ref.enabled ? uiText('停用', "Disable") : uiText('启用', "Enable")}</button>
                  {(ref.targetType === 'webURL' || ref.targetType === 'localFile') &&
                    <button onClick={()=>confirm(uiText('从来源重新读取「', "Reload 「")+ref.displayName+'」',{op:'refresh',...change})}>{uiText("刷新来源", "Refresh source")}</button>}
                  {value.local && ref.targetType === 'localFile' &&
                    <button onClick={()=>confirm(uiText('选择本机文件替换「', "Choose a local file to replace 「")+ref.displayName+'」',
                      {op:'file',replace:id,before:value.before,requestId:crypto.randomUUID(),confirmed:true})}>{uiText("替换文件…", "Replace file…")}</button>}
                  <button onClick={()=>confirm(uiText('从此会话移除引用「', "Remove reference 「")+ref.displayName+uiText('」，保留原内容', "」 and keep the original"),{op:'remove',...change})}>{uiText("移除引用", "Remove reference")}</button>
                </div>
              </section>
            }))}
          {mode === 'add' && <Add key={revision} scope={scope} value={value} sessions={allowed}
            projects={projects.filter(p=>scopeOf(p.id) === scope)} confirm={confirm}/>}
          {mode === 'provider' && <>
            <p>{uiText("当前引擎 ·", "Current engine ·")} {value.providers?.find(p=>p.id === value.active)?.name ?? value.active ?? uiText('未绑定', "Unbound")}</p>
            {value.providers?.map(p=><button key={p.id} aria-pressed={p.id === value.active}
              disabled={!p.available || !value.active || p.id === value.active}
              onClick={()=>confirm(uiText('将当前会话切换至 ', "Switch this session to ")+p.name+uiText('。后续消息由该引擎处理，已有历史保留', ". Future messages will use this engine. History will be preserved"),
                {op:'provider',before:value.before,from:value.active!,providerId:p.id,requestId:crypto.randomUUID(),confirmed:true})}>
              {p.name}{!p.available && uiText(' · 不支持会话切换', " · Switching unavailable")}</button>)}
          </>}
        </fieldset>
        {proposal && <section>
          <p>{proposal.detail}？</p>
          <footer><button disabled={busy} onClick={()=>ask(undefined)}>{uiText("取消", "Cancel")}</button>
            <button disabled={busy} className="primary" onClick={()=>void submit(proposal.action)}>{uiText("确认", "Confirm")}</button></footer>
        </section>}
      </>}
      {message && <p role="status">{message}</p>}
      {!proposal && <footer><button disabled={busy} onClick={reload}>{uiText("刷新", "Refresh")}</button><button disabled={busy} onClick={close}>{uiText("完成", "Done")}</button></footer>}
    </div>
  </Modal>
}

function validWebAddress(text:string) {
  try {
    const value = new URL(text)
    return ['http:','https:'].includes(value.protocol) && !value.username && !value.password
  } catch { return false }
}
function Add({scope,value,sessions,projects,confirm}:{scope:string;value:Model;confirm:(detail:string,action:Action)=>void}
  & Pick<Props,'projects'|'sessions'>) {
  const [type,select] = useState<Type>('project')
  const [query,edit] = useState('')
  const roles = usePages<Control>(cursor => type === 'agent' ? window.desktop.control(scope,'agents',cursor) :
    Promise.resolve({items:[],nextCursor:null}),JSON.stringify([scope,type]))
  const options = type === 'project' ? projects.map(p=>({name:p.name,id:rawID(p.id)})) :
    type === 'agent' ? roles.items : type === 'session' || type === 'workerSession' ?
      sessions.flatMap(row=>type === 'session' ? [{id:rawID(row.id),name:row.title}] :
        row.workerSessionId ? [{id:rawID(row.workerSessionId),name:row.title}] : []) : []
  const q = query.toLocaleLowerCase().trim()
  const matches = options.filter(row=>!q || row.name.toLocaleLowerCase().includes(q) || row.id.toLocaleLowerCase().includes(q))
  const [limit,more] = useState(40)
  const change = {before:value.before,confirmed:true as const,requestId:crypto.randomUUID()}
  return <>
    <label>{uiText("引用类型", "Reference type")}<select value={type} onChange={e=>{select(e.target.value as Type);edit('');more(40)}}>
      {(Object.keys(names) as Type[]).filter(k=>k !== 'localFile' || value.local).map(k=><option key={k} value={k}>{names[k]}</option>)}
    </select></label>
    {type === 'webURL' ? <>
      <label>{uiText("网页地址", "Web address")}<input type="url" maxLength={4096} autoComplete="off" value={query} onChange={e=>edit(e.target.value)}/></label>
      <button disabled={!validWebAddress(query)} onClick={()=>confirm(uiText('由当前主机读取网页并将内容加入会话上下文 · ', "The current host will read this page and add it to session context · ")+query.trim(),
        {op:'web',address:query.trim(),...change})}>{uiText("引用网页", "Reference page")}</button>
    </> : type === 'localFile' ?
      <button onClick={()=>confirm(uiText('在系统选择器中选择本机文件，供当前会话引用', "Choose a local file to reference in this session"),{op:'file',...change})}>{uiText("选择本机文件…", "Choose local file…")}</button> : <>
      <Field label={uiText("按名称或编号筛选", "Filter by name or ID")} value={query} onChange={q=>{edit(q);more(40)}}/>
      {matches.slice(0,limit).map(row=><button key={row.id} onClick={()=>confirm(uiText('引用', "Reference")+names[type]+'「'+row.name+'」 · '+row.id,
        {op:'add',...change,targetType:type,targetId:row.id})}>{row.name} · {row.id}</button>)}
      {matches.length === 0 && (type !== 'agent' || roles.value) && <small>{uiText("已加载的列表里没有匹配项。", "No matches in the loaded list.")}</small>}
      {matches.length > limit && <button onClick={()=>more(n=>n+40)}>{uiText("显示更多结果", "Show more results")}</button>}
      {type === 'agent' && roles.footer}
    </>}
  </>
}
