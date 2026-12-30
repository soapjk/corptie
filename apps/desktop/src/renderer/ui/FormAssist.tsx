import { useEffect, useRef, useState } from 'react'
import type { PreferenceAction, PreferenceReply } from '../../main/preferences'
import { explain, Modal } from './common'

type Draft = Extract<PreferenceAction,{op:'formDraft'}>
type Result = NonNullable<PreferenceReply['draft']>['fields']
const labels: Record<string,string>={title:'任务标题',name:'名称',description:'简介',systemPrompt:'系统提示词'}

export function FormAssist({scope,formType,values,apply}:{
  scope:string;formType:Draft['formType'];values:Draft['currentValues'];apply:(fields:Result)=>void
}) {
  const [editing,open]=useState(false)
  const [prompt,edit]=useState('')
  const [review,show]=useState<{fields:Result;before:string}>()
  const [busy,wait]=useState(false)
  const [error,fail]=useState('')
  const request=useRef<string>(undefined)
  const cancel=()=>{
    const requestId=request.current
    request.current=undefined
    if(requestId) void window.desktop.preferences(scope,{op:'cancelDraft',requestId}).catch(()=>{})
  }
  useEffect(()=>()=>cancel(),[scope,formType])
  function close() {
    cancel();wait(false);open(false);show(undefined);fail('');edit('')
  }
  async function run() {
    if(request.current || !prompt.trim())return
    const requestId=crypto.randomUUID()
    request.current=requestId
    fail('');show(undefined);wait(true)
    try {
      const result=await window.desktop.preferences(scope,{op:'formDraft',formType,requestId,prompt:prompt.trim(),currentValues:values})
      if(request.current!==requestId)return
      if(!result.draft || result.draft.requestId!==requestId || result.draft.formType!==formType) throw Error('TARGET_CHANGED')
      show({fields:result.draft.fields,before:JSON.stringify(values)})
    } catch(e) {if(request.current===requestId)fail(explain(e))}
    finally {if(request.current===requestId){request.current=undefined;wait(false)}}
  }
  const stale=review && review.before!==JSON.stringify(values)
  return <>
    <button type="button" onClick={()=>open(true)}>助手填写</button>
    {editing && <Modal label="助手填写" close={close}><div className="operation-panel">
      <p>使用本机配置的后台模型处理下方要求和当前{Object.keys(values).map(k=>labels[k]).join('、')}。请勿包含凭据。</p>
      <label>填写要求<textarea value={prompt} maxLength={4000} rows={3} disabled={busy}
        onChange={e=>{edit(e.target.value);show(undefined)}}/></label>
      {busy && <span role="status">正在生成草稿…</span>}
      {error && <span className="warning" role="alert">{error}</span>}
      {review && <section>{Object.entries(review.fields).map(([field,value])=>
        <div key={field}><strong>{labels[field]}</strong><p className="plain">{value || '留空'}</p></div>)}</section>}
      {stale && <span role="alert">表单内容已变化，请重新生成。</span>}
      <footer>
        <button type="button" onClick={close}>取消</button>
        <button type="button" disabled={busy || !prompt.trim()} onClick={()=>void run()}>{review?'重新生成':'生成草稿'}</button>
        {review && !stale && <button type="button" className="primary" onClick={()=>{apply(review.fields);close()}}>确认回填</button>}
      </footer>
    </div></Modal>}
  </>
}
