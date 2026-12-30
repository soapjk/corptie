import { useEffect, useRef, useState } from 'react'
import { explain, Lights } from '../../ui/common'
import { MessageInput } from './Composer'
import { PlainMessage } from './MessageRow'

type Pair = {id:string;question:string;answer:string}

export function LocalAssistant({scope,online}:{scope:string;online:boolean}) {
  const [rows,update]=useState<Pair[]>([])
  const [draft,edit]=useState('')
  const [error,fail]=useState('')
  const [pending,wait]=useState(false)
  const active=useRef<string>(undefined)
  const editor=useRef<HTMLTextAreaElement>(null)
  const history=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if (!online) {active.current=undefined;wait(false)}
    return ()=>{active.current=undefined}
  },[online])
  useEffect(()=>{
    if(history.current)history.current.scrollTop=history.current.scrollHeight
  },[rows])
  function cancel() {
    active.current=undefined
    wait(false)
    editor.current?.focus()
  }
  async function ask() {
    const content=draft.trim()
    if(!online || !content || active.current)return
    const requestId=crypto.randomUUID()
    active.current=requestId
    wait(true);fail('')
    try {
      const {answer}=await window.desktop.preferences(scope,{op:'localAssistant',requestId,content})
      if(active.current!==requestId)return
      if(!answer)throw Error('TARGET_CHANGED')
      update(prev=>[...prev.slice(-39),{id:requestId,question:content,answer}])
      edit('')
    }catch(e){if(active.current===requestId) fail(explain(e))}
    finally {if(active.current===requestId)cancel()}
  }
  return <div className="floating"><section className="thread">
    <header className="thread-top"><Lights/><div className="title-block"><h2>本机助手</h2>
      <small className="crumb">仅在此窗口保留</small></div></header>
    <div className="lane">
      <div className="floating-inset"/>
      <div className="history scroller" ref={history} role="log" aria-label="本机助手对话">
        <div className="message"><article className="reply">可以试试「列出智能体」或「查记忆」。查询只读取本机数据，不会修改项目或角色。</article></div>
        {rows.map(row=><div key={row.id}>
          <div className="message mine"><article className="bubble"><PlainMessage text={row.question}/></article></div>
          <div className="message"><article className="reply"><PlainMessage text={row.answer}/></article></div>
        </div>)}
      </div>
      <div className="compose-wrap">
        {!online ? <p role="alert">本机服务离线，输入已保留。</p> : error && <p role="alert">{error}</p>}
        <div className="composer">
          <MessageInput autoFocus ref={editor} maxLength={4000} placeholder="询问本机助手…" aria-label="询问本机助手"
            value={draft} readOnly={pending} onChange={e=>edit(e.target.value)} submitMessage={()=>void ask()}/>
          <div className="tools">{pending ? <button onClick={cancel}>取消查询</button> :
            <button disabled={!online || !draft.trim()} onClick={()=>void ask()}>发送</button>}</div>
        </div>
      </div>
    </div>
  </section></div>
}
