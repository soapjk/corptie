import { uiText } from '../../../bridge/locale'
import { useMemo, useState } from 'react'
import type { Session } from '../../../bridge/api'
import { scoped } from '../../../bridge/devices'
import { Modal, Status, useLoad } from '../../ui/common'
import { label } from '../../ui/status'

const tabs = {active:uiText('活动频道', "Active channels"),history:uiText('频道历史', "Channel history"),roles:uiText('角色', "Roles"),services:uiText('服务', "Services")}
export default function CollaborationCenter({scope,sessions,open,close}:{
  scope:string;sessions:Session[];open:(row:Session)=>void;close:()=>void
}) {
  const [tab,select] = useState<keyof typeof tabs>('active')
  const [channel,pick] = useState<string>()
  const [version,bump] = useState(0)
  const {value,error} = useLoad(()=>window.desktop.collaboration({op:'overview'},scope),scope+'/'+version)
  const index = useMemo(()=>{
    const rows = new Map<string,Session>()
    for (const row of sessions) {
      rows.set(row.id,row)
      if (row.logicalSessionId) rows.set(row.logicalSessionId,row)
    }
    return rows
  },[sessions])
  const refresh = ()=>bump(v=>v+1)
  const title = (id:string)=>index.get(scoped(scope,id))?.title || id
  const data = value?.kind==='overview' ? value.data : undefined
  const channels = data?.channels.filter(c=>(c.status==='active')===(tab==='active')) ?? []
  const chosen = channels.find(c=>c.channelId===channel)
  return <Modal label={uiText("本机协作中心", "Local collaboration")} close={close}><div className="operation-panel">
    <div className="segmented" role="group" aria-label={uiText("协作分类", "Collaboration categories")}>
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key=><button key={key} aria-pressed={tab===key}
        onClick={()=>{select(key);pick(undefined)}}>{tabs[key]}</button>)}
    </div>
    {!data ? <Status error={error} retry={refresh}/> : tab==='roles' || tab==='services' ?
      <>{!data[tab].length && <p>{uiText("暂无", "None")}{tabs[tab]}</p>}
        {data[tab].map(row=><section key={'serviceId' in row ? row.serviceId : row.roleId}>
          <strong>{row.name} · {label(row.status)}</strong>
          {row.roleId && <small>{'serviceId' in row ? data.roles.find(r=>r.roleId===row.roleId)?.name ?? row.roleId : row.roleId}</small>}
          {row.description && <p className="plain">{row.description}</p>}
        </section>)}</> : chosen ?
      <><button onClick={()=>pick(undefined)}>{uiText("返回", "Back")}{tabs[tab]}</button>
        {[chosen.sessionAId,chosen.sessionBId].map(id=>{
          const row=index.get(scoped(scope,id))
          return <button key={id} disabled={!row || row.summaryOnly} onClick={()=>row && open(row)}>{title(id)} · {row?uiText('打开会话', "Open session"):uiText('未在当前列表', "Outside the current list")}</button>
        })}
        <Messages key={chosen.channelId+'/'+version} scope={scope} channelId={chosen.channelId} title={title}/></> :
      <>{!channels.length && <p>{uiText("暂无", "None")}{tabs[tab]}</p>}{data.limited && <small>{uiText("仅列出最近 500 个频道", "Showing the latest 500 channels")}</small>}
        {channels.map(c=><button key={c.channelId} onClick={()=>pick(c.channelId)}>
          {title(c.sessionAId)} ↔ {title(c.sessionBId)} · {label(c.status)}</button>)}</>}
    <footer><button onClick={refresh}>{uiText("刷新", "Refresh")}</button><button onClick={close}>{uiText("完成", "Done")}</button></footer>
  </div></Modal>
}
function Messages({scope,channelId,title}:{scope:string;channelId:string;title:(id:string)=>string}) {
  const [cursor,next] = useState<string>()
  const {value,error} = useLoad(()=>window.desktop.collaboration({op:'history',channelId,cursor},scope),cursor || '')
  if (value?.kind !== 'history') return <Status error={error}/>
  const page = value.data
  return <><div className="session-tools">
    {cursor && <button onClick={()=>next(undefined)}>{uiText("回到最新", "Jump to latest")}</button>}
    {page.next && <button onClick={()=>next(page.next!)}>{uiText("更早消息", "Earlier messages")}</button>}
  </div>
  {!page.messages.length && <p>{uiText("暂无消息", "No messages")}</p>}
  {page.messages.map(m=><section key={m.messageId}><strong>{title(m.senderSessionId)}</strong>
    <small>{m.createdAt} · {label(m.deliveryIntent)}{m.status && ' · '+label(m.status)}</small>
    <p className="plain">{m.body}</p></section>)}</>
}
