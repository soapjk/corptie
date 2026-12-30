import { uiText } from '../../../bridge/locale'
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
    {fields.origin && <span>{uiText("服务地址 ·", "Service URL ·")} {fields.origin}</span>}
    {count>0 && <small>{local?uiText('只填写此程序需要的环境变量。', "Enter only variables required by this program."):uiText('填写完整请求头值，例如 Authorization 的值需包含服务要求的前缀。', "Enter the complete header value, including any required Authorization prefix.")}
      {uiText("已保存的值不会显示。提交时将替换此服务的整组凭据。", "Saved values are hidden. Submitting replaces all credentials for this service.")}</small>}
    {Array.from({length:count},(_,i)=><div key={i}>
      <label>{local?uiText('环境变量名', "Environment variable name"):uiText('请求头名称', "Header name")} {i+1}
        <input data-field={i} readOnly={i<fields.names.length} defaultValue={fields.names[i]??''}
          required pattern={local?'[A-Za-z_][A-Za-z0-9_]*':'[A-Za-z0-9][A-Za-z0-9_\\x2D]*'} maxLength={128}
          autoComplete="off" spellCheck={false}/>
      </label>
      <label>{uiText("凭据值", "Credential value")} {i+1}
        <input data-secret={i} required type="password" autoComplete="new-password" maxLength={16384}/>
      </label>
    </div>)}
    {!fixed && <footer>
      {count<16 && <button type="button" onClick={()=>setExtra(extra+1)}>{uiText("添加", "Add")}{local?uiText('环境变量', "Environment variables"):uiText('请求头', "Headers")}</button>}
      {extra>0 && (!required || count>1) &&
        <button type="button" onClick={()=>setExtra(extra-1)}>{uiText("移除末项", "Remove last")}</button>}
    </footer>}
  </>
}

const transports={http:'HTTP',sse:'SSE',stdio:uiText('本机程序', "Local program")} as const
export function AddMcp({scope,refresh}:{scope:string;refresh:()=>void}) {
  const [open,show]=useState(false)
  return <>
    <button type="button" onClick={()=>show(true)}>{uiText("添加 MCP 服务", "Add MCP service")}</button>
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
      if(result.saved)finish(result.needsAuth?uiText('服务已登记，尚需在安装详情中补充凭据。', "Service registered. Add credentials in installation details."):uiText('服务已通过检测。请单独配置角色关联和会话授权。', "Service verified. Configure role assignments and session permissions separately."))
    } catch(e) {fail(explain(e)+uiText(' 请先核对服务列表再决定是否重试。', " Check the service list before retrying."))}
    finally {lock.current=false;wait(false)}
  }
  return <Modal label={uiText("添加 MCP 服务", "Add MCP service")} close={exit}>
    {done || error ? <div className="operation-panel">
      <p role={error?'alert':'status'}>{error||done}</p><footer><button onClick={exit}>{uiText("关闭", "Close")}</button></footer>
    </div> : <form className="operation-panel" autoComplete="off" onSubmit={e=>{e.preventDefault();void submit(e.currentTarget)}}>
      <fieldset disabled={busy}>
        <label>{uiText("名称", "Name")}<input name="name" required maxLength={120}/></label>
        <div role="group" aria-label={uiText("连接方式", "Transport")} className="segmented">
          {(Object.keys(transports) as Transport[]).map(k=>
            <button key={k} aria-pressed={transport===k} type="button" onClick={()=>choose(k)}>{transports[k]}</button>)}
        </div>
        {local ? <label>{uiText("启动参数，每行一个，可留空", "Arguments, one per line, optional")}
          <textarea name="args" rows={3} spellCheck={false} maxLength={65536}/>
        </label> : <label>{uiText("服务地址", "Service URL")}<input name="url" type="url" required placeholder="https://" maxLength={2048}/></label>}
        <CredentialInputs key={transport} fields={{transport,names:[]}}/>
        <small>{uiText("请勿在名称、地址或参数中填写密钥。", "Keep secrets out of names, URLs and arguments.")}</small>
        <p className="warning">{local?uiText('下一步选择可信的程序。确认后会在程序所在目录启动并读取工具列表。', "Choose a trusted program. Confirmation starts it in its folder and reads its tools."):
          uiText('将连接此地址并发送所填请求头，读取工具列表。请先确认目标可信。', "This sends the headers to the specified URL to list tools. Verify the destination first.")}</p>
        <footer><button type="button" onClick={exit}>{uiText("取消", "Cancel")}</button>
          <button type="submit" className="primary">{busy?uiText('处理中…', "Processing…"):local?uiText('选择程序…', "Choose program…"):uiText('确认检测并登记', "Test and register")}</button></footer>
      </fieldset>
    </form>}
  </Modal>
}
