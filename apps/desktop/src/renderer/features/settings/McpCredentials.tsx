import { useRef, useState } from 'react'
import type { PreferenceAction, PreferenceReply } from '../../../main/preferences'
import { Modal, explain } from '../../ui/common'

type Config = NonNullable<NonNullable<PreferenceReply['preview']>['fields']>
type Transport = Config['transport']

// Credential values stay in password inputs only. Collect once, and clear
// them before awaiting IPC or the native executable picker.
export function takeCredentials(form:HTMLFormElement) {
  return Array.from(form.querySelectorAll<HTMLInputElement>('input[data-secret]'),input=>{
    const name=form.querySelector<HTMLInputElement>('[data-field="'+input.dataset.secret+'"]')!.value.trim()
    const value=input.value
    input.value=''
    return {name,value}
  })
}

export function CredentialInputs({fields,required=false,fixed=false}:{
  fields:Config; required?:boolean; fixed?:boolean
}) {
  const [extra,setExtra]=useState(required && !fields.names.length ? 1 : 0)
  const local=fields.transport==='stdio'
  const count=fields.names.length+extra
  return <>
    {fields.origin && <span>服务地址 · {fields.origin}</span>}
    {count>0 && <small>{local?'只填写此程序需要的环境变量。':'填写完整请求头值，例如 Authorization 的值需包含服务要求的前缀。'}
      已保存的值不会显示。提交时将替换此服务的整组凭据。</small>}
    {Array.from({length:count},(_,i)=><div key={i}>
      <label>{local?'环境变量名':'请求头名称'} {i+1}
        <input data-field={i} readOnly={i<fields.names.length} defaultValue={fields.names[i]??''}
          required pattern={local?'[A-Za-z_][A-Za-z0-9_]*':'[A-Za-z0-9][A-Za-z0-9_\\x2D]*'} maxLength={128}
          autoComplete="off" spellCheck={false}/>
      </label>
      <label>凭据值 {i+1}
        <input data-secret={i} required type="password" autoComplete="new-password" maxLength={16384}/>
      </label>
    </div>)}
    {!fixed && <footer>
      {count<16 && <button type="button" onClick={()=>setExtra(extra+1)}>添加{local?'环境变量':'请求头'}</button>}
      {extra>0 && (!required || count>1) &&
        <button type="button" onClick={()=>setExtra(extra-1)}>移除末项</button>}
    </footer>}
  </>
}

const transports={http:'HTTP',sse:'SSE',stdio:'本机程序'} as const
export function AddMcp({scope,refresh}:{scope:string;refresh:()=>void}) {
  const [open,show]=useState(false)
  return <>
    <button type="button" onClick={()=>show(true)}>添加 MCP 服务</button>
    {open && <McpForm scope={scope} close={()=>{show(false);refresh()}}/>}
  </>
}

function McpForm({scope,close}:{scope:string;close:()=>void}) {
  const [transport,choose]=useState<Transport>('http')
  const [busy,wait]=useState(false)
  const [done,finish]=useState('')
  const [error,fail]=useState('')
  const lock=useRef(false)
  const exit=()=>{if(!lock.current)close()}
  const local=transport==='stdio'
  async function submit(form:HTMLFormElement) {
    if(lock.current)return
    lock.current=true
    wait(true);fail('')
    try {
      const credentials=takeCredentials(form)
      const data=new FormData(form)
      const source:Extract<PreferenceAction,{op:'mcpRegister'}>['source']=transport==='stdio' ? {transport,args:String(data.get('args')??'').split(/\r?\n/).filter(Boolean)}
        : {transport,url:String(data.get('url')??'').trim()}
      const result=await window.desktop.preferences(scope,{op:'mcpRegister',name:String(data.get('name')).trim(),
        source,credentials,requestId:crypto.randomUUID(),confirmed:true})
      if(result.saved)finish(result.needsAuth?'服务已登记，尚需在安装详情中补充凭据。':'服务已通过检测。请单独配置角色关联和会话授权。')
    } catch(e) {fail(explain(e)+' 请先核对服务列表再决定是否重试。')}
    finally {lock.current=false;wait(false)}
  }
  return <Modal label="添加 MCP 服务" close={exit}>
    {done || error ? <div className="operation-panel">
      <p role={error?'alert':'status'}>{error||done}</p><footer><button onClick={exit}>关闭</button></footer>
    </div> : <form className="operation-panel" autoComplete="off" onSubmit={e=>{e.preventDefault();void submit(e.currentTarget)}}>
      <fieldset disabled={busy}>
        <label>名称<input name="name" required maxLength={120}/></label>
        <div role="group" aria-label="连接方式" className="segmented">
          {(Object.keys(transports) as Transport[]).map(k=>
            <button key={k} aria-pressed={transport===k} type="button" onClick={()=>choose(k)}>{transports[k]}</button>)}
        </div>
        {local ? <label>启动参数，每行一个，可留空
          <textarea name="args" rows={3} spellCheck={false} maxLength={65536}/>
        </label> : <label>服务地址<input name="url" type="url" required placeholder="https://" maxLength={2048}/></label>}
        <CredentialInputs key={transport} fields={{transport,names:[]}}/>
        <small>请勿在名称、地址或参数中填写密钥。</small>
        <p className="warning">{local?'下一步选择可信的程序。确认后会在程序所在目录启动并读取工具列表。':
          '将连接此地址并发送所填请求头，读取工具列表。请先确认目标可信。'}</p>
        <footer><button type="button" onClick={exit}>取消</button>
          <button type="submit" className="primary">{busy?'处理中…':local?'选择程序…':'确认检测并登记'}</button></footer>
      </fieldset>
    </form>}
  </Modal>
}
