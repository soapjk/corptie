import { uiText } from '../../../bridge/locale'
import { useEffect, useState } from 'react'

const options = {
  size: { title:uiText('会话字号', "Chat text size"), choices:{small:uiText('小号', "Small"), normal:uiText('标准', "Standard"), large:uiText('大号', "Large")} },
  width: { title:uiText('会话宽度', "Conversation width"), choices:{normal:uiText('标准', "Standard"), wide:uiText('加宽', "Wide")} },
  background: { title:uiText('管理页背景', "Management background"), choices:{normal:uiText('默认', "Default"), muted:uiText('柔灰', "Soft gray")} }
}
type Field = keyof typeof options
type Reading = Record<Field,string>
const fields = Object.keys(options) as Field[]
const storageKey = 'ui.reading'
function saved(): Reading {
  const result:Reading = {size:'normal',width:'normal',background:'normal'}
  try {
    const data:unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (data && typeof data==='object') {
      for (const key of fields) {
        const value = (data as Record<string,unknown>)[key]
        if (typeof value==='string' && Object.hasOwn(options[key].choices,value)) result[key]=value
      }
    }
  } catch { /* Ignore invalid local preferences. */ }
  return result
}

function apply(values:Reading) {
  const root = document.documentElement.dataset
  root.readingSize = values.size
  root.readingWidth = values.width
  root.pageBackground = values.background
}

// One listener per window, including floating conversations. Message rows
// inherit their typography without subscribing to preference changes.
export function useReadingAppearance() {
  useEffect(()=>{
    apply(saved())
    const update = (event:StorageEvent)=>{
      if (event.key===storageKey || event.key===null) apply(saved())
    }
    window.addEventListener('storage',update)
    return ()=>window.removeEventListener('storage',update)
  },[])
}

export const comparisonNames={vscode:'Visual Studio Code','beyond-compare':'Beyond Compare'} as const
type Comparison=keyof typeof comparisonNames
const comparisonKey='ui.comparisonTool'
export function comparisonTool():Comparison {
  try { if(localStorage.getItem(comparisonKey)==='beyond-compare')return 'beyond-compare' }
  catch { /* The default can still be used. */ }
  return 'vscode'
}

export function ComparisonSettings() {
  const [tool,choose]=useState(comparisonTool)
  const [failed,fail]=useState(false)
  function select(value:Comparison) {
    try {localStorage.setItem(comparisonKey,value);choose(value);fail(false)}
    catch {fail(true)}
  }
  return <section><div><strong>{uiText("代码比较工具", "Comparison tool")}</strong><span>{uiText("用于审阅本机会话中已核对的文件副本。", "For reviewing verified local file copies.")}</span>
    {failed && <span role="alert">{uiText("无法保存工具选择。", "Cannot save tool selection.")}</span>}</div>
    <div className="segmented" role="group" aria-label={uiText("代码比较工具", "Comparison tool")}>
      {(Object.keys(comparisonNames) as Comparison[]).map(key=>
        <button type="button" key={key} aria-pressed={key===tool} onClick={()=>select(key)}>{comparisonNames[key]}</button>)}
    </div></section>
}

export function ReadingSettings() {
  const [current, setCurrent] = useState(saved)
  const [failed, setFailed] = useState(false)
  function choose(key:Field,value:string) {
    const next = {...current,[key]:value}
    try { localStorage.setItem(storageKey,JSON.stringify(next)) }
    catch { setFailed(true);return }
    setFailed(false)
    apply(next)
    setCurrent(next)
  }
  return <>
    {fields.map(key=><section key={key}>{options[key].title}
      <div className="segmented" role="group" aria-label={options[key].title}>
        {Object.entries(options[key].choices).map(([value,label])=>
          <button key={value} type="button" aria-pressed={current[key]===value}
            onClick={()=>choose(key,value)}>{label}</button>)}
      </div>
    </section>)}
    {failed && <p role="alert">{uiText("未能保存外观设置，请重试。", "Could not save appearance. Try again.")}</p>}
  </>
}
