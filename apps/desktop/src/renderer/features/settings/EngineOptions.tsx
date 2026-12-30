import { uiText } from '../../../bridge/locale'
import { useRef, useState } from 'react'
import type { EngineSetup } from '../../../bridge/engineSetup'
import type { Host } from '../../../bridge/api'
import type { PreferenceAction, PreferenceReply } from '../../../main/preferences'
import { explain, Modal, Status, useLoad } from '../../ui/common'

type Options = NonNullable<PreferenceReply['options']>
type Quota = NonNullable<PreferenceReply['quota']>
type Change = Extract<PreferenceAction,{op:'chooseEngine'}>
const states:Record<string,string> = {available:uiText('可用', "Available"),unsupported:uiText('此引擎未提供额度', "Quota unavailable for this engine"),failed:uiText('读取失败', "Read failed"),noAccounts:uiText('未配置账号', "No account configured"),
  pending:uiText('尚未读取', "Not loaded"),currentOnly:uiText('仅当前账号可查', "Current account only"),unavailable:uiText('暂不可用', "Unavailable"),loginRequired:uiText('需要登录', "Sign-in required"),stale:uiText('上次记录', "Last recorded"),ready:uiText('已更新', "Updated")}
function Quotas({group}:{group:Quota}) {
  return <section>
    <strong>{uiText("额度 ·", "Quota ·")} {states[group.state]}</strong>
    {group.accounts.map(a=>{
      const limits = a.usage?.rateLimitsByLimitId
      const rows = limits && Object.keys(limits).length ? Object.values(limits) : a.usage?.rateLimits ? [a.usage.rateLimits] : []
      return <section key={a.id}>
        <strong>{a.name}{a.current && uiText(' · 当前', " · Current")} · {states[a.state] ?? uiText('未知', "Unknown")}</strong>
        {a.period?.remaining != null && a.period.total != null && <span>{uiText("本期剩余", "Remaining this period")} {a.period.remaining} / {a.period.total}</span>}
        {rows.map((row,i)=><div key={i}>
          {row.limitName && <span>{row.limitName}</span>}
          {[row.primary,row.secondary].map((w,j)=>w && <p key={j}>
            {w.windowDurationMins ? w.windowDurationMins+uiText(' 分钟', " min") : j ? uiText('次要周期', "Secondary period") : uiText('主要周期', "Primary period")} · {w.usedPercent == null ? uiText('用量未知', "Usage unknown") : uiText('已用 ', "Used ")+w.usedPercent+'%'}
          </p>)}
        </div>)}
        {!rows.length && a.period?.remaining == null && <span>{uiText("没有可显示的用量", "No usage to display")}</span>}
      </section>
    })}
  </section>
}
export function EngineOptions({id,host,enabled,close}:{id:string;host:Host;enabled:boolean;close:(changed:boolean)=>void}) {
  const [revision,reload] = useState(0)
  const [data,replace] = useState<Options>()
  const [choice,choose] = useState<{input:Change;name:string}>()
  const [quota,setQuota] = useState<Quota>()
  const [message,notice] = useState('')
  const [failure,fail] = useState('')
  const [busy,lock] = useState(false)
  const changed = useRef(false)
  const pending = useRef(false)
  const {value,error} = useLoad(()=>window.desktop.preferences(host.scope,{op:'engineOptions',id}),host.scope+'/'+id+'/'+revision)
  const row = data ?? value?.options
  function dismiss() { if(!pending.current) close(changed.current) }
  function reset(){
    choose(undefined); setQuota(undefined); replace(undefined); notice(''); fail(''); reload(n=>n+1)
  }
  function prepare(field:Change['field'],value:string,name:string,current:Options) {
    choose({name,input:{op:'chooseEngine',id,field,value,before:current[field],confirmed:true}})
  }
  async function run(input:PreferenceAction){
    if(pending.current) return
    pending.current=true
    lock(true); notice(''); fail(''); choose(undefined)
    try {
      const reply = await window.desktop.preferences(host.scope,input)
      if(reply.quota) setQuota(reply.quota)
      if(reply.options) replace(reply.options)
      if(reply.pickedProgramId && reply.options) {
        const program = reply.options.programs.find(p=>p.id===reply.pickedProgramId)
        if(program && !program.selected) prepare('programId',program.id,program.path,reply.options)
        else notice(uiText('已选择此程序。', "Program selected."))
      }
      if(reply.saved){
        changed.current=true; setQuota(undefined)
        notice(reply.waiting ? uiText('已保存。当前进程仍使用原程序，重启引擎后生效。', "Saved. The current process keeps the previous program until the engine restarts.") : uiText('主机已确认切换。', "Host confirmed the switch."))
      }
    } catch(e) {
      if (input.op==='chooseEngine') changed.current=true
      fail(explain(e)+(input.op==='chooseEngine' ? uiText(' 请重新读取配置核对结果。', " Reload settings to confirm.") : ''))
    } finally { pending.current=false; lock(false) }
  }
  async function setup(input:EngineSetup) {
    if(pending.current)return
    pending.current=true
    lock(true);notice('');fail('')
    try {
      const outcome=await window.desktop.engineSetup(input)
      if (outcome==='canceled')return
      if (outcome==='opened'){notice(uiText('已在文件资源管理器打开本机运行目录。', "Local runtime folder opened in File Explorer."));return}
      changed.current=true
      reset()
      if(outcome==='updated')notice(uiText('本机来源已保存，下一次执行将使用新的配置。', "Local source saved. The next run will use these settings."))
      else notice(outcome==='available'?uiText('连接检测通过。', "Connection successful."):uiText('连接未通过，请检查程序、账号和网络后重试。', "Connection failed. Check the program, account and network."))
    } catch(e){fail(explain(e))}
    finally {pending.current=false;lock(false)}
  }
  const writable = !host.readOnly && host.online
  const providerId=id==='codex-app-server' || id==='claude-sdk' || id==='openclacky' || id==='antigravity' ? id : undefined
  return <Modal label={uiText("执行引擎设置", "Engine settings")} close={dismiss}><div className="operation-panel">
    <strong>{host.name} · {row?.name ?? uiText('执行引擎', "Provider")}</strong>
    {!row ? <Status error={error} retry={reset}/> : <fieldset disabled={busy || !!choice || !!failure}>
      <strong>{row.controlled ? uiText('托管程序', "Managed program") : uiText('执行程序', "Executable")}</strong>
      {row.programs.map(p=><section key={p.id}>
        <span>{p.path}</span><small>{[p.version,p.recommended && uiText('推荐', "Recommended"),p.selected && uiText('已选择', "Selected"),p.effective && uiText('生效中', "Active"),
          p.state==='missing' && uiText('文件缺失', "File missing"),p.selected && !p.effective && p.state==='discovered' && uiText('待重启', "Restart pending")].filter(Boolean).join(' · ')}</small>
        {!row.controlled && writable && !p.selected && p.state==='discovered' &&
          <button onClick={()=>prepare('programId',p.id,p.path,row)}>{uiText("切换程序", "Switch program")}</button>}
      </section>)}
      {!row.programs.length && <span>{uiText("主机未发现程序", "No programs found on host")}</span>}
      {writable && host.local && !row.controlled && <button onClick={()=>void run({op:'pickProgram',id})}>{uiText("添加本机程序…", "Add local program…")}</button>}
      {!!row.accounts.length && <strong>{uiText("执行账号", "Execution account")}</strong>}
      {row.accounts.map(a=><section key={a.id}><span>{a.name}{a.current ? uiText(' · 当前', " · Current") : !a.selectable ? uiText(' · 暂不可用', " · Unavailable") : ''}</span>
        {writable && !a.current && a.selectable && <button onClick={()=>prepare('accountId',a.id,a.name,row)}>{uiText("切换账号", "Switch account")}</button>}
      </section>)}
      {!!row.sources.length && <strong>{uiText("模型来源", "Model source")}</strong>}
      {row.sources.map(s=><section key={s.id}><span>{s.name}{s.selected && uiText(' · 当前', " · Current")}{!s.available && uiText(' · 不可用', " · Unavailable")}</span>
        {writable && !s.selected && s.available && <button onClick={()=>prepare('sourceId',s.id,s.name,row)}>{uiText("切换来源", "Change source")}</button>}
      </section>)}
      {host.local && writable && providerId && <>
        <strong>{uiText("本机运行环境", "Local runtime")}</strong>
        {providerId==='claude-sdk' && <div className="session-tools">
          <button onClick={()=>void setup({op:'setSource',providerId,kind:'file'})}>{uiText("选择登录文件", "Choose sign-in file")}</button>
          <button onClick={()=>void setup({op:'setSource',providerId,kind:'settings'})}>{uiText("选择模型配置", "Choose model configuration")}</button>
        </div>}
        {providerId==='codex-app-server' && <small>{uiText("使用设置中的 Codex 账号列表管理授权和导入。", "Manage access and imports in Codex accounts in Settings.")}</small>}
        {(providerId==='openclacky' || providerId==='antigravity') &&
          <small>{uiText("此引擎使用独立运行目录，请用官方工具配置登录。完成后可在此检测连接。", "This engine has a separate runtime folder. Sign in with its official tools, then check the connection here.")}</small>}
        <div className="session-tools">
          <button onClick={()=>void setup({op:'openRuntime',providerId})}>{uiText("打开运行目录", "Open runtime folder")}</button>
          {enabled && <button onClick={()=>void setup({op:'checkEngine',providerId})}>{uiText("检测连接", "Test connection")}</button>}
        </div>
      </>}
      {enabled && <button disabled={!!quota && !writable} onClick={()=>void run({op:'quota',id,refresh:!!quota})}>{quota ? uiText('刷新额度', "Refresh quota") : uiText('查看额度', "View quota")}</button>}
      {quota && <Quotas group={quota}/>}
    </fieldset>}
    {failure && <p className="warning" role="alert">{failure} <button onClick={reset}>{uiText("重新读取", "Reload")}</button></p>}
    {(busy || message) && <p role="status">{busy ? uiText('正在等待主机…', "Waiting for host…") : message}</p>}
    {choice ? <footer><strong>{uiText("在", "On ")} {host.name} {uiText("上切换到", " switch to ")} {choice.name}？</strong>
      <button onClick={()=>choose(undefined)}>{uiText("取消", "Cancel")}</button><button className="primary" onClick={()=>void run(choice.input)}>{uiText("确认切换", "Confirm switch")}</button></footer>
      : <footer><button disabled={busy} onClick={dismiss}>{uiText("完成", "Done")}</button></footer>}
  </div></Modal>
}
