import { useRef, useState } from 'react'
import type { EngineSetup } from '../../../bridge/engineSetup'
import type { Host } from '../../../bridge/api'
import type { PreferenceAction, PreferenceReply } from '../../../main/preferences'
import { explain, Modal, Status, useLoad } from '../../ui/common'

type Options = NonNullable<PreferenceReply['options']>
type Quota = NonNullable<PreferenceReply['quota']>
type Change = Extract<PreferenceAction,{op:'chooseEngine'}>
const states:Record<string,string> = {available:'可用',unsupported:'此引擎未提供额度',failed:'读取失败',noAccounts:'未配置账号',
  pending:'尚未读取',currentOnly:'仅当前账号可查',unavailable:'暂不可用',loginRequired:'需要登录',stale:'上次记录',ready:'已更新'}
function Quotas({group}:{group:Quota}) {
  return <section>
    <strong>额度 · {states[group.state]}</strong>
    {group.accounts.map(a=>{
      const limits = a.usage?.rateLimitsByLimitId
      const rows = limits && Object.keys(limits).length ? Object.values(limits) : a.usage?.rateLimits ? [a.usage.rateLimits] : []
      return <section key={a.id}>
        <strong>{a.name}{a.current && ' · 当前'} · {states[a.state] ?? '未知'}</strong>
        {a.period?.remaining != null && a.period.total != null && <span>本期剩余 {a.period.remaining} / {a.period.total}</span>}
        {rows.map((row,i)=><div key={i}>
          {row.limitName && <span>{row.limitName}</span>}
          {[row.primary,row.secondary].map((w,j)=>w && <p key={j}>
            {w.windowDurationMins ? w.windowDurationMins+' 分钟' : j ? '次要周期' : '主要周期'} · {w.usedPercent == null ? '用量未知' : '已用 '+w.usedPercent+'%'}
          </p>)}
        </div>)}
        {!rows.length && a.period?.remaining == null && <span>没有可显示的用量</span>}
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
        else notice('已选择此程序。')
      }
      if(reply.saved){
        changed.current=true; setQuota(undefined)
        notice(reply.waiting ? '已保存。当前进程仍使用原程序，重启引擎后生效。' : '主机已确认切换。')
      }
    } catch(e) {
      if (input.op==='chooseEngine') changed.current=true
      fail(explain(e)+(input.op==='chooseEngine' ? ' 请重新读取配置核对结果。' : ''))
    } finally { pending.current=false; lock(false) }
  }
  async function setup(input:EngineSetup) {
    if(pending.current)return
    pending.current=true
    lock(true);notice('');fail('')
    try {
      const outcome=await window.desktop.engineSetup(input)
      if (outcome==='canceled')return
      if (outcome==='opened'){notice('已在文件资源管理器打开本机运行目录。');return}
      changed.current=true
      reset()
      if(outcome==='updated')notice('本机来源已保存，下一次执行将使用新的配置。')
      else notice(outcome==='available'?'连接检测通过。':'连接未通过，请检查程序、账号和网络后重试。')
    } catch(e){fail(explain(e))}
    finally {pending.current=false;lock(false)}
  }
  const writable = !host.readOnly && host.online
  const providerId=id==='codex-app-server' || id==='claude-sdk' || id==='openclacky' || id==='antigravity' ? id : undefined
  return <Modal label="执行引擎设置" close={dismiss}><div className="operation-panel">
    <strong>{host.name} · {row?.name ?? '执行引擎'}</strong>
    {!row ? <Status error={error} retry={reset}/> : <fieldset disabled={busy || !!choice || !!failure}>
      <strong>{row.controlled ? '托管程序' : '执行程序'}</strong>
      {row.programs.map(p=><section key={p.id}>
        <span>{p.path}</span><small>{[p.version,p.recommended && '推荐',p.selected && '已选择',p.effective && '生效中',
          p.state==='missing' && '文件缺失',p.selected && !p.effective && p.state==='discovered' && '待重启'].filter(Boolean).join(' · ')}</small>
        {!row.controlled && writable && !p.selected && p.state==='discovered' &&
          <button onClick={()=>prepare('programId',p.id,p.path,row)}>切换程序</button>}
      </section>)}
      {!row.programs.length && <span>主机未发现程序</span>}
      {writable && host.local && !row.controlled && <button onClick={()=>void run({op:'pickProgram',id})}>添加本机程序…</button>}
      {!!row.accounts.length && <strong>执行账号</strong>}
      {row.accounts.map(a=><section key={a.id}><span>{a.name}{a.current ? ' · 当前' : !a.selectable ? ' · 暂不可用' : ''}</span>
        {writable && !a.current && a.selectable && <button onClick={()=>prepare('accountId',a.id,a.name,row)}>切换账号</button>}
      </section>)}
      {!!row.sources.length && <strong>模型来源</strong>}
      {row.sources.map(s=><section key={s.id}><span>{s.name}{s.selected && ' · 当前'}{!s.available && ' · 不可用'}</span>
        {writable && !s.selected && s.available && <button onClick={()=>prepare('sourceId',s.id,s.name,row)}>切换来源</button>}
      </section>)}
      {host.local && writable && providerId && <>
        <strong>本机运行环境</strong>
        {providerId==='claude-sdk' && <div className="session-tools">
          <button onClick={()=>void setup({op:'setSource',providerId,kind:'file'})}>选择登录文件</button>
          <button onClick={()=>void setup({op:'setSource',providerId,kind:'settings'})}>选择模型配置</button>
        </div>}
        {providerId==='codex-app-server' && <small>使用设置中的 Codex 账号列表管理授权和导入。</small>}
        {(providerId==='openclacky' || providerId==='antigravity') &&
          <small>此引擎使用独立运行目录，请用官方工具配置登录。完成后可在此检测连接。</small>}
        <div className="session-tools">
          <button onClick={()=>void setup({op:'openRuntime',providerId})}>打开运行目录</button>
          {enabled && <button onClick={()=>void setup({op:'checkEngine',providerId})}>检测连接</button>}
        </div>
      </>}
      {enabled && <button disabled={!!quota && !writable} onClick={()=>void run({op:'quota',id,refresh:!!quota})}>{quota ? '刷新额度' : '查看额度'}</button>}
      {quota && <Quotas group={quota}/>}
    </fieldset>}
    {failure && <p className="warning" role="alert">{failure} <button onClick={reset}>重新读取</button></p>}
    {(busy || message) && <p role="status">{busy ? '正在等待主机…' : message}</p>}
    {choice ? <footer><strong>在 {host.name} 上切换到 {choice.name}？</strong>
      <button onClick={()=>choose(undefined)}>取消</button><button className="primary" onClick={()=>void run(choice.input)}>确认切换</button></footer>
      : <footer><button disabled={busy} onClick={dismiss}>完成</button></footer>}
  </div></Modal>
}
